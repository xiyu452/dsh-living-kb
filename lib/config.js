/**
 * Configuration and on-disk layout for the living knowledge base.
 *
 * Every field falls back to a sensible default, so an empty row config works.
 * The data directory is deliberately independent of any generative model:
 * it contains one SQLite index (BM25 + optional local embedding vectors) plus
 * plain Markdown copies.
 *
 * @module dsh-living-kb/config
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')

export const DEFAULTS = Object.freeze({
  root: path.join(DSH_HOME, 'living-kb'),
  maxFileBytes: 50 * 1024 * 1024,
  chunkChars: 1200,
  chunkOverlap: 160,
  searchLimit: 6,
  livePromptChars: 4000,
  embedding: Object.freeze({
    enabled: false,
    provider: 'local',
    model: 'Xenova/bge-small-zh-v1.5',
    dtype: 'q8',
    cacheDir: '',
    remoteHost: 'https://hf-mirror.com/',
    maxChars: 700,
    batchSize: 16,
    rrfK: 60,
    vectorWeight: 0.9,
    lexicalWeight: 1.0,
    questionVectorWeight: 1.6,
    questionLexicalWeight: 0.4,
    minSimilarity: 0.42,
    warmup: true,
    allowDownload: true,
  }),
})

const str = (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined)

function num(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(Math.round(n), min), max)
}

function float(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(n, min), max)
}

/** Resolve row config into absolute paths and safe numeric limits. */
export function resolveConfig(config) {
  const raw = config && typeof config === 'object' ? config : {}
  const chunkChars = num(raw.chunkChars, DEFAULTS.chunkChars, 300, 4000)
  const chunkOverlap = num(raw.chunkOverlap, DEFAULTS.chunkOverlap, 0, Math.floor(chunkChars / 2))
  const root = path.resolve(str(raw.root) ?? DEFAULTS.root)
  const rawEmb = raw.embedding && typeof raw.embedding === 'object' ? raw.embedding : {}
  const embedding = {
    enabled: rawEmb.enabled === undefined ? DEFAULTS.embedding.enabled : Boolean(rawEmb.enabled),
    provider: str(rawEmb.provider) ?? DEFAULTS.embedding.provider,
    model: str(rawEmb.model) ?? DEFAULTS.embedding.model,
    dtype: str(rawEmb.dtype) ?? DEFAULTS.embedding.dtype,
    cacheDir: path.resolve(str(rawEmb.cacheDir) ?? path.join(root, 'models')),
    remoteHost: str(rawEmb.remoteHost) ?? DEFAULTS.embedding.remoteHost,
    maxChars: num(rawEmb.maxChars, DEFAULTS.embedding.maxChars, 128, 4000),
    batchSize: num(rawEmb.batchSize, DEFAULTS.embedding.batchSize, 1, 64),
    rrfK: num(rawEmb.rrfK, DEFAULTS.embedding.rrfK, 1, 1000),
    vectorWeight: float(rawEmb.vectorWeight, DEFAULTS.embedding.vectorWeight, 0, 10),
    lexicalWeight: float(rawEmb.lexicalWeight, DEFAULTS.embedding.lexicalWeight, 0, 10),
    questionVectorWeight: float(rawEmb.questionVectorWeight, DEFAULTS.embedding.questionVectorWeight, 0, 10),
    questionLexicalWeight: float(rawEmb.questionLexicalWeight, DEFAULTS.embedding.questionLexicalWeight, 0, 10),
    minSimilarity: float(rawEmb.minSimilarity, DEFAULTS.embedding.minSimilarity, -1, 1),
    warmup: rawEmb.warmup === undefined ? DEFAULTS.embedding.warmup : Boolean(rawEmb.warmup),
    allowDownload: rawEmb.allowDownload === undefined ? DEFAULTS.embedding.allowDownload : Boolean(rawEmb.allowDownload),
  }
  return {
    root,
    inbox: path.resolve(str(raw.inbox) ?? path.join(root, 'inbox')),
    maxFileBytes: num(raw.maxFileBytes, DEFAULTS.maxFileBytes, 1024, 500 * 1024 * 1024),
    chunkChars,
    chunkOverlap,
    searchLimit: num(raw.searchLimit, DEFAULTS.searchLimit, 1, 15),
    livePromptChars: num(raw.livePromptChars, DEFAULTS.livePromptChars, 0, 20000),
    embedding,
  }
}

