/**
 * Local document-to-text extraction. Everything happens on this machine;
 * nothing is uploaded. Supported families:
 *   - plain text / Markdown / code / data files (UTF-8, UTF-16, GB18030 fallback)
 *   - HTML
 *   - PDF (pdfjs-dist, text layer only; scanned PDFs need OCR outside)
 *   - DOCX / XLSX / PPTX (OOXML via fflate)
 *   - EPUB (zipped XHTML)
 * Legacy binary .doc/.ppt/.xls are reported as unsupported.
 *
 * @module dsh-living-kb/parsers
 */

import path from 'node:path'
import { unzipSync } from 'fflate'

import { decodeEntities, normalizeText } from './text.js'

const PLAIN_EXTS = new Set([
  '.md', '.markdown', '.mdx', '.txt', '.text', '.rst', '.adoc', '.org',
  '.csv', '.tsv', '.json', '.jsonl', '.ndjson', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf',
  '.xml', '.log', '.sql', '.graphql', '.gql',
  '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.vue', '.svelte', '.css', '.scss', '.less', '.html.ejs',
  '.py', '.java', '.go', '.rs', '.c', '.h', '.cc', '.cpp', '.hpp', '.cs', '.rb', '.php', '.swift', '.kt', '.kts',
  '.lua', '.r', '.dart', '.scala', '.gradle', '.tex', '.bib', '.vtt', '.srt', '.ass', '.eml',
])
const HTML_EXTS = new Set(['.html', '.htm', '.xhtml'])
const OTHER_EXTS = new Set(['.pdf', '.docx', '.xlsx', '.pptx', '.epub'])
const LEGACY_EXTS = new Set(['.doc', '.ppt', '.xls'])

export const SUPPORTED_EXTENSIONS = Object.freeze([
  ...PLAIN_EXTS, ...HTML_EXTS, ...OTHER_EXTS,
].map((ext) => ext.replace(/^\./, '')).sort())

export const UNSUPPORTED_LEGACY = Object.freeze([...LEGACY_EXTS])

export function extOf(name) {
  return path.extname(String(name ?? '')).toLowerCase()
}

export function isSupportedName(name) {
  const ext = extOf(name)
  return PLAIN_EXTS.has(ext) || HTML_EXTS.has(ext) || OTHER_EXTS.has(ext)
}

const CJK_MOJIBAKE_THRESHOLD = 0

/** Decode text bytes: BOM aware, UTF-8 first, GB18030 fallback for legacy Chinese files. */
export function decodeText(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2))
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(bytes.subarray(2))
  }
  const utf8 = new TextDecoder('utf-8').decode(bytes)
  if (CJK_MOJIBAKE_THRESHOLD >= 0 && utf8.includes('\ufffd')) {
    try {
      return new TextDecoder('gb18030', { fatal: true }).decode(bytes)
    } catch {
      return utf8
    }
  }
  return utf8
}

/** Convert HTML into readable Markdown-ish text, keeping heading structure. */
export function htmlToText(html) {
  let text = String(html ?? '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/gi, (_all, level, inner) => {
      const plain = decodeEntities(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
      return plain ? `\n\n${'#'.repeat(Number(level))} ${plain}\n\n` : '\n\n'
    })
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|li|tr|h[1-6]|blockquote|pre|table|ul|ol|dl|dt|dd)\s*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<\/(td|th)\s*>/gi, '\t')
    .replace(/<(hr|img|input|meta|link|source|area|base|col|embed|param|track|wbr)\b[^>]*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
  text = decodeEntities(text)
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return text
}

function unzip(data, accept) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  try {
    return unzipSync(bytes, { filter: (file) => accept(file.name) })
  } catch (error) {
    throw new Error(`压缩容器解析失败（文件损坏或格式不符）：${message(error)}`)
  }
}

const message = (error) => (error instanceof Error ? error.message : String(error))
const utf8 = (bytes) => new TextDecoder('utf-8').decode(bytes)
const allMatches = (text, pattern) => [...String(text).matchAll(pattern)]

/* ------------------------------------------------------------------ DOCX */

