import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { unlink, readFile, writeFile } from 'node:fs/promises'

// 生成端口与预检窗口在模块加载时读取，所以先占一个空闲端口再动态载入插件。
const scout = createServer()
await new Promise(resolve => scout.listen(0, '127.0.0.1', resolve))
const GENERATE_PORT = scout.address().port
await new Promise(resolve => scout.close(resolve))
process.env.LOCALDREAM_GENERATE_PORT = String(GENERATE_PORT)
process.env.LOCALDREAM_PREFLIGHT_MS = '1500'
process.env.LOCALDREAM_POLL_MS = '300'
const { endpoint, api, readEvents, apply, failureText } = await import('./lib/index.js')

assert.equal(endpoint('127.0.0.1'), 'http://127.0.0.1:8808')
assert.equal(endpoint('10.194.226.222:8808'), 'http://10.194.226.222:8808')
for (const x of ['file:///tmp/a', 'http://name:secret@localhost/', 'http://localhost/api', 'http://localhost/?token=x']) assert.throws(() => endpoint(x))

const encoder = new TextEncoder()
function response(text) { return new Response(new ReadableStream({ start(c) { for (const char of text) c.enqueue(encoder.encode(char)); c.close() } }), { headers: { 'content-type': 'text/event-stream' } }) }
const events = []
await readEvents(response('event: progress\r\ndata: {"type":"progress","step":1,"total_steps":2}\r\n\r\nevent: complete\r\ndata: {"type":"complete","image":"abc"}\r\n\r\n'), e => events.push(e))
assert.deepEqual(events.map(e => e.type), ['progress', 'complete'])
await assert.rejects(readEvents(response('data: {"type":"error","message":"test failure"}\n\n'), () => {}), /test failure/)
await assert.rejects(readEvents(response('data: {"type":"progress"}\n\n'), () => {}), /未收到完整图片/)

// 错误翻译层
assert.match(failureText(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }), { host: '127.0.0.1', port: 8081 }), /推理服务未就绪（127\.0\.0\.1:8081）/)
assert.match(failureText(Object.assign(new Error('fetch failed'), { cause: new AggregateError([{ code: 'ECONNREFUSED' }]) }), { port: 9999 }), /推理服务未就绪/)
assert.match(failureText(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } })), /中断/)
assert.match(failureText(Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } }), { role: 'control' }), /控制端连接被中断/)
assert.match(failureText(Object.assign(new Error("slow"), { name: "TimeoutError" })), /超过 \d+ 秒/)
assert.equal(failureText(new Error('boom'), { aborted: true }), '已取消')
assert.match(failureText(new Error('fetch failed')), /请确认 Local Dream 正在运行/)
assert.match(failureText(new Error('接口返回 500：模型忙')), /模型忙/)

// 双端口 mock：控制端 + 推理端
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const control = { state: { serving_model_id: 'mock', state: 'running', width: 512, height: 512 }, failStatus: false, hits: [] }
const controlServer = createServer((req, res) => {
  control.hits.push(`${req.method} ${req.url}`)
  const send = body => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  if (req.url === '/info') return send({ app: 'localdream', protocol: 1, device: 'Mock', version: '1.0' })
  if (req.url === '/models') return send({ models: [{ id: 'mock', name: 'Mock Model' }] })
  if (req.url === '/status') {
    if (control.failStatus) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ message: '模型忙' })) }
    return send(control.state)
  }
  if (req.url === '/select' || req.url === '/stop') return send({ ok: true })
  res.writeHead(404); res.end()
})
await new Promise(resolve => controlServer.listen(0, '127.0.0.1', resolve))
const CONTROL_HOST = `127.0.0.1:${controlServer.address().port}`

