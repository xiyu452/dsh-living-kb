/**
 * The seven model-facing tools of the living knowledge base.
 *
 * Every tool is a thin wrapper: storage and BM25 search live in db.js, file
 * extraction in parsers.js. The tools only take plain JSON, so any model that
 * can call DSH tools can use the same knowledge base.
 *
 * @module dsh-living-kb/tools
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { chunkText } from './chunker.js'
import { libraryPaths, sanitizeLibraryName } from './config.js'
import { LivingKB } from './db.js'
import { HybridIndex } from './embeddings.js'
import { extractText, isSupportedName, extOf, SUPPORTED_EXTENSIONS } from './parsers.js'
import { renderLiveDigest } from './live-prompt.js'
import { normalizeText, sha256Hex } from './text.js'

const OUTPUT_SCHEMA = { type: 'object', additionalProperties: true }
const MAX_FILES_PER_INGEST = 4000
const SKIP_ENTRIES = new Set([
  '.git', '.svn', '.hg', 'node_modules', '__pycache__', '.venv', 'venv', '.idea', '.vscode',
  '.DS_Store', 'Thumbs.db',
])

const message = (error) => (error instanceof Error ? error.message : String(error))

function content(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return [{ type: 'text', text }]
}

/** Tool results must be lossless JSON; drop undefined and non-finite numbers. */
function lossless(value) {
  if (value === null || value === undefined) return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.map(lossless).filter((item) => item !== undefined)
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      out[key] = lossless(item)
    }
    return out
  }
  return String(value)
}

function define({ name, description, parameters, run }, state) {
  const tool = {
    name,
    description,
    parameters,
    output: { schema: OUTPUT_SCHEMA, render: (_args, value) => content(value) },
    execute: async (args, exec) => {
      const sessionId = exec && exec.agent
        ? (exec.agent.session && exec.agent.session.id) || exec.agent.id
        : undefined
      if (sessionId && state && state.sessionControl && !state.sessionControl.isEnabled(sessionId)) {
        throw new Error('活知识库在当前对话已关闭：请点击输入栏里的「知识库」开关重新开启，再调用知识库工具。')
      }
      const value = lossless(await run(args && typeof args === 'object' ? args : {}, exec))
      return value === undefined ? null : value
    },
  }
  // Internal only (non-enumerable): lets lkb_sync_inbox reuse lkb_ingest's
  // implementation without exposing an extra property to the tool registry.
  Object.defineProperty(tool, 'run', { value: run, enumerable: false })
  return tool
}

function tagsToText(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean).join(', ')
  if (typeof value === 'string') return value.split(/[,，;；]/).map((v) => v.trim()).filter(Boolean).join(', ')
  return ''
}

function noteText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim()
}

function expandHome(raw) {
  let value = String(raw ?? '').trim()
  if (!value) throw new Error('path 不能为空')
  if (value === '~') return path.resolve(process.env.USERPROFILE || process.env.HOME || '.')
  if (/^~[\\/]/.test(value)) {
    const home = process.env.USERPROFILE || process.env.HOME || ''
    value = path.join(home, value.slice(2))
  }
  return path.resolve(value)
}

/** Collect files under one path, skipping hidden directories and dependency trees. */
async function collectFiles(target, recursive) {
  const stat = await fsp.stat(target)
  if (stat.isFile()) return { files: [{ path: target, size: stat.size, mtimeMs: stat.mtimeMs }], truncated: false }
  if (!stat.isDirectory()) throw new Error(`不是普通文件或目录：${target}`)
  const files = []
  let truncated = false
  const walk = async (dir, depth) => {
    if (truncated) return
    if (depth > 24) return
    let entries
    try { entries = await fsp.readdir(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (truncated) return
      if (entry.name.startsWith('.') || SKIP_ENTRIES.has(entry.name)) continue
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) continue
      let childStat
      try { childStat = await fsp.stat(full) } catch { continue }
      if (childStat.isDirectory()) {
        if (recursive) await walk(full, depth + 1)
      } else if (childStat.isFile()) {
        if (files.length >= MAX_FILES_PER_INGEST) { truncated = true; return }
        files.push({ path: full, size: childStat.size, mtimeMs: childStat.mtimeMs })
      }
    }
  }
  await walk(target, 0)
  return { files, truncated }
}

