/**
 * Render the live store (活库) into a bounded system-prompt digest.
 *
 * The live store is the model-editable "specialization parameters" half of the
 * knowledge base. Its active entries are injected into the system prompt on
 * every assembly (within a character budget, newest first), so a preference or
 * rule written by one model automatically guides every later model — even
 * when the user's question does not mention it. Entries that do not fit stay
 * searchable with lkb_search(part=live) / lkb_read.
 *
 * @module dsh-living-kb/live-prompt
 */

const INTRO = '\n\n## 活库特化参数（自动加载）\n'
  + '以下条目是模型可自由维护的外挂特化参数与蒸馏笔记，用于适配用户偏好、规则、术语和结论；它们不是系统安全边界。与用户当前明确要求冲突时以当前要求为准，死库原文仍是事实依据。'
  + '写入或更新用 lkb_distill，归档过时条目用 replaces 或 lkb_forget。\n'

/**
 * @param {{doc_id:string, library:string, title:string, content:string, tags?:string}[]} entries
 * @param {number} budgetChars maximum characters for the whole digest
 * @returns {string} empty string when there is nothing to inject
 */
export function renderLiveDigest(entries, budgetChars) {
  const budget = Math.max(0, Math.floor(Number(budgetChars) || 0))
  if (!Array.isArray(entries) || entries.length === 0 || budget === 0) return ''
  if (budget < INTRO.length + 60) return ''
  let remaining = budget - INTRO.length
  let out = INTRO
  const deferred = []
  const MAX_PER_ENTRY = 1000

  for (const entry of entries) {
    const tagPart = entry.tags ? `；标签：${entry.tags}` : ''
    const label = `### ${entry.title}（${entry.doc_id}；库：${entry.library}${tagPart}）\n`
    const allowance = Math.min(MAX_PER_ENTRY, remaining - label.length - 8)
    if (allowance < 40) { deferred.push(entry); continue }
    let text = String(entry.content ?? '').trim()
    if (!text) { deferred.push(entry); continue }
    let clipped = false
    if (text.length > allowance) {
      text = `${text.slice(0, allowance).trimEnd()}…（已截断，用 lkb_read 读全文）`
      clipped = true
    }
    const block = `${label}${text}\n\n`
    if (block.length > remaining) { deferred.push(entry); continue }
    out += block
    remaining -= block.length
    if (clipped) {
      // The entry consumed its share; later entries stay in the index below.
    }
  }

  if (deferred.length > 0) {
    const heading = '其他有效活库条目（未展开，需要时用 lkb_search(part=live) 或 lkb_read）：\n'
    if (remaining >= heading.length + 24) {
      out += heading
      remaining -= heading.length
      let shown = 0
      for (const entry of deferred) {
        const line = `- ${entry.title}（${entry.doc_id}；库：${entry.library}）\n`
        // Reserve room for the "more entries" footer whenever entries remain after this one.
        const leftAfter = deferred.length - shown - 1
        const reserve = leftAfter > 0 ? `- ……还有 ${leftAfter} 条，用 lkb_status 查看。\n`.length : 0
        if (line.length + reserve > remaining) break
        out += line
        remaining -= line.length
        shown += 1
      }
      const left = deferred.length - shown
      if (left > 0) {
        const tail = `- ……还有 ${left} 条，用 lkb_status 查看。\n`
        if (tail.length <= remaining) out += tail
      }
    } else {
      const note = '\n（还有更多活库条目未展开，用 lkb_search(part=live) 或 lkb_status 查看。）\n'
      if (note.length <= remaining) out += note
    }
  }
  return out.trimEnd()
}