const gen = { mode: 'ok', server: null }
const startGenerate = () => new Promise(resolve => {
  const server = createServer((req, res) => {
    if (gen.mode === 'drop-once') { gen.mode = 'ok'; req.socket.destroy(); return }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (gen.mode === 'error') return res.end('data: {"type":"error","message":"OOM"}\n\n')
    res.write('data: {"type":"progress","step":1,"total_steps":2}\n\n')
    setTimeout(() => res.end(`data: ${JSON.stringify({ type: 'complete', image: PNG, width: 512, height: 512, generation_time_ms: 1234 })}\n\n`), 30)
  })
  server.listen(GENERATE_PORT, '127.0.0.1', () => { gen.server = server; resolve(server) })
})
const stopGenerate = () => new Promise(resolve => { const s = gen.server; gen.server = null; s ? s.close(() => resolve()) : resolve() })

let panel, strip, open, tool
const panels = {}, tools = {}
const dispose = []
const bridge = { on(id, handler) { open = handler }, strip(id, handler) { strip = handler }, panel(id, value) { panels[id] = value } }
const ctx = { dshGo: bridge, tools: { register(t) { tools[t.name] = t } }, inject(_, fn) { fn(ctx) }, on(_, fn) { dispose.push(fn) } }
apply(ctx)
panel = panels['dream-panel']; tool = tools['localdream_control']
// Nightmare 独立入口：面板与工具按 id 捕获，互不覆盖
const nmPanel = panels['nightmare-panel'], nmTool = tools['nightmare_control']
assert.ok(nmPanel && nmTool, 'nightmare panel/tool registered')
assert.equal(nmTool.name, 'nightmare_control')
assert.equal(nmPanel.view().title, 'Nightmare 画室')
assert.match(nmPanel.actions['nm-run']({}, { value: {} }).toast, /请先连接/)
assert.equal((await nmTool.execute({ action: 'status' }, { signal: new AbortController().signal })).ok, false)
let state
const cancelData = panel.data({}, s => { state = s })
assert.equal(state.status, '未连接')
assert.equal(panel.view().v, 2)
// 胶囊改为清单静态 insert 效果：不再注册 on 回调，点按由 App 直接填入提示词
const manifest = JSON.parse(await readFile(new URL('./package.json', import.meta.url), 'utf8'))
const capsule = manifest.dshGo.contributes['composer.actions'].find(a => a.id === 'dream-open')
assert.equal(capsule.effect.type, 'insert')
assert.match(capsule.effect.text, /localdream_control/)
assert.ok(capsule.effect.text.length <= 2000)
assert.equal(open, undefined)
assert.equal(manifest.dshGo.contributes['composer.tools'].find(t => t.id === 'dream-tool').panel, 'dream-panel')
const nmCapsule = manifest.dshGo.contributes['composer.actions'].find(a => a.id === 'nightmare-open')
assert.equal(nmCapsule.effect.type, 'insert')
assert.match(nmCapsule.effect.text, /nightmare_control/)
assert.equal(manifest.dshGo.contributes['composer.tools'].find(t => t.id === 'nightmare-tool').panel, 'nightmare-panel')
assert.match(panel.actions.generate({}, { value: {} }).toast, /先连接/)
assert.match(panel.actions.cancel().toast, /没有生成任务/)
assert.equal(tool.name, 'localdream_control')
const exec = { signal: new AbortController().signal }
assert.equal((await tool.execute({ action: 'job' }, exec)).generation.active, false)
assert.equal((await tool.execute({ action: 'wait' }, exec)).ok, false)
assert.equal((await tool.execute({ action: 'generate', prompt: 'a cat' }, exec)).ok, false)
assert.equal((await tool.execute({ action: 'job', job_id: 'wrong' }, exec)).ok, false)
await assert.rejects(tool.execute({ action: 'unknown' }, exec), /未知/)
const rendered = tool.output.render({}, await tool.execute({ action: 'job' }, exec))
assert.equal(rendered[0].type, 'text')