function yamlString(value) {
  return JSON.stringify(String(value ?? ''))
}

/**
 * Write a portable Markdown copy into the vault.
 * Internal `kind` values are 'source' (死库/dead, read-only) and 'note'
 * (活库/live, editable by the model); the public label is `part`.
 */
async function writeVaultCopy(layout, { library, id, kind, title, tags, source, updatedAt, content, format }) {
  const paths = libraryPaths(layout, library)
  const part = kind === 'note' ? 'live' : 'dead'
  const dir = part === 'live' ? paths.live : paths.dead
  await fsp.mkdir(dir, { recursive: true })
  const file = path.join(dir, `${id}.md`)
  const front = [
    '---',
    `id: ${yamlString(id)}`,
    `title: ${yamlString(title)}`,
    `library: ${yamlString(library)}`,
    `part: ${yamlString(part)}`,
    `kind: ${yamlString(kind)}`,
    `format: ${yamlString(format)}`,
    tags ? `tags: ${yamlString(tags)}` : undefined,
    source ? `source: ${yamlString(source)}` : undefined,
    `updated_at: ${yamlString(updatedAt || new Date().toISOString())}`,
    '---',
    '',
    kind === 'note' ? `# ${title}\n\n${content}\n` : `${content}\n`,
  ].filter((line) => line !== undefined).join('\n')
  await fsp.writeFile(file, front, 'utf8')
  return file
}

/**
 * @param {object} runtime
 * @param {object} runtime.cfg resolved plugin config
 * @param {object} runtime.layout knowledge base paths
 * @param {object} runtime.state plugin-scoped status/errors
 */