export function docxXmlToText(xml) {
  const paragraphs = allMatches(xml, /<w:p(?:\s[^>]*)?>([\s\S]*?)<\/w:p>/g)
  const lines = []
  for (const match of paragraphs) {
    const inner = match[1]
    const style = /<w:pStyle\b[^>]*\bw:val="([^"]+)"/.exec(inner)?.[1] ?? ''
    const heading = /^(?:Heading|heading|标题)\s*([1-6])$/u.exec(style)
    let prefix = ''
    if (heading) prefix = `${'#'.repeat(Number(heading[1]))} `
    else if (/^(?:Title|Subtitle|标题|副标题)$/u.test(style)) prefix = '# '
    if (/<w:numPr\b/.test(inner)) prefix += '- '
    let text = ''
    const tokens = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>|<w:cr\b[^>]*\/>/g
    for (const token of allMatches(inner, tokens)) {
      if (token[1] !== undefined) text += decodeEntities(token[1])
      else if (token[0].startsWith('<w:tab')) text += '\t'
      else text += '\n'
    }
    text = text.replace(/[ \t]+\n/g, '\n').trim()
    if (text) lines.push(prefix + text)
  }
  if (lines.length === 0) {
    // Fallback for unusual producers: collect every w:t directly.
    for (const match of allMatches(xml, /<w:t\b[^>]*>([\s\S]*?)<\/w:t>/g)) {
      const text = decodeEntities(match[1]).trim()
      if (text) lines.push(text)
    }
  }
  return lines.join('\n')
}

export function docxToText(data) {
  const entries = unzip(data, (name) => name === 'word/document.xml')
  const xml = entries['word/document.xml']
  if (!xml) throw new Error('DOCX 中缺少 word/document.xml')
  return docxXmlToText(utf8(xml))
}

/* ------------------------------------------------------------------ XLSX */

function parseAttributes(raw) {
  const out = {}
  for (const match of allMatches(raw, /([\w:.-]+)\s*=\s*"([^"]*)"/g)) out[match[1]] = decodeEntities(match[2])
  return out
}