// reference 提示词手册（离线，无需连接；手册需自备，缺失时验证降级文案）
const hasHandbook = await readFile(new URL('./reference/sd-prompt-handbook.md', import.meta.url), 'utf8').then(() => true).catch(() => false)
if (hasHandbook) {
  let ref = await tool.execute({ action: 'reference' }, exec)
  assert.equal(ref.ok, true)
  assert.ok(ref.reference.sections.length >= 40)
  ref = await tool.execute({ action: 'reference', section: '1.1' }, exec)
  assert.equal(ref.ok, true)
  assert.match(ref.reference.section, /头发/)
  assert.ok(ref.reference.entries.some(l => l.includes('parted bangs')))
  ref = await tool.execute({ action: 'reference', query: 'ahoge' }, exec)
  assert.equal(ref.ok, true)
  assert.ok(ref.reference.matches.length >= 1)
  assert.ok(ref.reference.matches.every(m => m.entry.toLowerCase().includes('ahoge')))
  ref = await tool.execute({ action: 'reference', section: 'Neg' }, exec)
  assert.ok(ref.reference.entries.some(l => l.includes('EasyNegative')))
  ref = await tool.execute({ action: 'reference', section: '不存在的章节' }, exec)
  assert.equal(ref.ok, false)
  assert.match(ref.message, /目录/)
  const refCard = tool.output.presentationMeta({}, await tool.execute({ action: 'reference', section: '1.1' }, exec))
  assert.equal(refCard['dsh-go/view'].title, 'SD 提示词手册')
} else {
  const ref = await tool.execute({ action: 'reference' }, exec)
  assert.equal(ref.ok, false)
  assert.match(ref.message, /reference\/sd-prompt-handbook\.md/)
}

const connect = panel.actions.connect({}, { value: { host: CONTROL_HOST } })
await connect.result(new AbortController().signal)
// 参数校验要指明是哪一项
assert.match(panel.actions.generate({}, { value: { prompt: 'x'.repeat(161) } }).toast, /提示词过长：最多 160 字，当前 161 字/)
assert.match(panel.actions.generate({}, { value: { prompt: 'a cat', negative: 'y'.repeat(61) } }).toast, /负面提示词过长：最多 60 字，当前 61 字/)
assert.match(panel.actions.generate({}, { value: { prompt: 'a cat', steps: 99 } }).toast, /步数需为 1–50 的整数/)
assert.match(panel.actions.generate({}, { value: { prompt: 'a cat', cfg: 42 } }).toast, /CFG 需为 1–20/)
assert.match(panel.actions.generate({}, { value: { prompt: 'a cat', seed: 1.5 } }).toast, /种子需为 -1（随机）/)
assert.equal(state.status, '就绪')
assert.equal(state.models[0].value, 'mock')

async function generateAndWait(overrides = {}) {
  const effect = panel.actions.generate({}, { value: { prompt: 'a cat', steps: 4, cfg: 7, seed: 42, ...overrides } })
  assert.equal(effect.toast, '生成已启动，进度在面板显示')
  return tool.execute({ action: 'wait' }, exec)
}

// T1 推理端延迟启动：预检自行等待
let lateTimer = setTimeout(() => { startGenerate() }, 500)
let result = await generateAndWait()
clearTimeout(lateTimer)
assert.equal(result.ok, true, JSON.stringify(result))
assert.match(result.generation.image_path, /dream-\d+-\d+\.png$/)
assert.equal(result.last_error, null)
assert.match(result.message, /已保存 512×512/)
assert.equal(result.generate_port, GENERATE_PORT)
await unlink(result.generation.image_path).catch(() => {})

// T2 推理端始终不在：错误必须可读
await stopGenerate()
result = await generateAndWait()
assert.equal(result.ok, false)
assert.match(result.message, /推理服务未就绪/)
assert.doesNotMatch(result.message, /fetch failed/)
assert.match(result.last_error, /推理服务未就绪/)
assert.equal(state.status, '就绪')

// T3 推理端报错事件
gen.mode = 'error'
await startGenerate()
result = await generateAndWait()
assert.equal(result.ok, false)
assert.match(result.message, /OOM/)
assert.match(result.last_error, /OOM/)
gen.mode = 'ok'
await stopGenerate()

