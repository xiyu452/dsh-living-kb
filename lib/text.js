/**
 * Text normalisation, model-independent query analysis and tokenization.
 *
 * Retrieval is lexical on purpose: no embeddings, no provider API keys, no
 * model-specific tokenizers. Chinese is indexed per character (so any-length
 * Chinese words match) and queries are turned into Han bigrams plus Latin
 * words, joined with OR and ranked by SQLite FTS5 BM25.
 *
 * @module dsh-living-kb/text
 */

import crypto from 'node:crypto'

/**
 * Han, kana and hangul ranges. Every such character becomes its own FTS token
 * by surrounding it with spaces before indexing.
 */
const CJK_CHAR = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/
const CJK_RUN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g
const WORD_RUN = /[A-Za-z0-9_][A-Za-z0-9_./-]*/g

/** Normalize line endings and invisible control characters; keep Markdown. */
export function normalizeText(input) {
  return String(input ?? '')
    .replace(/^\ufeff/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Turn text into the token stream stored in FTS5: each CJK char isolated. */
export function indexText(input) {
  let out = ''
  for (const ch of String(input ?? '')) {
    out += CJK_CHAR.test(ch) ? ` ${ch} ` : ch
  }
  return out
}

const HAN_STOP = new Set([
  '什么', '怎么', '怎样', '如何', '为什', '为何', '哪些', '哪个', '哪里', '多少', '是否', '能否',
  '可以', '请问', '帮我', '告诉', '一下', '关于', '有关', '相关', '这个', '那个', '这些', '那些',
  '我们', '你们', '他们', '它的', '以及', '或者', '但是', '因为', '所以', '如果', '那么', '就是',
  '还是', '是不', '有没', '没有', '有什', '是什', '么意', '意思', '一个', '怎样', '什的',
])

const LATIN_STOP = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'of', 'to', 'in', 'on',
  'at', 'for', 'and', 'or', 'not', 'no', 'what', 'how', 'why', 'which', 'who', 'when', 'where',
  'does', 'do', 'did', 'can', 'could', 'should', 'would', 'will', 'about', 'with', 'from', 'this',
  'that', 'these', 'those', 'it', 'its', 'as', 'by', 'i', 'you', 'we', 'they', 'my', 'me', 'our',
  'your', 'please', 'tell', 'give', 'some', 'any', 'there', 'here', 'than', 'then', 'into', 'over',
])

/**
 * Analyse a natural-language query into retrieval terms.
 * @returns {{kind: 'han'|'word', value: string}[]}
 */
export function queryTerms(query) {
  const raw = String(query ?? '').normalize('NFKC')
  const seen = new Set()
  const terms = []
  const push = (kind, value) => {
    const key = `${kind}:${value}`
    if (!value || seen.has(key)) return
    seen.add(key)
    terms.push({ kind, value })
  }

  for (const match of raw.matchAll(CJK_RUN)) {
    const run = [...match[0]]
    if (run.length === 1) {
      if (!'的了吗呢吧啊呀哦嗯'.includes(run[0])) push('han', run[0])
      continue
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const bigram = run[i] + run[i + 1]
      if (HAN_STOP.has(bigram)) continue
      push('han', bigram)
    }
    // A full short Han run as its own phrase gets extra weight when it appears verbatim.
    if (run.length >= 3 && run.length <= 8) push('phrase', run.join(''))
  }

  for (const match of raw.matchAll(WORD_RUN)) {
    const word = match[0].toLowerCase().replace(/^[./-]+|[./-]+$/g, '')
    if (!word || LATIN_STOP.has(word)) continue
    if (word.length < 2 && !/[0-9]/.test(word)) continue
    push('word', word)
  }
  return terms.slice(0, 48)
}

const quote = (value) => `"${String(value).replace(/"/g, '""')}"`

/** Build an FTS5 MATCH expression from analysed terms. */
export function ftsExpression(terms) {
  const parts = []
  for (const term of terms) {
    if (term.kind === 'han') {
      parts.push(quote([...term.value].join(' ')))
    } else if (term.kind === 'phrase') {
      parts.push(quote([...term.value].join(' ')))
    } else {
      parts.push(quote(term.value))
    }
  }
  return parts.join(' OR ')
}

/** Stable short id helper. */
export function shortHash(...parts) {
  return crypto.createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16)
}

export function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

/** First matching term snippet for display; full text remains available separately. */
export function snippetOf(text, terms, width = 260) {
  const source = String(text ?? '')
  if (source.length <= width) return source
  const lower = source.toLowerCase()
  let at = -1
  for (const term of terms) {
    if (term.kind === 'phrase') continue
    const needle = term.value.toLowerCase()
    if (!needle) continue
    const found = lower.indexOf(needle)
    if (found !== -1 && (at === -1 || found < at)) at = found
  }
  if (at === -1) return `${source.slice(0, width)}…`
  const half = Math.floor(width / 2)
  const start = Math.max(0, at - half)
  const end = Math.min(source.length, start + width)
  return `${start > 0 ? '…' : ''}${source.slice(start, end)}${end < source.length ? '…' : ''}`
}

/** Decode XML/HTML character references without a DOM parser. */
const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', middot: '·',
  mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®', trade: '™', ldquo: '“', rdquo: '”',
  lsquo: '‘', rsquo: '’', bull: '•', times: '×', divide: '÷', deg: '°', euro: '€', yen: '¥',
}

export function decodeEntities(input) {
  return String(input ?? '').replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (whole, body) => {
    if (body[0] === '#') {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return whole
      try { return String.fromCodePoint(code) } catch { return whole }
    }
    const mapped = NAMED[body.toLowerCase()]
    return mapped === undefined ? whole : mapped
  })
}