/** Paths inside the knowledge base's own directory. */
export function kbLayout(root, inbox = path.join(root, 'inbox')) {
  return {
    root,
    inbox,
    db: path.join(root, 'living.db'),
    libraries: path.join(root, 'libraries'),
    readme: path.join(root, 'README.md'),
  }
}

const README = `# 活知识库 · 数据目录

这个目录由 DSH 插件 \`dsh-living-kb\` 创建和维护。检索可选纯本地词面（FTS5/BM25）或混合检索（BM25 + 本地中文语义向量，不调用云端生成模型；向量模型独立于对话模型）。
每个知识库（\`libraries/<库名>/\`）分成两部分：

| 路径 | 部分 | 谁能改 | 作用 |
|---|---|---|---|
| \`dead/<文档id>.md\` | 死库 | 用户提供的原始文件 | 从资料抽取出的纯文本/Markdown，只读依据 |
| \`live/<条目id>.md\` | 活库 | 模型可自由增删改 | 从对话沉淀的特化参数：偏好、规则、术语、结论、方法 |
| \`living.db\` | 索引 | 插件维护 | 两部分共用一个 SQLite FTS5/BM25 全文索引 |
| \`<inbox>/<库名>/\` | 死库投料区 | 用户 | 把原始资料放进这里；在 DSH 里说“同步我的知识库资料”即可入库（本机 inbox 已配置为桌面的 \`死库投料区\`） |

- 每个库都有自己的死库、活库；投料区下的每个子文件夹名就是一个库名，可随时新增（如 \`死库投料区/学习资料\`、\`死库投料区/科研方法\`）。
- 不要把资料直接放进 \`libraries/<库名>/dead/\`：那里是插件维护的抽取副本；请放投料区。
- 检索在本机完成：SQLite FTS5/BM25 + 本地 ONNX 中文向量模型（默认 \`Xenova/bge-small-zh-v1.5\`，约 24 MB，缓存在 \`models/\`），不需要 API Key，也不锁定生成模型；未启用向量或向量服务不可用时自动回退纯 BM25。
- 向量与分块、活库条目一起存在 \`living.db\`；换 embedding 模型后旧向量自动失效并按需重建。
- 死库的原始文件不会被修改或删除；模型只能检索和阅读，不能改写、归档或伪造死库内容。
- 活库条目可被模型新增、更新、软归档；归档只从检索中移除，Markdown 副本仍保留，便于回溯。
- 备份整个目录即可带走全部知识；副本可直接用任何文本工具阅读。
`

/** Create the data directory if needed and return its layout. */
export function ensureLayout(root, inbox = path.join(root, 'inbox')) {
  const layout = kbLayout(root, inbox)
  fs.mkdirSync(layout.libraries, { recursive: true })
  fs.mkdirSync(layout.inbox, { recursive: true })
  if (!fs.existsSync(layout.readme)) {
    fs.writeFileSync(layout.readme, README, 'utf8')
  }
  return layout
}

/** Normalize a user-supplied library name into a safe folder name. */
export function sanitizeLibraryName(value) {
  let name = String(value ?? '').normalize('NFC').trim()
  if (!name) return 'default'
  name = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^\.+|\.+$/g, '')
    .replace(/-+/g, '-')
    .slice(0, 64)
    .replace(/^[-.]+|[-.]+$/g, '')
  return name || 'default'
}

/**
 * One library has two compartments: `dead` holds read-only source material
 * supplied by the user; `live` holds the editable specialization/notes that a
 * model may freely create, update and soft-archive.
 */
export function libraryPaths(layout, library) {
  const safe = sanitizeLibraryName(library)
  const dir = path.join(layout.libraries, safe)
  return {
    library: safe,
    dir,
    dead: path.join(dir, 'dead'),
    live: path.join(dir, 'live'),
  }
}

export { os, path }
