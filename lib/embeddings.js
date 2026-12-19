/**
 * Optional local semantic retrieval: BM25 + dense Chinese embeddings.
 *
 * The embedding model is a small local ONNX model (default
 * Xenova/bge-small-zh-v1.5, q8 ~24 MB) executed by @huggingface/transformers
 * inside the DSH Host. It is independent of the generative model, needs no API
 * key, and embeds only chunk text (at ingest/backfill) plus the user's query.
 * Vectors never enter the chat context: only the final top-k source chunks do.
 *
 * Recall path:
 *   1. BM25 (FTS5) and dense vector similarity run as two recall branches;
 *   2. their rankings are fused with weighted Reciprocal Rank Fusion (RRF);
 *   3. low-similarity vector-only noise is filtered by minSimilarity;
 *   4. the top `limit` chunks are returned to the active model to understand.
 * Any embedding failure degrades to the existing lexical result.
 *
 * @module dsh-living-kb/embeddings
 */

import fs from 'node:fs'
import path from 'node:path'

const message = (error) => (error instanceof Error ? error.message : String(error))

/** Text sent to the embedding model for one chunk (bounded to save tokens). */
export function embeddingText(row, maxChars = 700) {
  const title = String(row.title ?? '').trim()
  const heading = String(row.heading ?? '').trim()
  const body = String(row.text ?? '').trim()
  const trail = heading && heading !== title ? `${title} › ${heading}` : title
  const full = trail ? `${trail}\n${body}` : body
  return [...full].slice(0, maxChars).join('')
}

function dot(a, b) {
  if (!a || !b || a.length !== b.length) return 0
  let sum = 0
  for (let i = 0; i < a.length; i += 1) sum += a[i] * b[i]
  return sum
}

export class HybridIndex {
  constructor({ cfg, store }) {
    this.cfg = cfg.embedding
    this.store = store
    this.cacheDir = this.cfg.cacheDir || path.join(cfg.root, 'models')
    this.modelId = `${this.cfg.provider}:${this.cfg.model}:${this.cfg.dtype}`
    this.extractor = null
    this.loading = null
    this.backfilling = null
    this.lastError = null
  }

  get enabled() {
    return Boolean(this.cfg.enabled) && this.cfg.provider === 'local'
  }