// T4 控制端 HTTP 错误带出响应体
control.failStatus = true
await assert.rejects(tool.execute({ action: 'status' }, exec), /模型忙/)
const refreshEffect = panel.actions.refresh()
assert.deepEqual(refreshEffect, { refresh: true })
await new Promise(resolve => setTimeout(resolve, 120))
assert.equal(state.status, '连接失败')
assert.match(state.detail, /模型忙/)
control.failStatus = false
await tool.execute({ action: 'status' }, exec)
assert.equal(state.status, '就绪')

// T5 面板轮询：后端卸载模型后自动同步
control.state = { serving_model_id: null, state: 'idle', width: 512, height: 512 }
await new Promise(resolve => setTimeout(resolve, 800))
assert.equal(state.status, '未加载')
assert.match(state.detail, /重新加载/)
cancelData()
dispose.forEach(fn => fn())

// T7 推理端首个请求直接掐断
control.state = { serving_model_id: 'mock', state: 'running', width: 512, height: 512 }
control.failStatus = false
await tool.execute({ action: 'status' }, exec)
await stopGenerate()
gen.mode = 'drop-once'
await startGenerate()
const retried = await tool.execute({ action: 'generate', prompt: 'a cat', steps: 4, seed: 7 }, exec)
assert.equal(retried.ok, true)
const retriedWait = await tool.execute({ action: 'wait' }, exec)
assert.equal(retriedWait.ok, true, retriedWait.message)
assert.match(failureText(new Error('terminated')), /中断/)
await stopGenerate()

// T6 控制端整体不可达时，工具错误也必须可读
await new Promise(resolve => controlServer.close(resolve))
await assert.rejects(tool.execute({ action: 'status' }, exec), /控制端(未响应|连接被中断)/)
await assert.rejects(tool.execute({ action: 'models' }, exec), /控制端(未响应|连接被中断)/)
let toolGenerate = await tool.execute({ action: 'generate', prompt: 'a cat', steps: 4 }, exec)
assert.equal(toolGenerate.ok, true)
let deadWait = await tool.execute({ action: 'wait' }, exec)
assert.equal(deadWait.ok, false)
assert.match(deadWait.message, /控制端(未响应|连接被中断)/)
assert.doesNotMatch(deadWait.message, /fetch failed/)