export function xlsxToText(data) {
  const wanted = (name) => name === 'xl/sharedStrings.xml'
    || name === 'xl/workbook.xml'
    || name === 'xl/_rels/workbook.xml.rels'
    || /^xl\/worksheets\/sheet\d+\.xml$/i.test(name)
  const entries = unzip(data, wanted)

  const shared = []
  const sst = entries['xl/sharedStrings.xml']
  if (sst) {
    for (const si of allMatches(utf8(sst), /<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      let value = ''
      for (const t of allMatches(si[1], /<t\b[^>]*>([\s\S]*?)<\/t>/g)) value += decodeEntities(t[1])
      shared.push(value)
    }
  }

  // Map relationship ids / sheet names to worksheet parts when workbook metadata exists.
  const rels = {}
  const relXml = entries['xl/_rels/workbook.xml.rels']
  if (relXml) {
    for (const rel of allMatches(utf8(relXml), /<Relationship\b([^>]*)\/?>/g)) {
      const attrs = parseAttributes(rel[1])
      if (attrs.Id && attrs.Target) rels[attrs.Id] = attrs.Target.replace(/^\//, '').replace(/^xl\//, '')
    }
  }
  const sheets = []
  const wb = entries['xl/workbook.xml']
  if (wb) {
    for (const sheet of allMatches(utf8(wb), /<sheet\b([^>]*)\/?>/g)) {
      const attrs = parseAttributes(sheet[1])
      const rid = attrs['r:id'] ?? attrs.id ?? ''
      let target = rels[rid] ?? ''
      if (target && !target.startsWith('xl/')) target = `xl/${target}`
      if (!target) {
        const n = sheets.length + 1
        target = `xl/worksheets/sheet${n}.xml`
      }
      sheets.push({ name: attrs.name || `Sheet${sheets.length + 1}`, path: target.replace(/^\/+/, '') })
    }
  }
  if (sheets.length === 0) {
    for (const name of Object.keys(entries).filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n)).sort()) {
      sheets.push({ name: name.split('/').pop().replace(/\.xml$/i, ''), path: name })
    }
  }

  const parts = []
  for (const sheet of sheets) {
    const bytes = entries[sheet.path] ?? entries[sheet.path.replace(/^xl\//, '')]
    if (!bytes) continue
    const xml = utf8(bytes)
    const rows = []
    for (const row of allMatches(xml, /<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells = []
      for (const cell of allMatches(row[1], /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = parseAttributes(cell[1])
        const inner = cell[2] ?? ''
        const type = attrs.t ?? ''
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1]
        let value = ''
        if (type === 's') {
          const idx = Number.parseInt(v ?? '', 10)
          value = Number.isInteger(idx) ? shared[idx] ?? '' : ''
        } else if (type === 'inlineStr') {
          for (const t of allMatches(inner, /<t\b[^>]*>([\s\S]*?)<\/t>/g)) value += decodeEntities(t[1])
        } else if (type === 'b') {
          value = v === '1' ? 'TRUE' : 'FALSE'
        } else if (v !== undefined) {
          value = decodeEntities(v)
        }
        cells.push(value.replace(/\s+/g, ' ').trim())
      }
      while (cells.length > 0 && cells[cells.length - 1] === '') cells.pop()
      if (cells.some(Boolean)) rows.push(cells.join('\t'))
    }
    if (rows.length > 0) parts.push(`## ${sheet.name}\n\n${rows.join('\n')}`)
  }
  return parts.join('\n\n')
}

/* ------------------------------------------------------------------ PPTX */

export function pptxToText(data) {
  const entries = unzip(data, (name) => /^ppt\/slides\/slide\d+\.xml$/i.test(name))
  const slides = Object.keys(entries)
    .map((name) => ({ name, number: Number.parseInt(/slide(\d+)\.xml$/i.exec(name)?.[1] ?? '0', 10) }))
    .sort((a, b) => a.number - b.number)
  const parts = []
  for (const slide of slides) {
    const xml = utf8(entries[slide.name])
    const paragraphs = []
    for (const p of allMatches(xml, /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
      let line = ''
      for (const token of allMatches(p[1], /<a:t\b[^>]*>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/>|<a:tab\b[^>]*\/>/g)) {
        if (token[1] !== undefined) line += decodeEntities(token[1])
        else if (token[0].startsWith('<a:tab')) line += '\t'
        else line += '\n'
      }
      line = line.trim()
      if (line) paragraphs.push(line)
    }
    if (paragraphs.length > 0) parts.push(`## Slide ${slide.number}\n\n${paragraphs.join('\n')}`)
  }
  return parts.join('\n\n')
}

/* ------------------------------------------------------------------ EPUB */

export function epubToText(data) {
  const entries = unzip(data, (name) => /\.(xhtml|html|htm)$/i.test(name) && !/^META-INF\//i.test(name))
  const names = Object.keys(entries).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
  const parts = []
  for (const name of names) {
    const text = htmlToText(utf8(entries[name]))
    if (text) parts.push(text)
  }
  return parts.join('\n\n')
}

/* ------------------------------------------------------------------- PDF */

async function pdfToText(data) {
  let pdfjs
  try {
    pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  } catch (error) {
    throw new Error(`PDF 解析依赖 pdfjs-dist 不可用：${message(error)}`)
  }
  const task = pdfjs.getDocument({
    data: new Uint8Array(data),
    useSystemFonts: true,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  })
  let doc
  try {
    doc = await task.promise
  } catch (error) {
    throw new Error(`PDF 解析失败（文件损坏或加密）：${message(error)}`)
  }
  const pages = []
  try {
    for (let n = 1; n <= doc.numPages; n += 1) {
      const page = await doc.getPage(n)
      const content = await page.getTextContent()
      const lines = []
      let line = ''
      let lastY = null
      for (const item of content.items) {
        if (typeof item.str !== 'string') continue
        const y = Array.isArray(item.transform) ? item.transform[5] : null
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 2 && line.trim()) {
          lines.push(line.trim())
          line = ''
        }
        line += item.str
        if (item.hasEOL) {
          if (line.trim()) lines.push(line.trim())
          line = ''
          lastY = null
        } else if (y !== null) {
          lastY = y
        }
      }
      if (line.trim()) lines.push(line.trim())
      pages.push(lines.join('\n'))
      page.cleanup()
    }
  } finally {
    try { await doc.destroy() } catch { /* ignore */ }
  }
  return pages.join('\n\n')
}

/* --------------------------------------------------------------- dispatch */

/**
 * Extract normalized text from a file buffer.
 * @param {Buffer|Uint8Array} buffer
 * @param {string} ext lower-case extension including dot
 * @returns {Promise<string>}
 */
export async function extractText(buffer, ext) {
  const extension = String(ext ?? '').toLowerCase()
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
  if (PLAIN_EXTS.has(extension)) return normalizeText(decodeText(bytes))
  if (HTML_EXTS.has(extension)) return normalizeText(htmlToText(decodeText(bytes)))
  if (extension === '.docx') return normalizeText(docxToText(bytes))
  if (extension === '.xlsx') return normalizeText(xlsxToText(bytes))
  if (extension === '.pptx') return normalizeText(pptxToText(bytes))
  if (extension === '.epub') return normalizeText(epubToText(bytes))
  if (extension === '.pdf') return normalizeText(await pdfToText(bytes))
  if (LEGACY_EXTS.has(extension)) {
    throw new Error(`暂不支持旧版二进制格式 ${extension}；请另存为 ${extension}x 或 PDF 后再导入`)
  }
  throw new Error(`不支持的格式 ${extension || '（无扩展名）'}`)
}