  async #loadExtractor() {
    if (this.extractor) return this.extractor
    if (this.loading) return this.loading
    this.loading = (async () => {
      const transformers = await import('@huggingface/transformers')
      const { env, pipeline } = transformers
      fs.mkdirSync(this.cacheDir, { recursive: true })
      env.cacheDir = this.cacheDir
      env.allowLocalModels = true
      env.allowRemoteModels = this.cfg.allowDownload
      env.remoteHost = this.cfg.remoteHost.endsWith('/') ? this.cfg.remoteHost : `${this.cfg.remoteHost}/`
      const extractor = await pipeline('feature-extraction', this.cfg.model, { dtype: this.cfg.dtype })
      this.extractor = extractor
      return extractor
    })()
    try {
      return await this.loading
    } catch (error) {
      this.loading = null
      throw error
    }
  }

  /** Embed texts to normalized Float32 vectors; returns one per input. */
  async embed(texts) {
    const extractor = await this.#loadExtractor()
    const out = []
    const batchSize = this.cfg.batchSize
    for (let start = 0; start < texts.length; start += batchSize) {
      const batch = texts.slice(start, start + batchSize)
      const tensor = await extractor(batch, { pooling: 'cls', normalize: true })
      for (const row of tensor.tolist()) out.push(Float32Array.from(row))
    }
    return out
  }

  /** Embed every active chunk that has no vector for this model yet. */
  async backfill() {
    if (!this.enabled) return { added: 0, skipped: true }
    if (this.backfilling) return this.backfilling
    this.backfilling = (async () => {
      let added = 0
      while (true) {
        const rows = this.store.chunksNeedingVectors(this.modelId, Math.max(this.cfg.batchSize * 4, 32))
        if (rows.length === 0) break
        for (let start = 0; start < rows.length; start += this.cfg.batchSize) {
          const batch = rows.slice(start, start + this.cfg.batchSize)
          const vectors = await this.embed(batch.map((row) => embeddingText(row, this.cfg.maxChars)))
          this.store.putChunkVectors(
            this.modelId,
            batch.map((row, index) => ({ chunkId: row.id, vector: vectors[index] })),
          )
          added += batch.length
        }
      }
      this.lastError = null
      return { added }
    })()
    try {
      return await this.backfilling
    } finally {
      this.backfilling = null
    }
  }

  /** Status for lkb_status without forcing a model load. */
  info() {
    let coverage
    try { coverage = this.store.vectorStats(this.modelId) } catch { coverage = undefined }
    return {
      configured: Boolean(this.cfg.enabled),
      enabled: this.enabled,
      provider: this.cfg.provider,
      model: this.cfg.model,
      dtype: this.cfg.dtype,
      model_id: this.modelId,
      cache_dir: this.cacheDir,
      loaded: Boolean(this.extractor),
      coverage,
      weights: {
        lexical: this.cfg.lexicalWeight, vector: this.cfg.vectorWeight,
        question_lexical: this.cfg.questionLexicalWeight, question_vector: this.cfg.questionVectorWeight,
      },
      rrf_k: this.cfg.rrfK,
      min_similarity: this.cfg.minSimilarity,
      last_error: this.lastError || undefined,
    }
  }

  /**
   * Hybrid search. `mode`: 'auto' (hybrid when enabled), 'keyword' (force
   * BM25), 'hybrid' (request hybrid; still falls back on failure).
   */
  async search({ query, library, limit = 6, part = 'all', mode = 'auto' }) {
    const rawQuery = String(query ?? '')
    const wantVector = this.enabled && mode !== 'keyword' && rawQuery.trim().length > 0
    if (!wantVector) {
      const lexical = this.store.search({ query: rawQuery, library, limit, part })
      const out = { ...lexical, hybrid: false, requested_mode: mode }
      if (mode === 'hybrid' && !this.enabled) {
        out.vector_error = this.cfg.provider !== 'local'
          ? `不支持的 embedding provider：${this.cfg.provider}`
          : '语义向量检索未启用（embedding.enabled=false）'
      }
      return out
    }

    const lexicalLimit = Math.min(15, Math.max(limit * 2, 8))
    const lexical = this.store.search({ query: rawQuery, library, limit: lexicalLimit, part })
    try {
      const backfill = await this.backfill()
      const [queryVector] = await this.embed([rawQuery])
      const candidates = this.store.vectorCandidates(this.modelId, { library, part })
      const ranked = []
      for (const row of candidates) {
        if (!row.vector || row.vector.length !== queryVector.length) continue
        ranked.push({ row, similarity: dot(queryVector, row.vector) })
      }
      ranked.sort((a, b) => b.similarity - a.similarity)
      const topVector = ranked
        .filter((hit) => hit.similarity >= this.cfg.minSimilarity)
        .slice(0, Math.max(limit * 3, 12))

      const k = this.cfg.rrfK
      // Natural-language questions contain many generic Han bigrams that can
      // produce confident-looking BM25 false positives on a small corpus.
      // For those queries dense recall leads and BM25 is a weaker signal;
      // keyword/short queries keep balanced weights. Both branches still run.
      const questionLike = /[?？]|怎么|怎样|如何|为什么|为何|什么|哪些|哪个|哪里|多少|是否|能否|可以|吗|呢|请问|帮我|有没有|多久|几天|谁|什么时候/.test(rawQuery)
        || [...rawQuery.trim()].length >= 12
      const lexicalWeight = questionLike ? this.cfg.questionLexicalWeight : this.cfg.lexicalWeight
      const vectorWeight = questionLike ? this.cfg.questionVectorWeight : this.cfg.vectorWeight
      const fused = new Map()
      lexical.results.forEach((item, index) => {
        fused.set(item.chunk_id, {
          item: { ...item },
          rrf: lexicalWeight / (k + index + 1),
          matched: ['bm25'],
          lexical_rank: index + 1,
          lexical_score: item.score,
        })
      })
      topVector.forEach((hit, index) => {
        let entry = fused.get(hit.row.chunk_id)
        if (!entry) {
          entry = {
            item: {
              chunk_id: hit.row.chunk_id, doc_id: hit.row.doc_id, title: hit.row.title,
              library: hit.row.library, part: hit.row.part, heading: hit.row.heading,
              tags: hit.row.tags, score: 0, text: hit.row.text,
            },
            rrf: 0, matched: [],
          }
          fused.set(hit.row.chunk_id, entry)
        }
        entry.rrf += vectorWeight / (k + index + 1)
        entry.matched.push('vector')
        entry.vector_rank = index + 1
        entry.vector_similarity = Number(hit.similarity.toFixed(4))
      })

      const results = [...fused.values()]
        .sort((a, b) => (b.rrf - a.rrf) || ((a.vector_rank ?? 999) - (b.vector_rank ?? 999)))
        .slice(0, limit)
        .map((entry) => ({
          ...entry.item,
          score: Number(entry.rrf.toFixed(6)),
          matched_by: entry.matched,
          lexical_rank: entry.lexical_rank,
          vector_rank: entry.vector_rank,
          lexical_score: entry.lexical_score,
          vector_similarity: entry.vector_similarity,
        }))
      this.lastError = null
      const coverage = this.store.vectorStats(this.modelId)
      return {
        ...lexical,
        mode: 'hybrid',
        hybrid: true,
        fusion: 'rrf',
        rrf_k: k,
        adaptive_fusion: questionLike ? 'natural-language' : 'keyword',
        weights_used: { lexical: lexicalWeight, vector: vectorWeight },
        lexical_mode: lexical.mode,
        lexical_count: lexical.count,
        vector_count: topVector.length,
        vector_candidates: candidates.length,
        vector_max_similarity: ranked.length ? Number(ranked[0].similarity.toFixed(4)) : undefined,
        vector_model: this.modelId,
        vector_coverage: coverage,
        vectors_added: backfill.added,
        count: results.length,
        results,
      }
    } catch (error) {
      this.lastError = message(error)
      const fallback = this.store.search({ query: rawQuery, library, limit, part })
      return {
        ...fallback,
        hybrid: false,
        requested_mode: mode,
        vector_error: this.lastError,
        vector_model: this.modelId,
      }
    }
  }
}
