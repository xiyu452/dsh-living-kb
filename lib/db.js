/**
 * Local storage for the living knowledge base: one SQLite file with
 * documents, chunks, an FTS5 index and distilled notes.
 *
 * The index is lexical (FTS5 BM25); there is no embedding column and no model
 * dependency. Notes and extracted documents are also mirrored to Markdown by
 * the tool layer so another model or tool can read the vault directly.
 *
 * @module dsh-living-kb/db
 */

import fs from 'node:fs'
import path from 'node:path'

import { ftsExpression, indexText, queryTerms, sha256Hex, shortHash } from './text.js'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS documents (
  id            TEXT PRIMARY KEY,
  library       TEXT NOT NULL,
  title         TEXT NOT NULL DEFAULT '',
  kind          TEXT NOT NULL DEFAULT 'source',
  format        TEXT NOT NULL DEFAULT '',
  source        TEXT NOT NULL DEFAULT '',
  source_hash   TEXT NOT NULL DEFAULT '',
  file_size     INTEGER NOT NULL DEFAULT 0,
  mtime         INTEGER NOT NULL DEFAULT 0,
  tags          TEXT NOT NULL DEFAULT '',
  content       TEXT NOT NULL DEFAULT '',
  char_count    INTEGER NOT NULL DEFAULT 0,
  archived      INTEGER NOT NULL DEFAULT 0,
  note_key      TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_documents_library ON documents(library, kind, archived);
CREATE INDEX IF NOT EXISTS idx_documents_hash ON documents(library, source_hash);
CREATE TABLE IF NOT EXISTS chunks (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id    TEXT NOT NULL,
  library   TEXT NOT NULL,
  ordinal   INTEGER NOT NULL DEFAULT 0,
  heading   TEXT NOT NULL DEFAULT '',
  text      TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (doc_id) REFERENCES documents(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id);
CREATE INDEX IF NOT EXISTS idx_chunks_library ON chunks(library);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  title, heading, text, tokenize='unicode61 remove_diacritics 2'
);
CREATE TABLE IF NOT EXISTS chunk_vectors (
  chunk_id INTEGER PRIMARY KEY,
  model    TEXT NOT NULL,
  dim      INTEGER NOT NULL,
  vector   BLOB NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunk_vectors_model ON chunk_vectors(model);
`

const now = () => new Date().toISOString()
const text = (value) => (value === null || value === undefined ? '' : String(value))
const message = (error) => (error instanceof Error ? error.message : String(error))

/** Stable id for a source document at a given absolute path within a library. */
export function sourceDocId(library, source) {
  return `src-${shortHash(library, path.resolve(source))}`
}

/** Stable id for a distilled note, keyed by library + normalized title. */
export function noteDocId(library, title) {
  return `note-${shortHash(library, normalizeTitleKey(title))}`
}

export function normalizeTitleKey(title) {
  return String(title ?? '').normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()
}

export class LivingKB {
  constructor(dbPath) {
    this.path = dbPath
    this.sqlite = null
    this.db = null
    this.ftsReady = false
  }

  async open() {
    if (this.db) return this
    if (!this.sqlite) this.sqlite = await import('node:sqlite')
    const { DatabaseSync } = this.sqlite
    fs.mkdirSync(path.dirname(this.path), { recursive: true })
    this.db = new DatabaseSync(this.path)
    this.db.exec('PRAGMA foreign_keys = ON')
    try { this.db.exec('PRAGMA journal_mode = WAL') } catch { /* best effort */ }
    this.db.exec(SCHEMA)
    this.ftsReady = true
    return this
  }

  close() {
    if (this.db) {
      try { this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)') } catch { /* best effort */ }
      this.db.close()
      this.db = null
    }
  }

  #transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* ignore */ }
      throw error
    }
  }

  #ftsDeleteDoc(docId) {
    const ids = this.db.prepare('SELECT id FROM chunks WHERE doc_id = ?').all(docId)
    const del = this.db.prepare('DELETE FROM chunks_fts WHERE rowid = ?')
    for (const row of ids) del.run(row.id)
  }

  #insertChunks(docId, library, title, chunks) {
    const insertChunk = this.db.prepare(
      'INSERT INTO chunks (doc_id, library, ordinal, heading, text) VALUES (?, ?, ?, ?, ?)',
    )
    const insertFts = this.db.prepare(
      'INSERT INTO chunks_fts (rowid, title, heading, text) VALUES (?, ?, ?, ?)',
    )
    let ordinal = 0
    for (const chunk of chunks) {
      const info = insertChunk.run(docId, library, ordinal, text(chunk.heading), text(chunk.text))
      const rowid = Number(info.lastInsertRowid)
      insertFts.run(rowid, indexText(title), indexText(chunk.heading), indexText(chunk.text))
      ordinal += 1
    }
    return ordinal
  }

  #writeDocument({ id, library, title, format, source, hash, size, mtime, tags, content, kind, existing }) {
    const stamp = now()
    if (existing) {
      this.#ftsDeleteDoc(id)
      // Vectors belong to chunk ids that are about to be replaced.
      this.db.prepare('DELETE FROM chunk_vectors WHERE chunk_id IN (SELECT id FROM chunks WHERE doc_id = ?)').run(id)
      this.db.prepare('DELETE FROM chunks WHERE doc_id = ?').run(id)
      this.db.prepare(`
        UPDATE documents SET title = ?, format = ?, source = ?, source_hash = ?, file_size = ?, mtime = ?,
          tags = CASE WHEN ? <> '' THEN ? ELSE tags END, content = ?, char_count = ?, archived = 0, updated_at = ?
        WHERE id = ?
      `).run(
        title, format, source, hash, size, mtime,
        tags, tags, content, [...content].length, stamp, id,
      )
      return 'updated'
    }
    this.db.prepare(`
      INSERT INTO documents (id, library, title, kind, format, source, source_hash, file_size, mtime,
        tags, content, char_count, archived, note_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?)
    `).run(
      id, library, title, kind, format, source, hash, size, mtime,
      tags, content, [...content].length, stamp, stamp,
    )
    return 'inserted'
  }

  /**
   * Insert or refresh one source document. Unchanged files are skipped by hash;
   * duplicate content elsewhere in the same library is reported, not duplicated.
   */
  ingestSource(input) {
    const {
      library, title, format, source, hash, size, mtime, content, chunks, tags = '',
    } = input
    const id = sourceDocId(library, source)
    return this.#transaction(() => {
      const existing = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(id)
      if (existing && existing.source_hash === hash && existing.archived === 0 && !input.force) {
        return { status: 'unchanged', docId: id, title: existing.title, chunks: 0, part: 'dead' }
      }
      if (!existing) {
        const duplicate = this.db.prepare(
          "SELECT id, title FROM documents WHERE library = ? AND kind = 'source' AND source_hash = ? AND archived = 0 LIMIT 1",
        ).get(library, hash)
        if (duplicate) {
          return { status: 'duplicate', docId: duplicate.id, title: duplicate.title, duplicateOf: duplicate.id, chunks: 0, part: 'dead' }
        }
      }
      const status = this.#writeDocument({
        id, library, title, format, source, hash, size, mtime, tags, content, kind: 'source', existing,
      })
      const count = this.#insertChunks(id, library, title, chunks)
      return { status, docId: id, title, chunks: count, part: 'dead' }
    })
  }

  /**
   * Create or replace a distilled note. `replaces` lists other note ids that
   * the new note supersedes; those notes are soft-archived (hidden from search)
   * after the new note is written. Source documents can never be archived here.
   */
  upsertNote(input) {
    const {
      library, title, content, tags = '', source = '', replaces = [],
    } = input
    const id = noteDocId(library, title)
    const hash = sha256Hex(Buffer.from(content, 'utf8'))
    const chunks = input.chunks ?? []
    return this.#transaction(() => {
      const existing = this.db.prepare('SELECT * FROM documents WHERE id = ?').get(id)
      const written = this.#writeDocument({
        id, library, title, format: 'md', source: source || 'conversation', hash, size: Buffer.byteLength(content, 'utf8'),
        mtime: Date.now(), tags, content, kind: 'note', existing,
      })
      const status = written === 'inserted' ? 'created' : written
      const count = this.#insertChunks(id, library, title, chunks)
      const archived = []
      const rejected = []
      for (const raw of Array.isArray(replaces) ? replaces : []) {
        const targetId = String(raw ?? '').trim()
        if (!targetId || targetId === id) continue
        if (archived.includes(targetId)) continue
        const target = this.db.prepare('SELECT id, kind, library FROM documents WHERE id = ?').get(targetId)
        if (!target) { rejected.push({ id: targetId, reason: 'not found' }); continue }
        if (target.kind !== 'note') { rejected.push({ id: targetId, reason: 'only notes can be archived' }); continue }
        if (target.library !== library) { rejected.push({ id: targetId, reason: 'different library' }); continue }
        this.#ftsDeleteDoc(targetId)
        this.db.prepare('UPDATE documents SET archived = 1, updated_at = ? WHERE id = ?').run(now(), targetId)
        archived.push(targetId)
      }
      return {
        status, docId: id, title, library, tags, chunks: count, archived, rejected, part: 'live',
        file: this.getDocument(id),
      }
    })
  }

  /** Soft-archive a note; original source documents are never touched. */
  archiveNote(docId, library) {
    const id = String(docId ?? '').trim()
    return this.#transaction(() => {
      const target = this.db.prepare('SELECT id, kind, library, title, archived FROM documents WHERE id = ?').get(id)
      if (!target) throw new Error(`找不到文档 ${id}`)
      if (target.kind !== 'note') throw new Error('只能归档活库条目；死库资料只读，不会也不能被归档或删除')
      if (library && target.library !== library) throw new Error('该条目不属于指定知识库')
      if (target.archived) return { ok: true, part: 'live', doc_id: id, title: target.title, alreadyArchived: true }
      this.#ftsDeleteDoc(id)
      this.db.prepare('UPDATE documents SET archived = 1, updated_at = ? WHERE id = ?').run(now(), id)
      return { ok: true, part: 'live', doc_id: id, title: target.title }
    })
  }

  #likeSearch(terms, library, limit, part = 'all') {
    const values = [...new Set(terms.filter((t) => t.kind !== 'phrase').map((t) => t.value))].slice(0, 16)
    if (values.length === 0) return []
    const scoreParts = []
    const scoreArgs = []
    for (const value of values) {
      const like = `%${value}%`
      scoreParts.push('(CASE WHEN d.title LIKE ? THEN 4 ELSE 0 END + CASE WHEN c.heading LIKE ? THEN 2 ELSE 0 END + CASE WHEN c.text LIKE ? THEN 1 ELSE 0 END)')
      scoreArgs.push(like, like, like)
    }
    const whereParts = []
    const whereArgs = []
    for (const value of values) {
      const like = `%${value}%`
      whereParts.push('(d.title LIKE ? OR c.heading LIKE ? OR c.text LIKE ?)')
      whereArgs.push(like, like, like)
    }
    const args = [...scoreArgs]
    let sql = `
      SELECT c.id AS chunk_id, c.doc_id, c.library, c.heading, c.text, c.ordinal,
             d.title, d.kind, d.tags, d.source, (${scoreParts.join(' + ')}) AS score
        FROM chunks c JOIN documents d ON d.id = c.doc_id
       WHERE d.archived = 0 AND (${whereParts.join(' OR ')})
    `
    args.push(...whereArgs)
    if (library) { sql += ' AND d.library = ?'; args.push(library) }
    if (part === 'live') sql += " AND d.kind = 'note'"
    else if (part === 'dead') sql += " AND d.kind = 'source'"
    sql += ' ORDER BY score DESC, c.id ASC LIMIT ?'
    args.push(limit)
    return this.db.prepare(sql).all(...args)
  }

  /**
   * Search active chunks with FTS5 BM25, falling back to LIKE if FTS yields
   * nothing. `part` selects both stores ('all'), only 死库 ('dead', kind
   * source) or only 活库 ('live', kind note). Returns full chunk text so the
   * calling model can answer directly; every hit is labelled with its part.
   */
  search({ query, library, limit, part = 'all' }) {
    const scope = part === 'live' || part === 'dead' ? part : 'all'
    const terms = queryTerms(query)
    const count = Math.min(Math.max(Number(limit) || 6, 1), 15)
    const expression = ftsExpression(terms)
    let rows = []
    let mode = 'fts'
    if (expression) {
      try {
        const args = [expression]
        let sql = `
          SELECT c.id AS chunk_id, c.doc_id, c.library, c.heading, c.text, c.ordinal,
                 d.title, d.kind, d.tags, d.source, bm25(chunks_fts, 10.0, 4.0, 1.0) AS rank
            FROM chunks_fts
            JOIN chunks c ON c.id = chunks_fts.rowid
            JOIN documents d ON d.id = c.doc_id
           WHERE chunks_fts MATCH ? AND d.archived = 0
        `
        if (library) { sql += ' AND d.library = ?'; args.push(library) }
        if (scope === 'live') sql += " AND d.kind = 'note'"
        else if (scope === 'dead') sql += " AND d.kind = 'source'"
        sql += ' ORDER BY rank ASC, c.id ASC LIMIT ?'
        args.push(Math.max(count * 2, count))
        rows = this.db.prepare(sql).all(...args)
        if (rows.length === 0) mode = 'like-fallback'
      } catch (error) {
        mode = `like-fallback (${message(error)})`
      }
    } else {
      mode = 'like'
    }
    if (rows.length === 0) {
      rows = this.#likeSearch(terms, library, count, scope)
      if (!mode.startsWith('like')) mode = rows.length > 0 ? 'like-fallback' : mode
    }
    rows = rows.slice(0, count)
    const results = rows.map((row) => ({
      chunk_id: row.chunk_id,
      doc_id: row.doc_id,
      title: row.title,
      library: row.library,
      part: row.kind === 'note' ? 'live' : 'dead',
      heading: row.heading || undefined,
      tags: row.tags || undefined,
      score: row.rank !== undefined ? Number((-row.rank).toFixed(4)) : Number(row.score ?? 0),
      text: row.text,
    }))
    return {
      query: String(query ?? ''), part: scope, mode,
      terms: terms.filter((t) => t.kind !== 'phrase').map((t) => t.value),
      count: results.length, results,
    }
  }

  getDocument(docId) {
    return this.db.prepare('SELECT * FROM documents WHERE id = ?').get(String(docId ?? ''))
  }

  /* --------------------------------------------------- semantic vectors */

  /** Chunks lacking a vector for this embedding model, oldest first. */
  chunksNeedingVectors(model, limit = 64) {
    const cap = Math.min(Math.max(Number(limit) || 64, 1), 512)
    return this.db.prepare(
      `SELECT c.id, c.heading, c.text, d.title
         FROM chunks c
         JOIN documents d ON d.id = c.doc_id
         LEFT JOIN chunk_vectors v ON v.chunk_id = c.id AND v.model = ?
        WHERE d.archived = 0 AND v.chunk_id IS NULL
        ORDER BY c.id ASC LIMIT ?`,
    ).all(String(model), cap).map((row) => ({
      id: row.id, title: row.title, heading: row.heading, text: row.text,
    }))
  }

  /** Persist normalized Float32 vectors for chunks (transactional). */
  putChunkVectors(model, items) {
    if (!items || items.length === 0) return 0
    const stamp = now()
    const stmt = this.db.prepare(
      `INSERT INTO chunk_vectors (chunk_id, model, dim, vector, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(chunk_id) DO UPDATE SET model = excluded.model, dim = excluded.dim, vector = excluded.vector, updated_at = excluded.updated_at`,
    )
    this.#transaction(() => {
      for (const item of items) {
        const vector = item.vector instanceof Float32Array ? item.vector : Float32Array.from(item.vector)
        const bytes = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength)
        stmt.run(item.chunkId, String(model), vector.length, bytes, stamp)
      }
    })
    return items.length
  }

  /** Coverage statistics for one embedding model. */
  vectorStats(model) {
    const row = this.db.prepare(
      `SELECT
         (SELECT COUNT(*) FROM chunks c JOIN documents d ON d.id = c.doc_id WHERE d.archived = 0) AS total,
         (SELECT COUNT(*) FROM chunks c JOIN documents d ON d.id = c.doc_id
            JOIN chunk_vectors v ON v.chunk_id = c.id AND v.model = ? WHERE d.archived = 0) AS embedded`,
    ).get(String(model))
    const total = Number(row?.total || 0)
    const embedded = Number(row?.embedded || 0)
    return { total_chunks: total, embedded_chunks: embedded, coverage: total === 0 ? 1 : Number((embedded / total).toFixed(4)) }
  }

  /** Every active embedded chunk for one model, optionally scoped by library/part. */
  vectorCandidates(model, { library, part = 'all' } = {}) {
    const args = [String(model)]
    let sql = `
      SELECT c.id AS chunk_id, c.doc_id, c.library, c.heading, c.text, c.ordinal,
             d.title, d.kind, d.tags, v.dim, v.vector
        FROM chunk_vectors v
        JOIN chunks c ON c.id = v.chunk_id
        JOIN documents d ON d.id = c.doc_id
       WHERE v.model = ? AND d.archived = 0
    `
    if (library) { sql += ' AND d.library = ?'; args.push(String(library)) }
    if (part === 'live') sql += " AND d.kind = 'note'"
    else if (part === 'dead') sql += " AND d.kind = 'source'"
    const rows = this.db.prepare(sql).all(...args)
    return rows.map((row) => {
      const buffer = row.vector
      const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
      // Copy into an aligned buffer so Float32Array never reads at a bad offset.
      const copy = new Uint8Array(bytes.byteLength)
      copy.set(bytes)
      return {
        chunk_id: row.chunk_id, doc_id: row.doc_id, library: row.library,
        heading: row.heading || undefined, text: row.text, title: row.title,
        part: row.kind === 'note' ? 'live' : 'dead', tags: row.tags || undefined,
        dim: Number(row.dim), vector: new Float32Array(copy.buffer),
      }
    })
  }

  /** Read a character range of a document by id. */
  read(docId, { offset = 0, limit = 6000 } = {}) {
    const id = String(docId ?? '').trim()
    if (!id) throw new Error('doc_id 不能为空')
    const row = this.getDocument(id)
    if (!row) throw new Error(`找不到文档 ${id}；先 lkb_search 或 lkb_status 找正确的 doc_id`)
    const chars = [...row.content]
    const start = Math.min(Math.max(Number.parseInt(String(offset), 10) || 0, 0), chars.length)
    const want = Math.min(Math.max(Number.parseInt(String(limit), 10) || 6000, 1), 12000)
    const end = Math.min(start + want, chars.length)
    return {
      doc_id: row.id,
      title: row.title,
      library: row.library,
      part: row.kind === 'note' ? 'live' : 'dead',
      format: row.format,
      tags: row.tags || undefined,
      source: row.source || undefined,
      archived: Boolean(row.archived),
      chars: chars.length,
      offset: start,
      text: chars.slice(start, end).join(''),
      next_offset: end < chars.length ? end : undefined,
      truncated: end < chars.length,
    }
  }

  /**
   * Active live entries with full content, newest first, for automatic prompt
   * injection. The tool layer enforces the character budget.
   */
  liveEntriesForPrompt(limit = 100) {
    const cap = Math.min(Math.max(Number(limit) || 100, 1), 500)
    return this.db.prepare(
      `SELECT id, library, title, content, tags, updated_at FROM documents
        WHERE kind = 'note' AND archived = 0
        ORDER BY updated_at DESC, id ASC LIMIT ?`,
    ).all(cap).map((row) => ({
      doc_id: row.id, library: row.library, title: row.title,
      content: row.content, tags: row.tags || undefined, updated_at: row.updated_at,
    }))
  }

  /** Active live entries (活库), newest first; used by status and consolidation workflows. */
  listLiveEntries({ library, limit = 30, includeArchived = false } = {}) {
    const cap = Math.min(Math.max(Number(limit) || 30, 1), 100)
    const args = []
    let sql = `SELECT id, library, title, tags, source, char_count, archived, created_at, updated_at
                 FROM documents WHERE kind = 'note'`
    if (!includeArchived) sql += ' AND archived = 0'
    if (library) { sql += ' AND library = ?'; args.push(library) }
    sql += ' ORDER BY updated_at DESC, id LIMIT ?'
    args.push(cap)
    return this.db.prepare(sql).all(...args).map((row) => ({
      doc_id: row.id,
      library: row.library,
      part: 'live',
      title: row.title,
      tags: row.tags || undefined,
      source: row.source || undefined,
      chars: row.char_count,
      archived: Boolean(row.archived),
      updated_at: row.updated_at,
    }))
  }

  /**
   * Counts for both compartments of each library:
   *   dead_documents — user-provided source material (read-only to the model)
   *   live_entries   — model-editable specialization notes/parameters
   */
  stats(library) {
    const args = library ? [library] : []
    const where = library ? ' WHERE library = ?' : ''
    const byLibrary = this.db.prepare(
      `SELECT library,
              SUM(CASE WHEN kind = 'source' AND archived = 0 THEN 1 ELSE 0 END) AS dead_documents,
              SUM(CASE WHEN kind = 'note' AND archived = 0 THEN 1 ELSE 0 END) AS live_entries,
              SUM(CASE WHEN kind = 'note' AND archived = 1 THEN 1 ELSE 0 END) AS archived_live_entries,
              COALESCE(SUM(CASE WHEN archived = 0 THEN char_count ELSE 0 END), 0) AS chars
         FROM documents${where} GROUP BY library ORDER BY library`,
    ).all(...args)
    const libraries = {}
    let deadDocuments = 0
    let liveEntries = 0
    let archivedLive = 0
    let chars = 0
    for (const row of byLibrary) {
      libraries[row.library] = {
        dead_documents: Number(row.dead_documents || 0),
        live_entries: Number(row.live_entries || 0),
        archived_live_entries: Number(row.archived_live_entries || 0),
        chars: Number(row.chars || 0),
      }
      deadDocuments += Number(row.dead_documents || 0)
      liveEntries += Number(row.live_entries || 0)
      archivedLive += Number(row.archived_live_entries || 0)
      chars += Number(row.chars || 0)
    }
    const chunkRow = this.db.prepare(
      `SELECT COUNT(*) AS n FROM chunks c JOIN documents d ON d.id = c.doc_id
        WHERE d.archived = 0${library ? ' AND d.library = ?' : ''}`,
    ).get(...args)
    const last = this.db.prepare(`SELECT MAX(updated_at) AS t FROM documents${where}`).get(...args)
    return {
      library: library || '（全部）',
      dead_documents: deadDocuments,
      live_entries: liveEntries,
      archived_live_entries: archivedLive,
      chunks: Number(chunkRow?.n || 0), chars,
      libraries, updated_at: last?.t || undefined,
      retrieval: 'SQLite FTS5 / BM25（中文按字索引 + 二元组查询；不使用 embedding）',
    }
  }
}
