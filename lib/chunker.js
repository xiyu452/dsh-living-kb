/**
 * Deterministic, heading-aware chunking. No model involved, so the same input
 * always produces the same chunks and citations stay reproducible.
 *
 * @module dsh-living-kb/chunker
 */

const ATX_HEADING = /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/
const CN_HEADING = /^\s*(第[一二三四五六七八九十百千零〇0-9]+[章节篇部分卷])(?:[\s:：、.．-]+(.*))?$/

/**
 * Split normalized text into chunks of at most `maxChars` characters,
 * preferring paragraph/sentence boundaries and carrying `overlap` characters
 * of context into the next chunk.
 *
 * @param {string} text normalized document text
 * @param {{maxChars?: number, overlap?: number}} options
 * @returns {{heading: string, text: string}[]}
 */
export function chunkText(text, options = {}) {
  const maxChars = Math.max(120, Math.round(options.maxChars ?? 1200))
  const overlap = Math.min(Math.max(0, Math.round(options.overlap ?? 160)), Math.floor(maxChars / 2))
  const source = String(text ?? '').replace(/\r\n?/g, '\n')
  if (!source.trim()) return []

  const sections = []
  let trail = []
  let current = { heading: '', lines: [] }
  const flush = () => {
    const body = current.lines.join('\n').trim()
    if (body) sections.push({ heading: current.heading, text: body })
  }

  for (const line of source.split('\n')) {
    const atx = ATX_HEADING.exec(line)
    const cn = atx ? null : CN_HEADING.exec(line)
    if (atx || cn) {
      flush()
      if (atx) {
        const level = atx[1].length
        trail = trail.slice(0, level - 1)
        trail[level - 1] = atx[2].trim()
      } else {
        // Chinese numeric headings are treated as top-level section titles.
        trail = [line.trim()]
      }
      current = { heading: trail.filter(Boolean).join(' > '), lines: [] }
      continue
    }
    current.lines.push(line)
  }
  flush()

  // A document containing only headings still deserves one searchable chunk.
  if (sections.length === 0) {
    const plain = source.trim()
    if (plain) sections.push({ heading: '', text: plain })
  }

  const chunks = []
  const seen = new Set()
  for (const section of sections) {
    for (const body of splitWithOverlap(section.text, maxChars, overlap)) {
      const textPart = body.trim()
      if (!textPart) continue
      const key = `${section.heading}\u0000${textPart}`
      if (seen.has(key)) continue
      seen.add(key)
      chunks.push({ heading: section.heading, text: textPart })
    }
  }
  return chunks
}

const BREAKS = [
  '\n\n', '\n', '。', '！', '？', '；', '! ', '? ', '; ', '. ', '。 ', '…', '，', ', ',
]

/** Sliding windows over one section, preferring natural breakpoints. */
function splitWithOverlap(text, maxChars, overlap) {
  const out = []
  const length = text.length
  let start = 0
  while (start < length) {
    while (start < length && /\s/.test(text[start])) start += 1
    if (start >= length) break
    let end = Math.min(start + maxChars, length)
    if (end < length) {
      const threshold = start + Math.floor(maxChars * 0.55)
      let best = -1
      for (const sep of BREAKS) {
        const idx = text.lastIndexOf(sep, end - 1)
        if (idx >= threshold) {
          const candidate = Math.min(idx + sep.length, end)
          if (candidate > best) best = candidate
        }
      }
      if (best > start) end = best
    }
    // Do not end on a high surrogate.
    if (end < length && /[\ud800-\udbff]/.test(text[end - 1])) end -= 1
    if (end <= start) end = Math.min(start + maxChars, length)
    out.push(text.slice(start, end))
    if (end >= length) break
    const next = Math.max(end - overlap, start + 1)
    start = next
  }
  return out
}
