/**
 * Offline end-to-end contract test for dsh-living-kb.
 *
 *   node selftest.mjs
 *
 * Uses only a temporary directory and the checked-in fixtures. A fake ctx
 * captures the real tools registered by apply(), then exercises:
 *   ingest (md/txt/html/docx/xlsx/pptx/pdf) -> search -> read -> distill ->
 *   update -> consolidate with replaces -> archive -> dead-store immutability.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from './index.js'
import { resolveConfig, ensureLayout } from './lib/config.js'
import { buildTools } from './lib/tools.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixtures = path.join(here, 'test', 'fixtures', 'sample')
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-living-kb-selftest-'))
const sourceDir = path.join(tmp, 'library-src')
const dataRoot = path.join(tmp, 'data')
const LIB = '公司资料'
let dbClosed = false

const passed = []
function ok(condition, label) {
  assert.ok(condition, label)
  passed.push(label)
  console.log(`  ✓ ${label}`)
}
function section(title) { console.log(`\n${title}`) }

/* ---------------------------------------------------------------- fake ctx */
const tools = new Map()
const sections = []
const cleanups = []
const routes = new Map()
let webServerAvailable = false
const pendingWebServerInjections = []
const fakeWebServer = {
  register(route) {
    routes.set(route.path, route)
    return () => { routes.delete(route.path) }
  },
}
const ctx = {
  get(service) {
    // Simulate the real startup race: webServer is not active yet when the
    // plugin is applied, and becomes available only afterwards.
    if (service === 'webServer') return webServerAvailable ? fakeWebServer : undefined
    if (service !== 'systemPrompt') return undefined
    return {
      section(sectionValue) {
        sections.push(sectionValue)
        return () => { sectionValue.disposed = true }
      },
    }
  },
  tools: {
    register(tool) {
      tools.set(tool.name, tool)
      return () => { tool.disposed = true }
    },
  },
  inject(services, callback) {
    if (services.includes('webServer')) pendingWebServerInjections.push(callback)
  },
  effect(callback) {
    const dispose = callback()
    cleanups.push(dispose)
    return dispose
  },
}
function activateWebServer() {
  webServerAvailable = true
  for (const callback of pendingWebServerInjections.splice(0)) {
    callback({
      webServer: fakeWebServer,
      get: ctx.get,
      effect: ctx.effect,
    })
  }
}

const call = async (name, args = {}, exec) => {
  const tool = tools.get(name)
  assert.ok(tool, `tool ${name} is registered`)
  return tool.execute(args, exec)
}

/** Minimal IncomingMessage/ServerResponse pair for invoking a registered route. */
async function httpCall(method, path, body, options = {}) {
  const route = routes.get(path.split('?')[0])
  assert.ok(route, `route ${path} is registered`)
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body), 'utf8')
  const headers = {}
  if (options.uiHeader !== false) headers['x-dsh-living-kb-ui'] = '1'
  const req = {
    method, url: path, headers,
    async *[Symbol.asyncIterator]() { if (payload.length) yield payload },
  }
  const out = { status: 200, headers: {}, body: Buffer.alloc(0) }
  const res = {
    writeHead(status, responseHeaders) { out.status = status; out.headers = responseHeaders || {} },
    end(data) { if (data !== undefined) out.body = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8') },
  }
  await route.handler(req, res)
  let json
  try { json = JSON.parse(out.body.toString('utf8')) } catch { json = undefined }
  return { ...out, json }
}

