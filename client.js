/* Client half of dsh-living-kb: sidebar inbox panel + composer on/off switch. */
window.__ModuleLoader__.load({
  id: 'dsh-living-kb',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React

    function apiUrl(path) {
      const relative = String(path).replace(/^\/+/, '')
      const url = new URL(relative, document.baseURI)
      return url.pathname + url.search
    }

    async function requestJson(path, options) {
      const headers = Object.assign({ 'x-dsh-living-kb-ui': '1' }, (options && options.headers) || {})
      const response = await fetch(apiUrl(path), Object.assign({ cache: 'no-store' }, options || {}, { headers }))
      const raw = await response.text()
      let data
      try { data = raw ? JSON.parse(raw) : {} } catch { data = { error: raw.slice(0, 300) } }
      if (!response.ok || data.ok === false) throw new Error((data && data.error) || `HTTP ${response.status}`)
      return data
    }

    function BookIcon(props) {
      const size = props.size || 20
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', 'aria-hidden': true, style: { display: 'block' } },
        h('path', { d: 'M3.5 5.6c2.9-1 5.8-.7 8.5 1.2v12.1c-2.7-1.9-5.6-2.2-8.5-1.2V5.6Z', fill: 'currentColor', fillOpacity: 0.14, stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round' }),
        h('path', { d: 'M20.5 5.6c-2.9-1-5.8-.7-8.5 1.2v12.1c2.7-1.9 5.6-2.2 8.5-1.2V5.6Z', fill: 'currentColor', fillOpacity: 0.24, stroke: 'currentColor', strokeWidth: 1.5, strokeLinejoin: 'round' }),
        h('path', { d: 'M16.9 2.5l.8 1.6 1.6.8-1.6.8-.8 1.6-.8-1.6-1.6-.8 1.6-.8.8-1.6Z', fill: 'currentColor' }),
      )
    }

    const TOGGLE_CSS = `
.dsh-lkb-switch{display:inline-flex;align-items:center;gap:7px;height:28px;padding:0 8px 0 6px;border:1px solid transparent;border-radius:9px;background:transparent;color:var(--dsw-alias-label-secondary,#666);font:inherit;font-size:13px;line-height:1;cursor:pointer;white-space:nowrap;box-sizing:border-box;transition:background .15s,color .15s;outline:none}
.dsh-lkb-switch:hover{color:var(--dsw-alias-label-primary,#111);background:var(--dsw-alias-bg-layer-2,#f1f3f5)}
.dsh-lkb-switch.is-on{color:var(--dsw-alias-label-primary,#111)}
.dsh-lkb-switch:disabled{opacity:.6;cursor:default}
.dsh-lkb-switch:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#2563eb);outline-offset:2px}
.dsh-lkb-switch-label{user-select:none}
.dsh-lkb-track{position:relative;display:inline-block;width:30px;height:18px;border-radius:999px;background:var(--dsw-alias-state-idle-primary,#b8bec8);opacity:.55;transition:background .18s ease,opacity .18s ease;flex:none}
.dsh-lkb-switch.is-on .dsh-lkb-track{background:var(--dsw-alias-brand-primary,#2563eb);opacity:1}
.dsh-lkb-knob{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;box-shadow:0 1px 2px rgba(0,0,0,.28);transition:transform .18s ease}
.dsh-lkb-switch.is-on .dsh-lkb-knob{transform:translateX(12px)}
`

    function KnowledgeToggle(props) {
      const sessionId = props && (props.sessionId || (props.session && props.session.id))
      const [enabled, setEnabled] = useState(true)
      const [ready, setReady] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')

      useEffect(() => {
        if (!sessionId) { setReady(true); return undefined }
        let cancelled = false
        setReady(false)
        requestJson(`/living-kb/api/session?sessionId=${encodeURIComponent(sessionId)}`).then((data) => {
          if (cancelled) return
          setEnabled(data.enabled !== false)
          setError('')
          setReady(true)
        }).catch((err) => {
          if (cancelled) return
          setError(String((err && err.message) || err))
          setReady(true)
        })
        return () => { cancelled = true }
      }, [sessionId])

      const toggle = useCallback(async () => {
        if (busy || !sessionId) return
        const next = !enabled
        setBusy(true)
        try {
          const data = await requestJson('/living-kb/api/toggle', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, enabled: next }),
          })
          setEnabled(data.enabled === true)
          setError('')
        } catch (err) {
          setError(String((err && err.message) || err))
        } finally {
          setBusy(false)
        }
      }, [busy, enabled, sessionId])

      if (!sessionId) return null
      const title = error
        ? `活知识库开关出错：${error}`
        : enabled
          ? '活知识库已开启：回答会自动检索原文，理解后用自己的话重新输出并标出处。点击关闭（本会话不使用知识库）'
          : '活知识库已关闭：本会话不会加载知识库规则或自动检索。点击开启'
      return h(React.Fragment, null,
        h('style', null, TOGGLE_CSS),
        h('button', {
          type: 'button', role: 'switch', 'aria-checked': enabled ? 'true' : 'false',
          'aria-label': '活知识库开关', 'data-dsh-living-kb-toggle': enabled ? 'on' : 'off',
          title, disabled: busy || !ready, onClick: toggle,
          className: `dsh-lkb-switch${enabled ? ' is-on' : ''}`,
        },
          h(BookIcon, { size: 15 }),
          h('span', { className: 'dsh-lkb-switch-label' }, '知识库'),
          h('span', { className: 'dsh-lkb-track', 'aria-hidden': true },
            h('span', { className: 'dsh-lkb-knob' }),
          ),
        ),
      )
    }

    const PANEL_CSS = `
.dsh-lkb-root{height:100%;overflow:auto;box-sizing:border-box;padding:28px 32px 48px;background:var(--dsw-alias-bg-base,#fafafa);color:var(--dsw-alias-label-primary,#1f2328);font-size:14px;line-height:1.6}
.dsh-lkb-inner{max-width:900px;margin:0 auto}
.dsh-lkb-head{display:flex;align-items:center;gap:14px;margin-bottom:6px}
.dsh-lkb-logo{width:44px;height:44px;border-radius:12px;display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-brand-primary,#2563eb);background:var(--dsw-alias-bg-layer-2,#eef2ff);flex:none}
.dsh-lkb-title{font-size:24px;font-weight:650;letter-spacing:.2px;line-height:1.3}
.dsh-lkb-sub{color:var(--dsw-alias-label-secondary,#666);font-size:13px;margin-top:2px}
.dsh-lkb-top-actions{display:flex;gap:8px;margin-left:auto;align-items:center}
.dsh-lkb-card{margin-top:16px;padding:18px 20px;border:1px solid var(--dsw-alias-border-l1,#e3e3e3);border-radius:14px;background:var(--dsw-alias-bg-layer-1,#fff)}
.dsh-lkb-card h2{font-size:15px;font-weight:650;margin:0 0 10px;display:flex;align-items:center;gap:8px}
.dsh-lkb-card h2 .dsh-lkb-muted{font-weight:400}
.dsh-lkb-inbox-path{display:block;box-sizing:border-box;width:100%;padding:10px 12px;border-radius:9px;background:var(--dsw-alias-bg-layer-2,#f4f5f7);border:1px solid var(--dsw-alias-border-l1,#e3e3e3);font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12.5px;word-break:break-all;margin:4px 0 12px}
.dsh-lkb-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:34px;padding:0 14px;border-radius:9px;border:1px solid var(--dsw-alias-border-l2,#cfcfcf);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1f2328);font:inherit;font-size:13px;font-weight:550;cursor:pointer;white-space:nowrap}
.dsh-lkb-btn:hover{border-color:var(--dsw-alias-brand-primary,#2563eb);color:var(--dsw-alias-brand-primary,#2563eb)}
.dsh-lkb-btn:disabled{opacity:.55;cursor:default}
.dsh-lkb-btn.primary{background:var(--dsw-alias-brand-primary,#2563eb);border-color:var(--dsw-alias-brand-primary,#2563eb);color:#fff}
.dsh-lkb-btn.primary:hover{opacity:.9;color:#fff}
.dsh-lkb-actions{display:flex;flex-wrap:wrap;gap:8px}
.dsh-lkb-chips{display:flex;flex-wrap:wrap;gap:6px;margin:8px 0 0}
.dsh-lkb-chip{padding:2px 10px;border-radius:999px;background:var(--dsw-alias-bg-layer-2,#f1f3f5);border:1px solid var(--dsw-alias-border-l1,#e3e3e3);font-size:12px;color:var(--dsw-alias-label-secondary,#555)}
.dsh-lkb-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:10px;margin-top:10px}
.dsh-lkb-lib{padding:12px 14px;border-radius:11px;border:1px solid var(--dsw-alias-border-l1,#e5e5e5);background:var(--dsw-alias-bg-base,#fafafa)}
.dsh-lkb-lib-name{font-weight:600;font-size:14px;margin-bottom:6px;word-break:break-all}
.dsh-lkb-lib-stats{display:flex;flex-wrap:wrap;gap:4px 12px;color:var(--dsw-alias-label-secondary,#666);font-size:12.5px}
.dsh-lkb-lib-stats b{color:var(--dsw-alias-label-primary,#222);font-weight:600}
.dsh-lkb-list{margin:0;padding:0;list-style:none}
.dsh-lkb-list li{padding:8px 0;border-top:1px solid var(--dsw-alias-border-l1,#ececec);display:flex;gap:10px;align-items:baseline}
.dsh-lkb-list li:first-child{border-top:none;padding-top:0}
.dsh-lkb-lib-tag{flex:none;font-size:11.5px;padding:1px 7px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,#f1f3f5);color:var(--dsw-alias-label-secondary,#666)}
.dsh-lkb-note{color:var(--dsw-alias-label-secondary,#666);font-size:13px;margin:8px 0 0}
.dsh-lkb-msg{margin-top:12px;padding:9px 12px;border-radius:9px;font-size:13px;background:var(--dsw-alias-bg-layer-2,#f3f6fb);color:var(--dsw-alias-label-primary,#222);border:1px solid var(--dsw-alias-border-l1,#dfe6f1);white-space:pre-wrap;word-break:break-word}
.dsh-lkb-msg.error{color:var(--dsw-alias-state-error-primary,#b42318);border-color:var(--dsw-alias-state-error-primary,#b42318);background:var(--dsw-alias-bg-layer-1,#fff)}
.dsh-lkb-foot{margin-top:18px;color:var(--dsw-alias-label-secondary,#777);font-size:12.5px}
.dsh-lkb-foot code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;background:var(--dsw-alias-bg-layer-2,#f1f3f5);padding:1px 5px;border-radius:5px}
`

    function KnowledgePanel(props) {
      const sessionId = (props && (props.sessionId || (props.session && props.session.id))) || ''
      const [data, setData] = useState(null)
      const [error, setError] = useState('')
      const [notice, setNotice] = useState('')
      const [busy, setBusy] = useState('')

      const load = useCallback(async () => {
        try {
          const query = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''
          const result = await requestJson(`/living-kb/api/state${query}`)
          setData(result)
          setError('')
        } catch (err) {
          setError(String((err && err.message) || err))
        }
      }, [sessionId])

      useEffect(() => {
        let cancelled = false
        setBusy('load')
        requestJson(`/living-kb/api/state${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`).then((result) => {
          if (cancelled) return
          setData(result)
          setError('')
        }).catch((err) => {
          if (!cancelled) setError(String((err && err.message) || err))
        }).finally(() => { if (!cancelled) setBusy('') })
        return () => { cancelled = true }
      }, [sessionId])

      const post = useCallback(async (kind, path, body) => {
        if (busy) return
        setBusy(kind)
        setNotice('')
        try {
          const result = await requestJson(path, {
            method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}),
          })
          if (kind === 'sync') {
            const t = result.totals || {}
            setNotice(`同步完成：库 ${result.libraries_synced || 0} 个，新增 ${t.inserted || 0} 篇，更新 ${t.updated || 0} 篇，未变化 ${t.unchanged || 0} 篇，跳过 ${t.skipped || 0} 个，失败 ${t.failed || 0} 个。`)
            await load()
          } else if (kind === 'open-inbox') {
            setNotice(`已打开投料区：${result.path || ''}`)
          } else if (kind === 'open-vault') {
            setNotice(`已打开知识库目录：${result.path || ''}`)
          } else if (kind === 'refresh') {
            await load()
          }
          setError('')
        } catch (err) {
          setError(String((err && err.message) || err))
        } finally {
          setBusy('')
        }
      }, [busy, load])

      const stats = (data && data.stats) || {}
      const libStats = stats.libraries || {}
      const inboxLibraries = (data && data.inbox_libraries) || []
      const names = Array.from(new Set([...inboxLibraries, ...Object.keys(libStats)]))
      const liveEntries = (data && data.live_entries) || []
      const emb = data && data.embedding
      const retrievalLine = emb && emb.enabled
        ? `检索：BM25 词面 + 本地语义向量（${emb.model}）· RRF 融合 · 向量覆盖 ${emb.coverage ? `${emb.coverage.embedded_chunks}/${emb.coverage.total_chunks} 块` : '统计中'}${emb.last_error ? ` · 向量异常：${emb.last_error}` : ''}`
        : '检索：BM25 词面索引（语义向量增强未启用）'

      return h('div', { className: 'dsh-lkb-root' },
        h('style', null, PANEL_CSS),
        h('div', { className: 'dsh-lkb-inner' },
          h('div', { className: 'dsh-lkb-head' },
            h('div', { className: 'dsh-lkb-logo' }, h(BookIcon, { size: 26 })),
            h('div', null,
              h('div', { className: 'dsh-lkb-title' }, '活知识库'),
              h('div', { className: 'dsh-lkb-sub' }, '死库：你的资料，只读可检索 · 活库：模型可修改的特化参数，自动加载'),
              h('div', { className: 'dsh-lkb-sub' }, retrievalLine),
            ),
            h('div', { className: 'dsh-lkb-top-actions' },
              h('button', { type: 'button', className: 'dsh-lkb-btn', disabled: Boolean(busy), onClick: () => post('refresh', '/living-kb/api/state' + (sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '')), title: '重新读取知识库状态' }, '刷新'),
            ),
          ),
          error ? h('div', { className: 'dsh-lkb-msg error' }, `读取/操作失败：${error}`) : null,
          notice ? h('div', { className: 'dsh-lkb-msg' }, notice) : null,

          h('div', { className: 'dsh-lkb-card' },
            h('h2', null, '死库投料口 ', h('span', { className: 'dsh-lkb-muted' }, '（可直接放进原始资料）')),
            data
              ? h('code', { className: 'dsh-lkb-inbox-path' }, data.inbox)
              : h('div', { className: 'dsh-lkb-note' }, '正在读取投料区…'),
            h('div', { className: 'dsh-lkb-actions' },
              h('button', { type: 'button', className: 'dsh-lkb-btn primary', disabled: busy === 'inbox' || busy === 'load', onClick: () => post('open-inbox', '/living-kb/api/open', { target: 'inbox' }) }, '打开投料区文件夹'),
              h('button', { type: 'button', className: 'dsh-lkb-btn primary', disabled: Boolean(busy), onClick: () => post('sync', '/living-kb/api/sync', {}) }, busy === 'sync' ? '正在同步…' : '立即同步资料到死库'),
              h('button', { type: 'button', className: 'dsh-lkb-btn', disabled: busy === 'vault', onClick: () => post('open-vault', '/living-kb/api/open', { target: 'vault' }) }, '打开知识库目录'),
            ),
            inboxLibraries.length
              ? h('div', { className: 'dsh-lkb-chips' }, inboxLibraries.map((name) => h('span', { key: name, className: 'dsh-lkb-chip' }, `投料库文件夹：${name}`)))
              : h('p', { className: 'dsh-lkb-note' }, '投料区还没有库文件夹。新建 死库投料区\\<库名>\\ 放入资料后再同步。'),
            h('p', { className: 'dsh-lkb-note' }, '每个子文件夹名就是一个独立知识库。支持 Markdown、TXT、HTML、PDF 文字层、DOCX、XLSX、PPTX、EPUB 等；原始文件保留在投料区，扫描版 PDF 与纯图片请先 OCR/整理成 Markdown 再放入。'),
          ),

          h('div', { className: 'dsh-lkb-card' },
            h('h2', null, '知识库总览 ', h('span', { className: 'dsh-lkb-muted' }, data ? `（共 ${names.length} 个库）` : '')),
            !data ? h('p', { className: 'dsh-lkb-note' }, busy === 'load' ? '正在读取…' : '暂无数据') : null,
            data && names.length === 0 ? h('p', { className: 'dsh-lkb-note' }, '还没有库。把资料放进投料区并同步即可创建。') : null,
            data && names.length > 0 ? h('div', { className: 'dsh-lkb-grid' }, names.map((name) => {
              const s = libStats[name] || { dead_documents: 0, live_entries: 0, archived_live_entries: 0, chars: 0 }
              const pending = inboxLibraries.includes(name) && !libStats[name]
              return h('div', { key: name, className: 'dsh-lkb-lib' },
                h('div', { className: 'dsh-lkb-lib-name' }, name),
                h('div', { className: 'dsh-lkb-lib-stats' },
                  h('span', null, '死库 ', h('b', null, String(s.dead_documents || 0)), ' 篇'),
                  h('span', null, '活库 ', h('b', null, String(s.live_entries || 0)), ' 条'),
                  s.archived_live_entries ? h('span', null, '归档 ', h('b', null, String(s.archived_live_entries))) : null,
                  h('span', null, h('b', null, String(s.chars || 0)), ' 字符'),
                ),
                pending ? h('div', { className: 'dsh-lkb-note' }, '投料区已有文件夹，等待同步') : null,
              )
            })) : null,
          ),

          h('div', { className: 'dsh-lkb-card' },
            h('h2', null, '最近活库特化参数 ', h('span', { className: 'dsh-lkb-muted' }, data && data.live_prompt ? `（自动注入 ${data.live_prompt.injected_chars} / ${data.live_prompt.budget_chars} 字符）` : '')),
            liveEntries.length === 0
              ? h('p', { className: 'dsh-lkb-note' }, '还没有活库条目。对模型说“记住这个偏好”或“把上面的结论整理进活库”，模型就会写到这里。')
              : h('ul', { className: 'dsh-lkb-list' }, liveEntries.slice(0, 8).map((entry) => h('li', { key: entry.doc_id },
                h('span', { className: 'dsh-lkb-lib-tag' }, entry.library),
                h('span', null, h('span', { style: { fontWeight: 550 } }, entry.title), h('span', { style: { color: 'var(--dsw-alias-label-secondary, #777)', fontSize: '12px', marginLeft: '8px' } }, entry.doc_id)),
              ))),
          ),

          h('div', { className: 'dsh-lkb-foot' },
            h('div', null, '使用提示：在输入栏的「知识库」开关控制当前对话是否启用。开启时回答会先用 BM25 + 本地语义向量混合检索原文，再理解并用自己的话重新组织、标出处；说“把这轮结论沉淀进活库”即可更新上面的特化参数。'),
            h('div', { style: { marginTop: '6px' } }, data && data.vault ? '数据目录：' + data.vault : '' ),
          ),
        ),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'dsh-living-kb', order: 24, label: '活知识库',
        }, (props) => h(BookIcon, { size: props && typeof props.size === 'number' ? props.size : 20 })))

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'dsh-living-kb',
        }, KnowledgePanel))

        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left', id: 'dsh-living-kb', order: 60,
        }, KnowledgeToggle))
      },
    }
  },
})