// T8 Nightmare 参数覆盖：mock 8820，验证便捷字段/overrides/node_overrides/graph 透传与命中报告
const nmConfigPath = new URL('./nightmare.json', import.meta.url)
const nmConfigBackup = await readFile(nmConfigPath, 'utf8').catch(() => null)
let nmLastGraph = null
let nmRunResults = []
const nmRecipe = { id: 'txt2img', nodes: [
  { id: 'p1', type: 'core.prompt', params: { prompt: 'default', negative: '' } },
  { id: 's1', type: 'core.sampler', params: { steps: 20, cfg_scale: 7.5, seed: -1, scheduler: 'dpm' } },
  { id: 'l1', type: 'core.latent', params: { width: 1024, height: 1024, batch_size: 1 } }
] }
const nmServer = createServer((req, res) => {
  const send = body => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
  if (req.url === '/info') return send({ app: 'nightmare', version: '1.0', busy: false })
  if (req.url === '/models') return send({ models: [{ id: 'illustrious_xl_swap', name: 'Illustrious XL Swap' }] })
  if (req.url === '/flows') return send({ recipes: [{ id: 'txt2img', label: 'Text to image' }] })
  if (req.url === '/flows/txt2img') return send(nmRecipe)
  if (req.url === '/run') { let raw = ''; req.on('data', c => { raw += c }); req.on('end', () => { nmLastGraph = JSON.parse(raw).graph; send({ run: 'r1', ms: 5, results: nmRunResults }) }); return }
  if (req.url === '/results/r1/output.png') { res.writeHead(200, { 'content-type': 'image/png' }); return res.end(Buffer.from(PNG, 'base64')) }
  if (req.url === '/cancel') return send({ cancelled: false })
  res.writeHead(404); res.end()
})
await new Promise(resolve => nmServer.listen(0, '127.0.0.1', resolve))
const NM_HOST = `127.0.0.1:${nmServer.address().port}`
try {
  const conn = await nmTool.execute({ action: 'connect', host: NM_HOST, token: 'test-token' }, exec)
  assert.equal(conn.ok, true, JSON.stringify(conn))
  const recipe = await nmTool.execute({ action: 'recipe', flow: 'txt2img' }, exec)
  assert.equal(recipe.ok, true)
  assert.equal(recipe.nodes.length, 3)
  let r = await nmTool.execute({ action: 'run', flow: 'txt2img', prompt: 'a cat', steps: 28, cfg: 6, seed: 12345, width: 832, height: 1216, batch: 2, overrides: { scheduler: 'karras' }, node_overrides: [{ node: 's1', params: { extra_key: 1 } }] }, exec)
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.match(r.message, /覆盖/)
  const samplerNode = nmLastGraph.nodes.find(n => n.id === 's1')
  assert.equal(samplerNode.params.steps, 28)
  assert.equal(samplerNode.params.cfg_scale, 6)
  assert.equal(samplerNode.params.seed, 12345)
  assert.equal(samplerNode.params.scheduler, 'karras')
  assert.equal(samplerNode.params.extra_key, 1)
  const latentNode = nmLastGraph.nodes.find(n => n.id === 'l1')
  assert.equal(latentNode.params.width, 832)
  assert.equal(latentNode.params.height, 1216)
  assert.equal(latentNode.params.batch_size, 2)
  assert.equal(nmLastGraph.nodes.find(n => n.id === 'p1').params.prompt, 'a cat')
  r = await nmTool.execute({ action: 'run', flow: 'txt2img', denoise: 0.6 }, exec)
  assert.equal(r.ok, true)
  assert.match(r.message, /未命中 denoise/)
  r = await nmTool.execute({ action: 'run', graph: { format: 2, id: 'custom', nodes: [{ id: 'x', type: 'core.prompt', params: { prompt: 'old', negative: '' } }] }, prompt: 'new' }, exec)
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(nmLastGraph.id, 'custom')
  assert.equal(nmLastGraph.nodes[0].params.prompt, 'new')
  assert.match(nmPanel.actions['nm-run']({}, { value: { steps: 999 } }).toast, /steps/)
  assert.match(nmPanel.actions['nm-run']({}, { value: { cfg: 99 } }).toast, /cfg/)
  assert.match(nmPanel.actions['nm-run']({}, { value: { graph: { nodes: 'x' } } }).toast, /graph/)
  // App 内部路径结果：经 API 取回并落盘；取不回时如实报告
  nmRunResults = [{ path: '/results/r1/output.png' }]
  r = await nmTool.execute({ action: 'run', flow: 'txt2img', prompt: 'a cat' }, exec)
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.match(r.image_path, /Nightmare\/nightmare-r1\.png$/)
  assert.match(r.message, /输出已保存/)
  await unlink(r.image_path)
  nmRunResults = [{ path: '/results/missing/output.png' }]
  r = await nmTool.execute({ action: 'run', flow: 'txt2img' }, exec)
  assert.equal(r.ok, true)
  assert.match(r.message, /输出在 App 内/)
  nmRunResults = []
} finally {
  await new Promise(resolve => nmServer.close(resolve))
  if (nmConfigBackup !== null) await writeFile(nmConfigPath, nmConfigBackup)
  else await unlink(nmConfigPath).catch(() => {})
}
console.log('PASS: endpoint, SSE 分片, 错误翻译（含 AggregateError）, 双端口 mock 生成, 预检延迟启动, 不可达文案, 后端错误事件, HTTP 错误体, 面板轮询同步, 连接中断重试, 控制端不可达文案, 参数校验文案, 面板注册与空闲守卫, 提示词手册 reference 查询, Nightmare 参数覆盖与 graph 透传')
if (process.argv.includes('--live')) {
  const base = 'http://127.0.0.1:8808'
  const info = await api(base, '/info'), status = await api(base, '/status'), models = await api(base, '/models')
  assert.equal(info.app, 'localdream')
  console.log('LIVE read-only:', JSON.stringify({ app: info.app, version: info.version, state: status.state, modelCount: models.models.length }))
}