try {
  section('注册与初始化')
  await fsp.cp(fixtures, sourceDir, { recursive: true })
  apply(ctx, { root: dataRoot, chunkChars: 700, chunkOverlap: 100, searchLimit: 6, maxFileBytes: 50 * 1024 * 1024 })
  const activeSections = () => sections.filter((s) => !s.disposed)
  const promptText = (agent) => {
    const sectionValue = activeSections().at(-1)
    if (!sectionValue) return ''
    return typeof sectionValue.text === 'function' ? sectionValue.text(agent ? { agent } : {}) : sectionValue.text
  }
  ok(tools.size === 7, '注册 7 个工具')
  ok(['lkb_status', 'lkb_ingest', 'lkb_sync_inbox', 'lkb_search', 'lkb_read', 'lkb_distill', 'lkb_forget'].every((n) => tools.has(n)), '工具名齐全')
  ok(fs.existsSync(path.join(dataRoot, 'inbox')), '默认投料区 inbox 已创建')
  ok(routes.size === 0, 'webServer 尚未激活时插件正常加载，不因 ctx.get 为空而跳过路由')
  ok(pendingWebServerInjections.length === 1, '通过 Cordis ctx.inject 等待可选 webServer 服务')
  activateWebServer()
  ok(['/living-kb/api/state', '/living-kb/api/session', '/living-kb/api/toggle', '/living-kb/api/sync', '/living-kb/api/open'].every((p) => routes.has(p)), '注册 5 个 Client UI HTTP 入口')
  const clientSource = fs.readFileSync(path.join(here, 'client.js'), 'utf8')
  ok(clientSource.includes('dsh-lkb-track') && clientSource.includes('dsh-lkb-knob') && clientSource.includes('translateX(12px)'), '输入栏开关是带滑动轨与滑块的 switch 控件')
  ok(activeSections().length === 1 && typeof activeSections()[0].text === 'function', '系统提示词按目标 Agent/会话动态求值')
  ok(promptText().includes('死库') && promptText().includes('活库') && promptText().includes('自动附加在本节末尾'), '系统提示词说明活库/死库边界与自动加载')
  ok(!promptText().includes('活库特化参数（自动加载）'), '活库为空时不注入多余特化参数块')
  ok(fs.existsSync(path.join(dataRoot, 'libraries')) && fs.existsSync(path.join(dataRoot, 'README.md')), '数据目录与说明文件已建')
  const empty = await call('lkb_status', { library: LIB })
  ok(fs.existsSync(path.join(dataRoot, 'living.db')), '首次调用工具时 SQLite 数据文件已建')
  ok(empty.stats.dead_documents === 0 && empty.stats.live_entries === 0, '初始两库为空')

  section('导入死库（7 种格式）')
  const ingest = await call('lkb_ingest', { path: sourceDir, library: LIB, tags: '测试,制度' })
  if (ingest.errors.length || ingest.skipped.length) console.log(JSON.stringify({ errors: ingest.errors, skipped: ingest.skipped }, null, 2))
  ok(ingest.part === 'dead', '导入目标是死库')
  ok(ingest.files_found === 7 && ingest.counts.inserted === 7 && ingest.counts.failed === 0, '7 个文件全部入库')
  ok(ingest.counts.skipped === 0, '没有跳过文件')
  const status1 = await call('lkb_status', { library: LIB })
  ok(status1.stats.dead_documents === 7 && status1.stats.live_entries === 0, '死库 7 篇、活库 0 条')
  ok(status1.stats.chunks >= 7 && status1.stats.chars > 500, '已切块并统计字符')
  const deadDir = path.join(dataRoot, 'libraries', LIB, 'dead')
  const liveDir = path.join(dataRoot, 'libraries', LIB, 'live')
  ok(fs.readdirSync(deadDir).filter((f) => f.endsWith('.md')).length === 7, '死库 Markdown 副本共 7 份')
  ok(!fs.existsSync(liveDir) || fs.readdirSync(liveDir).length === 0, '导入不会写入活库')
  const deadSample = fs.readFileSync(path.join(deadDir, ingest.inserted.find((x) => x.title === '报销制度').doc_id + '.md'), 'utf8')
  ok(deadSample.includes('part: "dead"') && deadSample.includes('报销流程'), '死库 Markdown 带 part=dead 且含正文')

  const search = (query, extra = {}) => call('lkb_search', { query, library: LIB, ...extra })
  const hasText = (result, needle) => result.results.some((r) => r.text.includes(needle))

  section('中文与英文检索')
  const rFlow = await search('报销流程是什么')
  if (!rFlow.count) console.log('rFlow', rFlow)
  ok(rFlow.count > 0 && hasText(rFlow, '报销单'), '中文问句命中报销流程原文')
  ok(rFlow.results.every((r) => r.part === 'dead'), '结果标明来自死库')
  ok(rFlow.mode === 'fts' || rFlow.mode.startsWith('like'), `检索模式可用（${rFlow.mode}）`)
  const rLeave = await search('年假')
  ok(rLeave.count > 0 && rLeave.results.some((r) => r.title === '考勤与年假'), '两个字的短中文词“年假”能命中')
  const rCarry = await search('未休年假可以结转几天')
  ok(hasText(rCarry, '最多结转 5 天'), '自然语言问题找到年假结转规则')
  const rMail = await search('企业邮箱密码怎么重置')
  ok(rMail.results.some((r) => r.title === '常见问题') && hasText(rMail, '忘记密码'), 'HTML 正文被抽取并命中')
  const rScript = await search('this script must not be indexed')
  ok(!rScript.results.some((r) => r.title === '常见问题' || r.text.includes('console.log')), 'HTML 的 script 内容没有被索引')
  const rDocx = await search('年度体检预约截止日期')
  ok(rDocx.results.some((r) => r.title === '员工手册') && hasText(rDocx, '体检'), 'DOCX 段落被抽取并命中')
  const rXlsx = await search('市场部差旅预算')
  ok(rXlsx.results.some((r) => r.title === '预算表') && hasText(rXlsx, '市场部差旅预算包含国际航班'), 'XLSX 共享字符串/多工作表被抽取并命中')
  const rPptx = await search('离线模式')
  ok(rPptx.results.some((r) => r.title === '产品介绍') && hasText(rPptx, '离线模式'), 'PPTX 幻灯片文本被抽取并命中')
  const rPdf = await search('travel expense claims submitted')
  ok(rPdf.results.some((r) => r.title === 'reimbursement-policy') && hasText(rPdf, 'seven business days'), 'PDF 文本层被抽取并命中')
  const rEnglish = await search('VPN')
  ok(rEnglish.results.some((r) => r.title === '常见问题' && r.text.includes('SSL VPN')), '中英混排文档中的英文词 VPN 可检索')
  ok((await search('报销', { part: 'dead' })).results.every((r) => r.part === 'dead'), 'part=dead 只返回死库')
  ok((await search('报销', { part: 'live' })).count === 0, '活库为空时 part=live 无结果')

  section('按 doc_id 阅读与分页')
  const flowDocId = rFlow.results.find((r) => r.title === '报销制度').doc_id
  const first = await call('lkb_read', { doc_id: flowDocId, offset: 0, limit: 40 })
  ok(first.part === 'dead' && first.text.length === 40 && first.next_offset === 40 && first.truncated === true, '第一页返回 40 字与 next_offset')
  const second = await call('lkb_read', { doc_id: flowDocId, offset: first.next_offset, limit: 12000 })
  ok(first.text + second.text === fs.readFileSync(path.join(here, 'test', 'fixtures', 'sample', '报销制度.md'), 'utf8').trim(), '分页拼接还原 Markdown 原文')
  ok(second.truncated === false && second.next_offset === undefined, '读完后不再截断')
  let readError = null
  try { await call('lkb_read', { doc_id: 'missing' }) } catch (error) { readError = error }
  ok(readError && readError.message.includes('找不到文档'), '不存在的 doc_id 明确报错')

  section('活库：新增、更新、检索、阅读')
  const d1 = await call('lkb_distill', {
    library: LIB, title: '回答风格偏好', tags: '偏好,回答风格', source: '测试对话 1',
    content: '- 回答先给结论，再给依据。\n- 引用制度资料时标注文档标题和 doc_id。',
  })
  ok(d1.part === 'live' && d1.status === 'created' && d1.doc_id.startsWith('note-'), 'lkb_distill 在活库新增条目')
  ok(fs.existsSync(d1.live_file) && d1.live_file.includes(`${path.sep}live${path.sep}`), '活库条目落成 live/ 下的 Markdown')
  ok(activeSections().length === 1 && sections.length >= 2 && promptText().includes('活库特化参数（自动加载）') && promptText().includes('回答风格偏好') && promptText().includes('回答先给结论'), '新写入的活库条目立即自动进入系统提示（旧注册被替换）')
  const liveFileText = fs.readFileSync(d1.live_file, 'utf8')
  ok(liveFileText.includes('part: "live"') && liveFileText.includes('回答先给结论'), '活库 Markdown 可被任何工具直接阅读')
  const rLive = await search('回答风格偏好', { part: 'live' })
  ok(rLive.count === 1 && rLive.results[0].doc_id === d1.doc_id && rLive.results[0].part === 'live' && rLive.results[0].text.includes('先给结论'), 'part=live 命中活库条目')
  const rBoth = await search('制度', { limit: 15 })
  ok(rBoth.results.some((r) => r.part === 'live' && r.doc_id === d1.doc_id) && rBoth.results.some((r) => r.part === 'dead'), '默认同时搜索活库和死库')
  const readLive = await call('lkb_read', { doc_id: d1.doc_id })
  ok(readLive.part === 'live' && readLive.archived === false && readLive.text.includes('doc_id'), 'lkb_read 可读活库条目')

  const d1b = await call('lkb_distill', {
    library: LIB, title: '回答风格偏好', tags: '偏好',
    content: '- 回答先给一句话结论，再列三条依据。\n- 金额一律用人民币。',
  })
  ok(d1b.status === 'updated' && d1b.doc_id === d1.doc_id, '同名条目更新而不是重复新增')
  const status2 = await call('lkb_status', { library: LIB })
  ok(status2.stats.live_entries === 1 && status2.stats.dead_documents === 7, '活库仍 1 条，死库仍 7 篇')
  ok((await search('标注文档标题', { part: 'live' })).count === 0, '更新后旧内容从索引移除')
  ok(hasText(await search('金额人民币', { part: 'live' }), '一律用人民币'), '更新后的新内容可检索')
  ok(fs.readFileSync(d1b.live_file, 'utf8').includes('人民币'), 'Markdown 副本同步更新')
  ok(promptText().includes('先给一句话结论') && promptText().includes('人民币') && !promptText().includes('引用制度资料时标注'), '系统提示中的活库特化参数随更新即时替换')

  const d2 = await call('lkb_distill', {
    library: LIB, title: '报销问答规则', tags: '规则,报销',
    content: '回答报销问题时，先引用差旅与报销制度的报销流程，再提醒七个工作日时限。',
  })
  ok(d2.status === 'created' && d2.doc_id !== d1.doc_id, '可新增多条活库条目')
  ok((await call('lkb_status', { library: LIB })).stats.live_entries === 2, '活库共 2 条')

  section('精简：合并新条目并软归档旧条目')
  const d3 = await call('lkb_distill', {
    library: LIB, title: '回答规范（合并）', tags: '规则,偏好', source: '对话精简', replaces: [d1.doc_id, d2.doc_id],
    content: '## 回答风格\n- 先给一句话结论，再列不超过三条依据。\n- 金额用人民币。\n\n## 报销问题\n- 先引用《差旅与报销制度》的报销流程，再提醒七个工作日时限。',
  })
  ok(d3.status === 'created' && d3.archived_ids.length === 2 && d3.archived_ids.includes(d1.doc_id) && d3.archived_ids.includes(d2.doc_id), '新条目替代两条旧笔记并全部归档')
  ok(!d3.rejected_replaces, '没有拒绝的 replaces')
  const status3 = await call('lkb_status', { library: LIB })
  ok(status3.stats.live_entries === 1 && status3.stats.archived_live_entries === 2 && status3.stats.dead_documents === 7, '活库 1 条有效 + 2 条归档；死库不变')
  ok(status3.live_entries.length === 1 && status3.live_entries[0].doc_id === d3.doc_id, 'lkb_status 只列有效活库条目')
  ok((await search('先给一句话结论', { part: 'live' })).results.some((r) => r.doc_id === d3.doc_id), '合并后的新条目可检索')
  ok(promptText().includes('回答规范（合并）') && promptText().includes('不超过三条依据') && !promptText().includes('回答风格偏好') && !promptText().includes('报销问答规则'), '自动加载块只含有效活库条目，被替代的旧条目已移除')
  ok(!(await search('报销问答规则', { part: 'live' })).results.some((r) => r.doc_id === d2.doc_id), '被替代的旧条目不再出现在检索中')
  ok(fs.existsSync(d2.live_file), '被归档条目的 Markdown 副本仍保留')
  const archivedRead = await call('lkb_read', { doc_id: d2.doc_id })
  ok(archivedRead.archived === true && archivedRead.part === 'live' && archivedRead.text.includes('七个工作日'), '归档条目可按 id 回看')
  const d3again = await call('lkb_distill', { library: LIB, title: '回答规范（合并）', content: d3.status ? '## 回答风格\n- 先给一句话结论，再列不超过三条依据。\n- 金额用人民币。\n\n## 报销问题\n- 先引用《差旅与报销制度》的报销流程，再提醒七个工作日时限。' : '' })
  ok(d3again.status === 'updated' && d3again.doc_id === d3.doc_id && d3again.chars > 0, '同名合并条目再次更新')
  ok((await call('lkb_status', { library: LIB })).stats.live_entries === 1, '重复沉淀不会增加活库条目')

  section('死库只读边界')
  const d4 = await call('lkb_distill', {
    library: LIB, title: '回答规范（合并）', replaces: [flowDocId],
    content: '## 回答风格\n- 先给一句话结论，再列不超过三条依据。\n- 金额用人民币。\n\n## 报销问题\n- 先引用《差旅与报销制度》的报销流程，再提醒七个工作日时限。',
  })
  ok(d4.archived_ids.length === 0 && d4.rejected_replaces && d4.rejected_replaces.some((r) => r.id === flowDocId && r.reason === 'only notes can be archived'), 'replaces 拒绝归档死库文档')
  let forgetError = null
  try { await call('lkb_forget', { doc_id: flowDocId }) } catch (error) { forgetError = error }
  ok(forgetError && forgetError.message.includes('死库'), 'lkb_forget 拒绝归档死库文档')
  const afterAttack = await call('lkb_status', { library: LIB })
  ok(afterAttack.stats.dead_documents === 7 && hasText(await search('报销流程是什么', { part: 'dead' }), '报销单'), '死库数量和内容未受影响，仍可检索')
  ok(promptText().includes('回答规范（合并）'), '待归档的活库条目仍在系统提示中')
  const dLiveArchive = await call('lkb_forget', { doc_id: d3.doc_id })
  ok(dLiveArchive.ok && dLiveArchive.part === 'live' && dLiveArchive.doc_id === d3.doc_id, 'lkb_forget 可归档活库条目')
  ok(!promptText().includes('回答规范（合并）'), '归档后该条目立即从自动加载的系统提示中移除')
  const revived = await call('lkb_distill', { library: LIB, title: '回答规范（合并）', content: '恢复后的条目：先结论，后依据。' })
  ok(revived.status === 'updated' && revived.doc_id === d3.doc_id, '同名 lkb_distill 重新激活已归档活库条目')
  ok(promptText().includes('恢复后的条目：先结论，后依据。'), '重新激活后自动加载块立即恢复该条目')

  section('重复导入、更新与强制重建')
  const again = await call('lkb_ingest', { path: sourceDir, library: LIB })
  ok(again.counts.unchanged === 7 && again.counts.inserted === 0 && again.counts.updated === 0, '未变化的目录再次导入全部跳过')
  fs.appendFileSync(path.join(sourceDir, '考勤与年假.txt'), '\n\n五、育儿假\n育儿假为每年十天，需提前一周向直属主管申请。\n', 'utf8')
  const changed = await call('lkb_ingest', { path: sourceDir, library: LIB })
  ok(changed.counts.updated === 1 && changed.counts.unchanged === 6, '修改一个源文件后只更新对应文档')
  ok((await call('lkb_status', { library: LIB })).stats.dead_documents === 7, '更新不增加死库文档数')
  ok(hasText(await search('育儿假多少天', { part: 'dead' }), '每年十天'), '更新后的新内容可检索')
  const forced = await call('lkb_ingest', { path: sourceDir, library: LIB, force: true })
  ok(forced.counts.updated === 7, 'force=true 强制重建全部索引')

  section('桌面投料区：多库同步')
  const inboxRoot = path.join(dataRoot, 'inbox')
  fs.mkdirSync(path.join(inboxRoot, '学习资料', '子目录'), { recursive: true })
  fs.mkdirSync(path.join(inboxRoot, '第二个库'), { recursive: true })
  fs.mkdirSync(path.join(inboxRoot, '.hidden'), { recursive: true })
  fs.copyFileSync(path.join(fixtures, '报销制度.md'), path.join(inboxRoot, '学习资料', '报销制度.md'))
  fs.copyFileSync(path.join(fixtures, '考勤与年假.txt'), path.join(inboxRoot, '学习资料', '子目录', '考勤与年假.txt'))
  fs.writeFileSync(path.join(inboxRoot, '学习资料', 'ignored.bin'), Buffer.from([0, 1, 2, 3, 255]))
  fs.writeFileSync(path.join(inboxRoot, '学习资料', '说明.txt'), '这是普通资料，不是说明书。', 'utf8')
  fs.writeFileSync(path.join(inboxRoot, '第二个库', '知识点.md'), '# 主动回忆\n\n主动回忆比重读笔记更能巩固长期记忆。\n', 'utf8')
  fs.writeFileSync(path.join(inboxRoot, 'root-ignored.md'), '# 根目录文件\n\n不会被当作库导入。\n', 'utf8')
  fs.writeFileSync(path.join(inboxRoot, '.hidden', 'secret.md'), '# 隐藏\n\n不应导入。\n', 'utf8')
  const statusInbox = await call('lkb_status', {})
  ok(statusInbox.inbox === inboxRoot && statusInbox.inbox_libraries.includes('学习资料') && statusInbox.inbox_libraries.includes('第二个库') && !statusInbox.inbox_libraries.includes('.hidden'), 'lkb_status 暴露投料区并列出库文件夹（忽略隐藏目录）')
  const sync1 = await call('lkb_sync_inbox', {})
  ok(sync1.ok && sync1.libraries_synced === 2 && sync1.totals.inserted === 4 && sync1.totals.failed === 0, 'lkb_sync_inbox 把每个子文件夹导入同名库（共 4 篇新文档）')
  ok(sync1.totals.skipped === 1 && sync1.libraries.some((l) => l.library === '学习资料' && l.skipped.some((s) => s.path.endsWith('ignored.bin'))), '不支持的格式被跳过并报告原因')
  const stInbox1 = await call('lkb_status', { library: '学习资料' })
  ok(stInbox1.stats.dead_documents === 3 && stInbox1.stats.live_entries === 0, '“学习资料”库得到独立死库 3 篇、活库为空')
  const stInbox2 = await call('lkb_status', { library: '第二个库' })
  ok(stInbox2.stats.dead_documents === 1 && stInbox2.stats.live_entries === 0, '第二个库有独立死库 1 篇')
  ok(hasText(await search('主动回忆', { library: '第二个库', part: 'dead' }), '长期记忆'), '投料区导入的内容可按库检索')
  const rRootIgnored = await search('不会被当作库导入', { part: 'dead', limit: 15 })
  ok(!rRootIgnored.results.some((r) => r.text.includes('不会被当作库导入') || r.title === 'root-ignored' || r.title === 'secret'), '投料区根目录文件与隐藏目录不会被导入')
  ok(fs.existsSync(path.join(inboxRoot, '学习资料', '报销制度.md')), '同步后原始文件仍保留在投料区')
  const sync2 = await call('lkb_sync_inbox', {})
  ok(sync2.totals.unchanged === 4 && sync2.totals.inserted === 0 && sync2.totals.updated === 0, '再次同步未变化文件全部跳过')
  fs.appendFileSync(path.join(inboxRoot, '学习资料', '报销制度.md'), '\n\n## 补充条款\n\n电子发票需在开票后三十天内提交。\n', 'utf8')
  const sync3 = await call('lkb_sync_inbox', {})
  ok(sync3.totals.updated === 1 && sync3.totals.unchanged === 3, '投料区修改一份资料后只更新对应死库文档')
  ok(hasText(await search('电子发票三十天', { library: '学习资料', part: 'dead' }), '三十天内提交'), '更新后的投料区内容可检索')
  const syncedNote = await call('lkb_distill', { library: '学习资料', title: '学习原则', content: '先主动回忆，再核对原文。' })
  ok(syncedNote.part === 'live' && (await call('lkb_status', { library: '学习资料' })).stats.live_entries === 1, '投料区库同样拥有可写活库')
  let onlyError = null
  try { await call('lkb_sync_inbox', { library: '不存在的库' }) } catch (error) { onlyError = error }
  ok(onlyError && onlyError.message.includes('投料区没有'), '同步不存在的库文件夹明确报错')

  section('库隔离与可移植性')
  const other = await call('lkb_ingest', { path: path.join(sourceDir, '报销制度.md'), library: '个人库' })
  ok(other.counts.inserted === 1, '另一个知识库可独立导入')
  ok((await search('报销流程', { library: '个人库', part: 'dead' })).count > 0, '第二个库可检索')
  ok((await search('报销流程', { library: LIB, part: 'dead' })).count > 0, '原库仍可检索')
  const otherStatus = await call('lkb_status', { library: '个人库' })
  ok(otherStatus.stats.dead_documents === 1 && otherStatus.stats.live_entries === 0, '各库分别统计死库/活库')
  const all = await call('lkb_status', {})
  ok(Object.keys(all.stats.libraries).length === 4 && all.stats.dead_documents === 12 && all.stats.live_entries === 2, '全局汇总 4 个库（每个库各自统计死库/活库）')
  ok(all.structure.dead.includes('只读') && all.structure.live.includes('自由'), 'lkb_status 明确说明两部分权限')
  ok(fs.existsSync(path.join(dataRoot, 'README.md')) && fs.readFileSync(path.join(dataRoot, 'README.md'), 'utf8').includes('死库'), '数据目录 README 说明活库/死库')

  section('输入栏开关：按会话启停知识库（真实 HTTP handler）')
  const agentA = { id: 'agent-a', session: { id: 'session-a' } }
  const agentB = { id: 'agent-b', session: { id: 'session-b' } }
  ok(promptText(agentA).includes('活库') && promptText(agentB).includes('活库'), '默认所有会话开启，提示包含活库参数')
  const apiState = await httpCall('GET', '/living-kb/api/state?sessionId=session-a')
  ok(apiState.status === 200 && apiState.json.ok && apiState.json.session.enabled === true && apiState.json.inbox === path.join(dataRoot, 'inbox'), 'UI state 接口返回知识库状态、投料区路径与会话开关')
  ok(apiState.json.stats.dead_documents === 12 && apiState.json.stats.live_entries === 2, 'UI state 复用知识库统计（两部分、全部库）')
  const noHeader = await httpCall('POST', '/living-kb/api/toggle', { sessionId: 'session-a', enabled: false }, { uiHeader: false })
  ok(noHeader.status === 403 && noHeader.json.ok === false, '缺少 UI 标记头的 toggle 请求被拒绝')
  const offResp = await httpCall('POST', '/living-kb/api/toggle', { sessionId: 'session-a', enabled: false })
  ok(offResp.status === 200 && offResp.json.ok === true && offResp.json.enabled === false, 'POST toggle 关闭 session-a')
  ok(promptText(agentA) === '' && promptText(agentB).includes('活库'), '关闭只影响该会话：A 不再有知识库说明/活库注入，B 保持开启')
  let denied = null
  try { await call('lkb_status', {}, { agent: agentA }) } catch (error) { denied = error }
  ok(denied && denied.message.includes('已关闭'), '关闭后该会话调用任何 lkb_* 工具都被明确拒绝')
  const statusB = await call('lkb_status', {}, { agent: agentB })
  ok(statusB.live_prompt && statusB.live_prompt.enabled === true, '其他会话仍可正常调用知识库工具')
  const persisted = JSON.parse(fs.readFileSync(path.join(dataRoot, 'ui-state.json'), 'utf8'))
  ok(persisted.disabledSessions.includes('session-a'), '关闭状态持久化到 ui-state.json')
  const sessionA = await httpCall('GET', '/living-kb/api/session?sessionId=session-a')
  ok(sessionA.json.enabled === false, 'session 查询接口返回当前会话为关闭')
  const onResp = await httpCall('POST', '/living-kb/api/toggle', { sessionId: 'session-a', enabled: true })
  ok(onResp.status === 200 && onResp.json.enabled === true && promptText(agentA).includes('活库'), '重新开启后该会话恢复知识库说明与活库参数注入')
  const statusA = await call('lkb_status', {}, { agent: agentA })
  ok(statusA.live_prompt && statusA.live_prompt.auto_injected === true, '重新开启后可正常调用知识库工具')
  const syncApi = await httpCall('POST', '/living-kb/api/sync', {})
  ok(syncApi.status === 200 && syncApi.json.ok === true && syncApi.json.libraries_synced >= 1, 'UI 同步接口复用 lkb_sync_inbox 操作')
  const afterApiSync = await call('lkb_status', {})
  ok(afterApiSync.stats.dead_documents === 12 && afterApiSync.stats.live_entries === 2, 'UI 同步接口不改活库、不产生重复文档')

  section('语义向量混合检索（本地 bge-small-zh ONNX，离线缓存）')
  const modelCache = process.env.LKB_MODEL_CACHE || path.join(os.homedir(), 'Desktop', '活知识库', 'models')
  const semRoot = path.join(tmp, 'semantic-data')
  const semCfg = resolveConfig({
    root: semRoot, chunkChars: 700, chunkOverlap: 100, searchLimit: 6,
    embedding: { enabled: true, cacheDir: modelCache, allowDownload: false, warmup: true, minSimilarity: 0.42 },
  })
  const semLayout = ensureLayout(semCfg.root, semCfg.inbox)
  const semState = { errors: [], livePrompt: '' }
  const semBuilt = buildTools({ cfg: semCfg, layout: semLayout, state: semState })
  const sem = async (name, args = {}) => semBuilt.tools.find((t) => t.name === name).execute(args)
  try {
    ok(fs.existsSync(path.join(modelCache, 'Xenova', 'bge-small-zh-v1.5', 'onnx', 'model_quantized.onnx')), '本地量化向量模型已缓存（无需联网）')
    const semIngest = await sem('lkb_ingest', { path: fixtures, library: '学习资料' })
    ok(semIngest.counts.inserted === 7 && !semIngest.errors.length, '向量库正常导入 7 篇资料')
    const semStatus0 = await sem('lkb_status')
    ok(semStatus0.embedding.enabled === true && semStatus0.embedding.model === 'Xenova/bge-small-zh-v1.5' && semStatus0.retrieval.includes('混合检索'), 'lkb_status 报告本地语义向量与混合检索已启用')

    // This question shares no key content term with the lodging rule: BM25 alone cannot put it first.
    const semR = await sem('lkb_search', { query: '去外地住酒店一晚最多能花多少钱', limit: 5 })
    if (!semR.hybrid) console.log('semantic search debug', JSON.stringify({ mode: semR.mode, error: semR.vector_error, results: semR.results?.map((r) => r.title) }))
    const semTop = semR.results && semR.results[0]
    ok(semR.mode === 'hybrid' && semR.hybrid === true && !semR.vector_error, '混合检索真实运行成功（mode=hybrid，无 vector_error）')
    ok(semTop && semTop.title === '报销制度' && semTop.heading.includes('住宿标准') && semTop.text.includes('每晚住宿标准'), '换说法的问法“住酒店多少钱”由语义向量召回“住宿标准”原文')
    ok(semTop.matched_by.includes('vector') && !semTop.matched_by.includes('bm25') && semTop.vector_similarity >= 0.5, '该题第一名是纯向量命中，证明不是词面关键词碰巧命中')
    ok(semR.adaptive_fusion === 'natural-language' && semR.weights_used.vector === 1.6 && semR.weights_used.lexical === 0.4, '自然语言问句使用自适应权重：向量主导、抑制二元组 BM25 噪声')
    ok(semR.vector_coverage && semR.vector_coverage.total_chunks === 17 && semR.vector_coverage.embedded_chunks === 17, '首轮检索自动回填全部 17 块向量并达到 100% 覆盖')
    ok(semR.lexical_count >= 1 && semR.results.every((r) => Array.isArray(r.matched_by)), '混合结果保留 BM25 分支计数与每条结果的命中来源溯源')

    const semSick = await sem('lkb_search', { query: '身体不舒服要休息几天需要什么手续', limit: 5 })
    ok(semSick.mode === 'hybrid' && semSick.results[0].title === '考勤与年假' && semSick.results[0].vector_rank === 1, '语义召回把“身体不舒服/休息/手续”对应到病假条款并排第一，压过节假日噪声')

    const semKeyword = await sem('lkb_search', { query: '128000', limit: 3 })
    ok(semKeyword.mode === 'hybrid' && semKeyword.adaptive_fusion === 'keyword' && semKeyword.results[0].title === '预算表' && semKeyword.results[0].text.includes('128000') && semKeyword.results[0].matched_by.includes('bm25'), '精确数字/短关键词查询保持 BM25 精确命中并融合向量')

    const forceKeyword = await sem('lkb_search', { query: '去外地住酒店一晚最多能花多少钱', mode: 'keyword', limit: 5 })
    ok(forceKeyword.mode === 'fts' && forceKeyword.hybrid === false && forceKeyword.requested_mode === 'keyword', 'mode=keyword 可强制退化为纯 BM25 词面检索')
    ok(!forceKeyword.results[0].matched_by, '强制词面模式不附带向量/融合字段')

    const semNote = await sem('lkb_distill', { library: '学习资料', title: '主动回忆学习法', content: '学习新知识后先合上书尝试主动回忆要点，再核对原文，比反复重读更能巩固长期记忆。' })
    ok(semNote.part === 'live' && semNote.status === 'created', '活库条目可写入启用向量的知识库')
    const semLive = await sem('lkb_search', { query: '怎样让学过的内容记得更牢', part: 'live', limit: 3 })
    ok(semLive.mode === 'hybrid' && semLive.results.length === 1 && semLive.results[0].doc_id === semNote.doc_id && semLive.results[0].matched_by.includes('vector'), '活库条目同样建立向量，语义问法可检索活库')
    const semStatus1 = await sem('lkb_status')
    ok(semStatus1.embedding.coverage.total_chunks === 18 && semStatus1.embedding.coverage.embedded_chunks === 18 && semStatus1.embedding.coverage.coverage === 1, '死库+活库新条目最终向量覆盖率 18/18=100%')
    ok(semState.errors.length === 0, '整个向量检索流程无后台错误')

    const badRoot = path.join(tmp, 'bad-vector-data')
    const badCfg = resolveConfig({
      root: badRoot, embedding: { enabled: true, model: 'Xenova/no-such-model-for-fallback-test', cacheDir: path.join(tmp, 'empty-model-cache'), allowDownload: false, warmup: false },
    })
    const badLayout = ensureLayout(badCfg.root, badCfg.inbox)
    const badState = { errors: [], livePrompt: '' }
    const badBuilt = buildTools({ cfg: badCfg, layout: badLayout, state: badState })
    try {
      await badBuilt.tools.find((t) => t.name === 'lkb_ingest').execute({ path: path.join(fixtures, '报销制度.md'), library: '降级测试' })
      const fallback = await badBuilt.tools.find((t) => t.name === 'lkb_search').execute({ query: '报销流程是什么', limit: 3 })
      ok(fallback.mode !== 'hybrid' && fallback.hybrid === false && typeof fallback.vector_error === 'string' && fallback.vector_error.length > 0, '向量模型不可用时自动降级为 BM25，并返回 vector_error')
      ok(fallback.count > 0 && fallback.results.some((r) => r.text.includes('报销单')), '向量失败不影响词面检索正常返回原文')
    } finally {
      badBuilt.close()
    }
  } finally {
    semBuilt.close()
  }
  await new Promise((resolve) => setTimeout(resolve, 350))

  console.log(`\n全部通过：${passed.length} 项检查`)
} catch (error) {
  console.error('\n测试失败：', error && error.stack ? error.stack : error)
  process.exitCode = 1
} finally {
  for (const dispose of cleanups.reverse()) {
    try { if (typeof dispose === 'function') dispose() } catch { /* ignore */ }
  }
  await new Promise((resolve) => setTimeout(resolve, 250))
  if (!process.exitCode) {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* Windows may keep WAL briefly */ }
  } else {
    console.error(`保留现场：${tmp}`)
  }
  dbClosed = true
}
