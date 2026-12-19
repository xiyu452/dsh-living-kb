/**
 * Per-conversation knowledge-base switch.
 *
 * The composer toggle is a user-facing control: it enables or disables the
 * living knowledge base for one DSH Session. The state is persisted in the
 * vault so a reload keeps each conversation's choice. Default is enabled.
 * The same state is consulted by the system-prompt section (off => no guide
 * and no 活库 injection) and by every lkb_* tool (off => explicit refusal).
 *
 * @module dsh-living-kb/session-control
 */

import fs from 'node:fs'
import path from 'node:path'

export class SessionControl {
  constructor(root) {
    this.file = path.join(root, 'ui-state.json')
    this.disabled = new Set()
    this.load()
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      if (data && Array.isArray(data.disabledSessions)) {
        for (const id of data.disabledSessions) {
          if (typeof id === 'string' && id.trim()) this.disabled.add(id)
        }
      }
    } catch { /* first run or unreadable file: all sessions enabled */ }
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const temp = `${this.file}.tmp`
      fs.writeFileSync(temp, JSON.stringify({ version: 1, disabledSessions: [...this.disabled].sort() }, null, 2), 'utf8')
      fs.renameSync(temp, this.file)
    } catch { /* persistence is best-effort; in-memory state still applies */ }
  }

  /** Accept a Session id, an Agent, or an execution context carrying an Agent. */
  sessionIdOf(value) {
    if (!value) return undefined
    if (typeof value === 'string') return value.trim() || undefined
    if (typeof value === 'object') {
      if (typeof value.id === 'string' && value.session === undefined && value.agent === undefined) return value.id
      return this.sessionIdOf(value.agent ?? value.session ?? value)
    }
    return undefined
  }

  isEnabled(agentOrSessionId) {
    const sessionId = this.sessionIdOf(agentOrSessionId)
    if (!sessionId) return true
    return !this.disabled.has(sessionId)
  }

  setEnabled(sessionId, enabled) {
    const id = this.sessionIdOf(sessionId)
    if (!id) throw new Error('sessionId 不能为空')
    if (enabled) this.disabled.delete(id)
    else this.disabled.add(id)
    this.save()
    return { sessionId: id, enabled: Boolean(enabled) }
  }

  snapshot() {
    return { disabled_count: this.disabled.size, file: this.file }
  }
}