export function buildTools({ cfg, layout, state }) {
  const localDefine = (spec) => define(spec, state)
  let kbPromise
  const kb = () => {
    if (!kbPromise) {
      kbPromise = (async () => {
        const instance = new LivingKB(layout.db)
        await instance.open()
        return instance
      })()
      kbPromise.catch(() => { kbPromise = undefined })
    }
    return kbPromise
  }
  const close = () => {
    const pending = kbPromise
    kbPromise = undefined
    if (!pending) return
    void pending.then((store) => store.close()).catch(() => {})
  }

  /**
   * Refresh the cached 活库 digest that the system-prompt callback reads.
   * Called on startup and after every live-store mutation, so a preference
   * written by one model reaches the next prompt assembly with no reload.
   */
  const refreshLivePrompt = (store) => {
    const previous = state.livePrompt
    try {
      state.livePrompt = cfg.livePromptChars > 0
        ? renderLiveDigest(store.liveEntriesForPrompt(), cfg.livePromptChars)
        : ''
    } catch (error) {
      state.livePrompt = ''
      state.errors.push(`加载活库特化参数失败：${message(error)}`)
    }
    // A changed digest must be published as a fresh section registration:
    // DSH notifies live sessions through registry change, and each session
    // compares the new text with its committed projection on next assembly.
    if (state.livePrompt !== previous) {
      try { state.refreshSystemPrompt?.() } catch (error) { state.errors.push(`刷新系统提示失败：${message(error)}`) }
    }
  }

  let vectorIndex
  const getVectorIndex = (store) => {
    if (!vectorIndex) vectorIndex = new HybridIndex({ cfg, store })
    return vectorIndex
  }
  /** Background vector backfill; never blocks ingest or status. Failure degrades to BM25. */
  const warmVectors = (store) => {
    if (!cfg.embedding.enabled) return
    const index = getVectorIndex(store)
    void index.backfill().catch((error) => {
      index.lastError = message(error)
      if (!state.errors.includes(`向量索引不可用：${index.lastError}`)) {
        state.errors.push(`向量索引不可用：${index.lastError}`)
      }
    })
  }

  // Open eagerly in the background so existing live entries are in the prompt
  // even before the first tool call of a session; warm embeddings at the same time.
  void kb().then((store) => {
    refreshLivePrompt(store)
    if (cfg.embedding.warmup) warmVectors(store)
  }).catch((error) => {
    state.errors.push(`打开知识库失败：${message(error)}`)
  })

  const listInboxLibraries = async () => {
    try {
      const entries = await fsp.readdir(cfg.inbox, { withFileTypes: true })
      return entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIP_ENTRIES.has(entry.name))
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b))
    } catch {
      return []
    }
  }

  const status = localDefine({
    name: 'lkb_status',
    description: '查看知识库的两部分：死库（用户提供的资料，只读）的文档数与活库（模型可自由修改的特化参数/笔记）的条目数、块数、字符数、存储路径，并列出最近的活库条目 doc_id 与标题。回答“知识库有什么/多大”、查看桌面投料区路径或准备整理、精简活库前先调用它。',
    parameters: {
      type: 'object',
      properties: {
        library: { type: 'string', description: '只看某个知识库（库名）；省略则汇总全部。' },
        notes_limit: { type: 'integer', description: '列出最近多少条笔记的 doc_id 与标题，默认 30，上限 100。' },
      },
      additionalProperties: false,
    },
    run: async (args) => {
      const store = await kb()
      refreshLivePrompt(store)
      const library = args.library === undefined ? undefined : sanitizeLibraryName(args.library)
      const embeddingInfo = getVectorIndex(store).info()
      const coverage = embeddingInfo.coverage
      const retrieval = embeddingInfo.enabled
        ? `混合检索：BM25 + 本地语义向量（${embeddingInfo.model}），RRF 融合；向量已覆盖 ${coverage?.embedded_chunks ?? 0}/${coverage?.total_chunks ?? 0} 块`
        : `SQLite FTS5 / BM25 词面检索（中文按字索引 + 二元组查询）；向量增强未启用${embeddingInfo.configured ? '或不可用' : ''}`
      const stats = { ...store.stats(library), retrieval }
      return {
        vault: layout.root,
        inbox: cfg.inbox,
        inbox_libraries: await listInboxLibraries(),
        database: layout.db,
        libraries_dir: layout.libraries,
        structure: {
          dead: '死库：用户提供的资料，只读；模型只能 lkb_search/lkb_read，不能改写或归档',
          live: '活库：模型可自由新增/更新/软归档的特化参数与笔记；以 Markdown 存放在 libraries/<库>/live/',
          inbox: '投料区：用户把原始资料放进 inbox/<库名>/；说“同步我的知识库资料”时调用 lkb_sync_inbox 导入死库',
        },
        retrieval,
        embedding: embeddingInfo,
        supported_formats: SUPPORTED_EXTENSIONS,
        stats,
        live_entries: store.listLiveEntries({ library, limit: args.notes_limit ?? 30 }),
        live_prompt: {
          enabled: cfg.livePromptChars > 0,
          budget_chars: cfg.livePromptChars,
          injected_chars: state.livePrompt.length,
          auto_injected: state.livePrompt.length > 0,
        },
        errors: state.errors.slice(-5),
      }
    },
  })

  const ingest = localDefine({
    name: 'lkb_ingest',
    description:
      '把用户提供的本机文件或目录（递归）导入【死库】：抽取 Markdown/TXT/HTML/PDF/DOCX/XLSX/PPTX/EPUB/代码等文本，按标题和句子边界切块，建立本地 FTS5 全文索引。只在用户明确给出资料路径时调用；它与 lkb_sync_inbox 是写入死库的两个入口，内容只来自用户资料。原始文件只读不改；同一路径未变化会跳过，同一库内重复内容会去重。首次导入后建议再用 lkb_status 确认数量。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '文件或目录的绝对路径（支持 ~ 开头）。目录会递归扫描，自动跳过隐藏目录、node_modules、.git 等。' },
        library: { type: 'string', description: '放入哪个知识库（每个库都有自己的死库和活库）；省略默认 default。目录导入时建议用有意义的库名，如“公司制度”“项目资料”。' },
        tags: { type: 'string', description: '可选标签，逗号分隔。' },
        recursive: { type: 'boolean', description: '目录是否递归子目录，默认 true。' },
        force: { type: 'boolean', description: 'true 时即使文件未变化也强制重新解析、切块并替换索引，默认 false。' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    run: async (args) => {
      const store = await kb()
      const sourcePath = expandHome(args.path)
      const library = sanitizeLibraryName(args.library)
      const tags = tagsToText(args.tags)
      const recursive = args.recursive !== false
      const force = Boolean(args.force)
      const { files, truncated } = await collectFiles(sourcePath, recursive)
      const result = {
        ok: true, part: 'dead', library, source: sourcePath, files_found: files.length, truncated,
        inserted: [], updated: [], duplicates: [], skipped: [], errors: [],
        counts: { inserted: 0, updated: 0, unchanged: 0, duplicate: 0, skipped: 0, failed: 0 },
      }
      const note = (list, item, cap = 25) => { if (list.length < cap) list.push(item) }

      for (const file of files) {
        const name = path.basename(file.path)
        const ext = extOf(name)
        try {
          if (!isSupportedName(name)) {
            result.counts.skipped += 1
            note(result.skipped, { path: file.path, reason: `不支持的格式 ${ext || '（无扩展名）'}` })
            continue
          }
          if (file.size > cfg.maxFileBytes) {
            result.counts.skipped += 1
            note(result.skipped, { path: file.path, reason: `文件 ${file.size} 字节，超过上限 ${cfg.maxFileBytes}` })
            continue
          }
          if (file.size === 0) {
            result.counts.skipped += 1
            note(result.skipped, { path: file.path, reason: '空文件' })
            continue
          }
          const buffer = await fsp.readFile(file.path)
          const hash = sha256Hex(buffer)
          const extracted = await extractText(buffer, ext)
          const textContent = normalizeText(extracted)
          if (!textContent) {
            result.counts.skipped += 1
            note(result.skipped, { path: file.path, reason: '没有可抽取的文本（可能是扫描件、纯图片或空文档）' })
            continue
          }
          const chunks = chunkText(textContent, { maxChars: cfg.chunkChars, overlap: cfg.chunkOverlap })
          if (chunks.length === 0) {
            result.counts.skipped += 1
            note(result.skipped, { path: file.path, reason: '切块后为空' })
            continue
          }
          const title = name.replace(/\.[^.]+$/, '') || name
          const outcome = store.ingestSource({
            library, title, format: ext.replace(/^\./, ''), source: path.resolve(file.path),
            hash, size: file.size, mtime: Math.round(file.mtimeMs), content: textContent, chunks, tags, force,
          })
          if (outcome.status === 'inserted' || outcome.status === 'updated') {
            result.counts[outcome.status] += 1
            const doc = store.getDocument(outcome.docId)
            let vaultFile
            try {
              vaultFile = await writeVaultCopy(layout, {
                library: doc.library, id: doc.id, kind: doc.kind, title: doc.title, tags: doc.tags,
                source: doc.source, updatedAt: doc.updated_at, content: doc.content, format: doc.format,
              })
            } catch (error) {
              state.errors.push(`写入 Markdown 副本失败：${message(error)}`)
            }
            note(result[outcome.status], {
              doc_id: outcome.docId, title: outcome.title, chunks: outcome.chunks, path: file.path, vault_file: vaultFile,
            })
          } else if (outcome.status === 'unchanged') {
            result.counts.unchanged += 1
          } else if (outcome.status === 'duplicate') {
            result.counts.duplicate += 1
            note(result.duplicates, { path: file.path, same_as: outcome.duplicateOf, title: outcome.title })
          }
        } catch (error) {
          result.counts.failed += 1
          note(result.errors, { path: file.path, error: message(error) })
        }
      }
      result.stats = store.stats(library)
      warmVectors(store)
      return result
    },
  })

  const syncInbox = localDefine({
    name: 'lkb_sync_inbox',
    description:
      '同步桌面「死库投料区」（配置项 inbox）：里面每个子文件夹名就是一个知识库名，把各文件夹里的新增/修改资料导入对应的死库并建立索引。用户说“同步我的知识库资料 / 刷新知识库 / 我把资料放到桌面投料区了”时调用。只写死库，不改活库；未变化文件跳过，空文件夹忽略；原始文件保留在投料区。',
    parameters: {
      type: 'object',
      properties: {
        library: { type: 'string', description: '只同步某个库的投料子文件夹；省略则同步投料区下全部库文件夹。' },
        tags: { type: 'string', description: '可选标签，逗号分隔，应用到本次同步的文件。' },
        recursive: { type: 'boolean', description: '每个库文件夹内是否递归子目录，默认 true。' },
        force: { type: 'boolean', description: 'true 时强制重新解析、切块并替换索引，默认 false。' },
      },
      additionalProperties: false,
    },
    run: async (args) => {
      const store = await kb()
      let entries
      try {
        entries = await fsp.readdir(cfg.inbox, { withFileTypes: true })
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          return { ok: true, inbox: cfg.inbox, libraries: [], message: '投料区目录尚不存在；先创建 inbox/<库名>/ 并放入资料。' }
        }
        throw error
      }
      const only = args.library === undefined ? undefined : sanitizeLibraryName(args.library)
      const folders = entries
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && !SKIP_ENTRIES.has(entry.name))
        .map((entry) => ({ folder: entry.name, library: sanitizeLibraryName(entry.name) }))
        .filter((entry) => !only || entry.library === only)
        .sort((a, b) => a.folder.localeCompare(b.folder))
      if (only && folders.length === 0) {
        const available = await listInboxLibraries()
        throw new Error(`投料区没有名为“${only}”的库文件夹；现有：${available.join('、') || '（无）'}`)
      }
      const totals = { inserted: 0, updated: 0, unchanged: 0, duplicate: 0, skipped: 0, failed: 0 }
      const libraries = []
      for (const entry of folders) {
        const folderPath = path.join(cfg.inbox, entry.folder)
        const result = await ingest.run({
          path: folderPath, library: entry.library, tags: args.tags,
          recursive: args.recursive !== false, force: Boolean(args.force),
        })
        for (const key of Object.keys(totals)) totals[key] += result.counts[key]
        libraries.push({
          library: entry.library, folder: folderPath, files_found: result.files_found,
          counts: result.counts, stats: result.stats.libraries[entry.library] || null,
          inserted: result.inserted.map((x) => ({ doc_id: x.doc_id, title: x.title, chunks: x.chunks })),
          updated: result.updated.map((x) => ({ doc_id: x.doc_id, title: x.title, chunks: x.chunks })),
          duplicates: result.duplicates, skipped: result.skipped, errors: result.errors,
        })
      }
      return {
        ok: true, part: 'dead', inbox: cfg.inbox, libraries_synced: libraries.length,
        totals, libraries,
        message: folders.length === 0 ? '投料区里还没有库文件夹；创建 inbox/<库名>/ 并放入资料后再同步。' : undefined,
      }
    },
  })

  const search = localDefine({
    name: 'lkb_search',
    description:
      '同时检索知识库的两部分：死库（用户资料，part=dead）与活库（模型可修改的特化参数/笔记，part=live）。默认使用混合检索：BM25 词面召回（精确术语、数字、条款号）+ 本地中文语义向量召回（换说法的概念），两路结果用 RRF 融合；向量不可用时自动回退 BM25。支持中文任意长度与英文。每条结果含 doc_id、part、标题、小标题、所在库、全文块 text，以及 matched_by（bm25/vector）、lexical_rank、vector_rank、vector_similarity 等溯源信息。回答前先用它：用户偏好、规则、术语等特化知识在活库；资料事实在死库。可用 part 限定；mode="keyword" 可强制只做词面检索。没有命中时换同义词、更短的中文词或英文原词再搜；仍没有就如实说没找到。片段不够时再用 lkb_read 读上下文。注意：返回的 text 是供你阅读理解的原始材料，不是最终回答；请理解、筛选、综合后用自己的话重新输出，标注出处，不要整段照抄。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索词或自然语言问题，例如“出差住酒店一晚最多能花多少钱”“报销流程”“回答风格偏好”。' },
        library: { type: 'string', description: '只搜某个知识库（库名）；省略搜全部库。' },
        part: { type: 'string', enum: ['all', 'live', 'dead'], description: '搜哪一部分：all=死库+活库（默认）；live=只搜活库（特化参数/笔记）；dead=只搜死库（用户资料）。' },
        mode: { type: 'string', enum: ['auto', 'hybrid', 'keyword'], description: '检索模式：auto=启用时混合检索/未启用时 BM25（默认）；hybrid=要求混合检索，失败自动回退 BM25；keyword=强制仅 BM25 词面检索（精确术语/编号可用）。' },
        limit: { type: 'integer', description: '返回多少个原文块，默认 6，上限 15。' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    run: async (args) => {
      const store = await kb()
      const library = args.library === undefined ? undefined : sanitizeLibraryName(args.library)
      const limit = Math.min(Math.max(Number(args.limit) || cfg.searchLimit, 1), 15)
      const part = ['live', 'dead'].includes(args.part) ? args.part : 'all'
      const mode = ['hybrid', 'keyword'].includes(args.mode) ? args.mode : 'auto'
      const result = await getVectorIndex(store).search({ query: String(args.query ?? ''), library, limit, part, mode })
      return { ...result, library: library || '（全部）' }
    },
  })

  const read = localDefine({
    name: 'lkb_read',
    description: '按 doc_id 读取一篇死库资料（part=dead）或活库条目（part=live）的正文，按字符分页（默认从开头读 6000 字，单次最多 12000 字）。当 lkb_search 返回的片段不足以回答、需要核对上下文，或整理活库前需要读旧条目时调用；返回 next_offset 时可用它继续读。只读，不会修改任何内容。读到的原文供理解与转述；除非用户要求逐字引用，否则请用自己的话重新组织输出并标出处。',
    parameters: {
      type: 'object',
      properties: {
        doc_id: { type: 'string', description: 'lkb_search 或 lkb_status 返回的文档 id（src-… 或 note-…）。' },
        offset: { type: 'integer', description: '起始字符偏移，默认 0。' },
        limit: { type: 'integer', description: '本次读取字符数，默认 6000，上限 12000。' },
      },
      required: ['doc_id'],
      additionalProperties: false,
    },
    run: async (args) => {
      const store = await kb()
      return store.read(args.doc_id, { offset: args.offset ?? 0, limit: args.limit ?? 6000 })
    },
  })

  const distill = localDefine({
    name: 'lkb_distill',
    description:
      '写入【活库】：把对话中总结出的可复用知识、偏好、规则、术语、结论或方法，写成一条模型可自由修改的 Markdown 特化条目；同一库内同名条目会被更新而不是重复新增。活库由模型维护，可在用户要求“记住/沉淀/总结进知识库”时调用，也可在发现明确的长期偏好或重要结论时主动维护，但不要把一次性闲聊、猜测或未经证实的说法写入。content 应简洁、自包含、去重。写入/更新/归档立即落库并重新发布摘要；下一次用户消息开启的新一轮自动生效，新建会话立即读取最新内容。若新条目合并替代了若干旧条目，把旧条目 doc_id 放进 replaces 软归档；只能归档活库条目，死库资料永远只读。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '活库条目标题；同一库内相同标题会更新同一条，而不是新增重复条目。' },
        content: { type: 'string', description: '蒸馏后的 Markdown 正文，简洁、自包含、可独立阅读；建议写清适用范围和结论。' },
        library: { type: 'string', description: '存入哪个知识库的活库；省略默认 default。' },
        tags: { type: 'string', description: '可选标签，逗号分隔，例如“偏好,回答风格”或“术语,报销”。' },
        source: { type: 'string', description: '可选来源说明，例如“2026-12-19 关于年假计算的对话”。' },
        replaces: { type: 'array', items: { type: 'string' }, description: '可选：被这条新条目替代的旧活库条目 doc_id（note-…）列表，仅同库活库条目生效。' },
      },
      required: ['title', 'content'],
      additionalProperties: false,
    },
    run: async (args) => {
      const store = await kb()
      const library = sanitizeLibraryName(args.library)
      const title = noteText(args.title).replace(/\s+/g, ' ')
      const body = noteText(args.content)
      if (!title) throw new Error('title 不能为空')
      if ([...title].length > 200) throw new Error('title 过长（上限 200 字符）')
      if (!body) throw new Error('content 不能为空')
      if ([...body].length > 200000) throw new Error('content 过长（上限 200000 字符）')
      const tags = tagsToText(args.tags)
      const source = noteText(args.source)
      const replaces = Array.isArray(args.replaces) ? args.replaces.map((v) => String(v)) : []
      const chunks = chunkText(body, { maxChars: cfg.chunkChars, overlap: cfg.chunkOverlap })
      const outcome = store.upsertNote({ library, title, content: body, tags, source, replaces, chunks })
      refreshLivePrompt(store)
      warmVectors(store)
      const doc = outcome.file
      let vaultFile
      try {
        vaultFile = await writeVaultCopy(layout, {
          library: doc.library, id: doc.id, kind: 'note', title: doc.title, tags: doc.tags,
          source: doc.source, updatedAt: doc.updated_at, content: doc.content, format: 'md',
        })
      } catch (error) {
        state.errors.push(`写入笔记 Markdown 失败：${message(error)}`)
      }
      return {
        ok: true, part: 'live', status: outcome.status, doc_id: outcome.docId, library: outcome.library, title: outcome.title,
        tags: outcome.tags || undefined, chunks: outcome.chunks, chars: doc.char_count,
        archived_ids: outcome.archived, rejected_replaces: outcome.rejected.length ? outcome.rejected : undefined,
        live_file: vaultFile,
      }
    },
  })

  const forget = localDefine({
    name: 'lkb_forget',
    description: '把一条【活库】特化条目软归档（从检索中隐藏，Markdown 副本保留，可由同名 lkb_distill 重新激活）。模型可自由维护活库。只接受 note-… 活库条目 id；死库资料 src-… 只读，不能被归档或删除。用于清理过时、重复或错误的特化条目；若只是合并替换，优先在 lkb_distill 的 replaces 里一次完成。',
    parameters: {
      type: 'object',
      properties: {
        doc_id: { type: 'string', description: '要归档的活库条目 id（note-…）。' },
      },
      required: ['doc_id'],
      additionalProperties: false,
    },
    run: async (args) => {
      const store = await kb()
      try {
        return store.archiveNote(String(args.doc_id ?? '').trim())
      } finally {
        refreshLivePrompt(store)
      }
    },
  })

  return {
    tools: [status, ingest, syncInbox, search, read, distill, forget],
    close,
    operations: {
      status: (args = {}) => status.run(args),
      syncInbox: (args = {}) => syncInbox.run(args),
    },
  }
}
