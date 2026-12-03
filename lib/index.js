import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { connect as netConnect } from 'node:net'
export const name = 'local-localdream'
const configFile = fileURLToPath(new URL('../connection.json', import.meta.url))
const handbookFile = fileURLToPath(new URL('../reference/sd-prompt-handbook.md', import.meta.url))
let handbookPromise = null
function loadHandbook() {
  handbookPromise ??= readFile(handbookFile, 'utf8').then(text => {
    const sections = []
    for (const chunk of text.split(/^## /m).slice(1)) {
      const nl = chunk.indexOf('\n')
      sections.push({ title: chunk.slice(0, nl).trim(), lines: chunk.slice(nl + 1).split('\n').map(x => x.trim()).filter(Boolean) })
    }
    if (!sections.length) throw Error('提示词手册为空')
    return sections
  }).catch(e => { handbookPromise = null; throw e })
  return handbookPromise
}
// SD 提示词手册查询：无参列目录；section 取整节；query 搜中英文关键词。
// 手册文件需自备（版权原因不随仓库分发），见 reference/README.md。
async function reference(args) {
  let sections
  try { sections = await loadHandbook() } catch (e) {
    if (e?.code === 'ENOENT') return { ok: false, message: '提示词手册未安装：请把自备的 SD 提示词手册（Markdown，## 分节）放到插件目录 reference/sd-prompt-handbook.md，然后重启引擎。详见 reference/README.md。' }
    return { ok: false, message: `提示词手册读取失败：${e?.message || e}` }
  }
  const norm = s => String(s || '').toLowerCase().replace(/\s+/g, '')
  const section = String(args.section || '').trim(), query = String(args.query || '').trim()
  if (!section && !query) return { ok: true, reference: { title: 'SD 提示词参考册', usage: 'section 取整节（编号如 1.1 或关键词如 头发）；query 搜中英文关键词；两者可同用', sections: sections.map(s => ({ title: s.title, entries: s.lines.length })) } }
  let picked = sections
  if (section) {
    const n = norm(section)
    picked = sections.filter(s => norm(s.title).includes(n))
    if (!picked.length) return { ok: false, message: `手册里没有「${section.slice(0, 40)}」章节，reference 不带参数可看目录`, reference: { sections: sections.map(s => s.title) } }
    if (picked.length > 1 && !query) return { ok: true, reference: { title: `「${section.slice(0, 40)}」匹配到 ${picked.length} 个章节，请写得更具体或加 query`, sections: picked.map(s => ({ title: s.title, entries: s.lines.length })) } }
  }
  if (query) {
    const n = query.toLowerCase(), matches = []
    for (const s of picked) for (const line of s.lines) if (line.toLowerCase().includes(n)) matches.push({ section: s.title, entry: line })
    return { ok: true, reference: { query, total: matches.length, matches: matches.slice(0, 60), note: matches.length > 60 ? '只列出前 60 条，请换更具体的关键词' : undefined } }
  }
  const s = picked[0], entries = []
  let size = 0, truncated = false
  for (const line of s.lines) { if (size + line.length > 20000) { truncated = true; break } entries.push(line); size += line.length + 1 }
  return { ok: true, reference: { section: s.title, entries, truncated: truncated || undefined } }
}
const outputDir = '/sdcard/Download/DSH-Go/LocalDream'
const nmConfigFile = fileURLToPath(new URL('../nightmare.json', import.meta.url))
const nmOutputDir = '/sdcard/Download/DSH-Go/Nightmare'
const blank = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const bind = key => ({ $: `data.${key}` })
const GENERATE_PORT = Number(process.env.LOCALDREAM_GENERATE_PORT) || 8081
const PREFLIGHT_MS = Number(process.env.LOCALDREAM_PREFLIGHT_MS) || 60000
const POLL_MS = Number(process.env.LOCALDREAM_POLL_MS) || 15000
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function causeCode(error) {
  const seen = new Set(), queue = [error, error?.cause]
  while (queue.length) {
    const current = queue.shift()
    if (!current || typeof current !== 'object' || seen.has(current)) continue
    seen.add(current)
    if (typeof current.code === 'string' && current.code) return current.code
    if (typeof current.errno === 'string' && current.errno) return current.errno
    if (Array.isArray(current.errors)) queue.push(...current.errors)
    if (current.cause) queue.push(current.cause)
  }
  return ''
}
export function failureText(error, { aborted = false, timeoutMs = PREFLIGHT_MS, port = GENERATE_PORT, host = '', role = 'generate' } = {}) {
  if (aborted || error?.name === 'AbortError') return '已取消'
  const code = causeCode(error), where = `${host || '本机'}:${port}`, control = role === 'control'
  if (error?.name === 'TimeoutError' || code === 'ETIMEDOUT') return `等待后端响应超过 ${Math.round(timeoutMs / 1000)} 秒（${where}）${control ? '' : '，请确认模型已加载后重试'}`
  if (code === 'ECONNREFUSED') return control
    ? `控制端未响应（${where}）：请打开 Local Dream 并确认受控模式已开启`
    : `推理服务未就绪（${where}）：请在 Local Dream 中确认模型已加载`
  const dropped = ['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED'].includes(code) || /terminated|other side closed|socket hang up/i.test(String(error?.message || ''))
  if (dropped) return control ? `控制端连接被中断（${where}）：请确认 Local Dream 仍在运行` : '推理服务连接被中断（模型可能正在卸载或后端关闭），请重试'
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return `地址解析失败（${host || where}）`
  const text = String(error?.message || '').trim()
  return text && !/^fetch failed$/i.test(text) ? text.slice(0, 160) : `访问 ${where} 失败，请确认 Local Dream 正在运行`
}
function probePort(host, port, timeoutMs = 700) {
  return new Promise(resolve => {
    const socket = netConnect({ host, port })
    let settled = false
    const finish = ok => { if (settled) return; settled = true; socket.destroy(); resolve(ok) }
    socket.setTimeout(timeoutMs, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}
async function waitPort(host, port, timeoutMs, signal, onWait) {
  const start = Date.now(), deadline = start + timeoutMs
  while (true) {
    signal?.throwIfAborted()
    if (await probePort(host, port)) return true
    if (Date.now() >= deadline) return false
    onWait?.(Date.now() - start)
    await sleep(400)
  }
}
export function endpoint(value) {
  const u = new URL(String(value || '127.0.0.1:8808').includes('://') ? value : `http://${value || '127.0.0.1:8808'}`)
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash || u.pathname !== '/') throw Error('请填写主机地址，例如 127.0.0.1:8808')
  if (!u.port) u.port = '8808'
  return u.origin
}
export async function api(base, path, body, signal) {
  const res = await fetch(base + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]) })
  if (!res.ok) {
    let detail = ''
    try {
      const text = await res.text()
      try {
        const parsed = JSON.parse(text)
        detail = String(parsed.message || parsed.error || '').trim()
      } catch { detail = text.trim() }
    } catch {}
    throw Error(`接口返回 ${res.status}${detail ? `：${detail.slice(0, 120)}` : ''}`)
  }
  return res.json()
}
export async function readEvents(response, onEvent) {
  if (!response.ok) throw Error(`生成接口返回 ${response.status}`)
  if (!response.headers.get('content-type')?.includes('text/event-stream')) throw Error('生成接口未返回事件流')
  const reader = response.body.getReader(), decoder = new TextDecoder()
  let pending = '', completed = false
  try {
    while (true) {
      const { value, done } = await reader.read()
      pending = (pending + decoder.decode(value, { stream: !done })).replace(/\r\n/g, '\n')
      if (pending.length > 32 * 1024 * 1024) throw Error('生成结果超过大小限制')
      let index
      while ((index = pending.indexOf('\n\n')) >= 0) {
        const block = pending.slice(0, index); pending = pending.slice(index + 2)
        const text = block.split('\n').filter(x => x.startsWith('data:')).map(x => x.slice(5).trimStart()).join('\n')
        if (!text) continue
        const event = JSON.parse(text)
        if (event.type === 'error') throw Error(String(event.message || '生成失败'))
        await onEvent(event)
        if (event.type === 'complete') { completed = true; return }
      }
      if (done) break
    }
    if (!completed) throw Error('连接结束，未收到完整图片')
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
}
export function apply(ctx) {
  ctx.inject(['dshGo'], ctx => {
    let base = 'http://127.0.0.1:8808', connected = false, job = null, jobPromise = null, controlBusy = false, disposed = false
    let state = { host: base, connection: '尚未连接', status: '未连接', models: [{ label: 'Anything V5.0', value: 'anythingv5' }], model: 'anythingv5', size: '512', prompt: 'masterpiece, best quality, a cute cat sitting under cherry blossoms, soft sunlight', negative: 'lowres, blurry, worst quality', steps: 20, cfg: 7, seed: -1, progress: 0, total: 20, detail: '先连接，再选择并加载模型；生成前会自动等待推理服务冷启动，最多 60 秒。', result: '尚未生成', path: '', preview: blank, last_error: '' }
    const listeners = new Set(), strips = new Set()
    let pollTimer = null
    function startPoll() { if (pollTimer) return; pollTimer = setInterval(() => { if (connected && !job && !controlBusy && !disposed) status().catch(() => {}) }, POLL_MS); pollTimer.unref?.() }
    function stopPoll() { if (pollTimer && !listeners.size) { clearInterval(pollTimer); pollTimer = null } }
    function update(patch) {
      Object.assign(state, patch)
      if (disposed) return
      for (const emit of listeners) emit({ ...state })
      for (const emit of strips) emit({ text: `画室 · ${state.status}`.slice(0, 24), icon: 'image' })
    }
    // Opening a panel never loads a model or starts network polling.
    readFile(configFile, 'utf8').then(text => { const c = JSON.parse(text); if (!connected && !job && !controlBusy) { base = endpoint(c.host); update({ host: base }) } }).catch(() => {})
    async function status(signal) {
      const s = await api(base, '/status', undefined, signal)
      const names = { idle: '未加载', starting: '加载中', running: '就绪', error: '加载失败' }
      const hint = s.state === 'starting' ? ' · 正在加载，稍后刷新' : s.state === 'idle' && state.model ? ' · 模型已被卸载，生成前请重新加载' : ''
      update({ status: job ? '生成中' : names[s.state] || s.state, detail: `${s.serving_model_id || '无模型'}${s.width ? ` · ${s.width}×${s.height}` : ''}${s.message ? ` · ${s.message}` : ''}${hint}` })
      return s
    }
    function slow(label, task) {
      if (controlBusy || job) return { toast: '有任务进行中，请先等待或取消' }
      controlBusy = true
      return { pending: { label, timeoutMs: 60000 }, result: async signal => {
        try { return await task(signal) || { toast: '操作完成' } }
        catch (e) { const text = failureText(e, { aborted: e.name === 'AbortError', role: 'control', host: new URL(base).hostname, port: Number(new URL(base).port) || 8808 }); update({ status: '连接或操作失败', detail: text.slice(0, 160) }); return { toast: '操作未完成，请查看面板说明' } }
        finally { controlBusy = false }
      } }
    }
    const values = event => event.value?.values || event.value?.args || event.value || {}
    const act = (id, fields) => ({ id, args: Object.fromEntries(fields.map(k => [k, bind(k)])) })
    const field = (type, label, key, more = {}) => ({ type, label, bind: `data.${key}`, ...more })
    // 「本地画室」胶囊改为清单里的静态 insert 效果（点按填入提示词，App 不再回调）。
    // 面板入口：加号面板「本地画室」工具、状态条、对话详情页「插件」页签。
    ctx.dshGo.strip('dream-status', (_scope, emit) => { strips.add(emit); emit({ text: `画室 · ${state.status}`, icon: 'image' }); return () => strips.delete(emit) })
    const panel = {
      view: () => ({ v: 2, type: 'stack', title: 'Local Dream 画室', accent: 'teal', children: [
        { type: 'metric', label: '后端状态', value: bind('status'), caption: bind('connection') },
        { type: 'form', submit: act('connect', ['host']), submitLabel: '连接／刷新模型', children: [field('textField', '控制端地址', 'host', { maxLength: 160, placeholder: '127.0.0.1:8808' })] },
        { type: 'text', text: bind('detail'), tone: 'muted' },
        { type: 'form', submit: act('load', ['model', 'size']), submitLabel: '加载所选模型', children: [
          field('select', '模型', 'model', { options: state.models.length ? state.models : [{ label: '暂无可用模型', value: 'none' }] }),
          field('select', '分辨率', 'size', { options: [{ label: '512 × 512', value: '512' }, { label: '768 × 768', value: '768' }, { label: '1024 × 1024', value: '1024' }] })
        ] },
        { type: 'actions', items: [{ label: '刷新状态', action: 'refresh', icon: 'refresh' }, { label: '卸载模型', action: 'stop', icon: 'stop' }] },
        { type: 'form', submit: act('generate', ['prompt', 'negative', 'steps', 'cfg', 'seed']), submitLabel: '生成图片', children: [
          field('textField', '正向提示词', 'prompt', { multiline: true, maxLines: 5, maxLength: 160, required: true }),
          field('textField', '负向提示词', 'negative', { multiline: true, maxLines: 3, maxLength: 60 }),
          field('number', '步数', 'steps', { min: 1, max: 50 }),
          field('number', '引导系数 CFG', 'cfg', { min: 1, max: 20 }),
          field('number', '随机种子（-1 随机）', 'seed', { min: -1, max: 2147483647 })
        ] },
        { type: 'progress', value: bind('progress'), max: bind('total'), label: '生成进度', caption: bind('result') },
        { type: 'actions', items: [{ label: '取消生成', action: 'cancel', icon: 'stop' }, { label: '复制图片路径', action: 'copy-path', icon: 'copy' }, { label: '贴图到输入框', action: 'insert-image', icon: 'image' }] },
        { type: 'text', text: bind('path'), tone: 'muted' },
        { type: 'image', src: bind('preview'), alt: '生成预览', aspect: 1 },
        { type: 'text', text: '图片保存到下载目录 DSH-Go/LocalDream。大图以文件保存；面板仅内嵌小于 64 KiB 的预览。', tone: 'muted' },
        { type: 'text', text: '提示词手册：将自备手册放到 reference/sd-prompt-handbook.md 后，AI 出图前可用 reference 动作按章节或关键词查阅选标签。', tone: 'muted' }
      ] }),
      data: (_scope, emit) => { listeners.add(emit); emit({ ...state }); startPoll(); return () => { listeners.delete(emit); stopPoll() } },
      actions: {
        connect: (_scope, event) => slow('连接 Local Dream', async signal => {
          const candidate = endpoint(values(event).host || state.host)
          const info = await api(candidate, '/info', undefined, signal)
          if (info.app !== 'localdream' || info.protocol !== 1) throw Error('目标不是兼容的 Local Dream 控制端')
          const catalog = await api(candidate, '/models', undefined, signal)
          base = candidate; connected = true
          const models = (catalog.models || []).slice(0, 24).map(m => ({ label: String(m.name).slice(0, 100), value: String(m.id).slice(0, 100) }))
          update({ host: base, connection: `${info.device} · v${info.version}`, models, model: models.some(m => m.value === state.model) ? state.model : models[0]?.value || '' })
          await status(signal)
          await writeFile(configFile, JSON.stringify({ host: base }))
          return { toast: '已连接；点刷新状态更新模型选项' }
        }),
        refresh: () => {
          if (!controlBusy && !job) status().catch(e => update({ status: '连接失败', detail: failureText(e, { role: 'control', host: new URL(base).hostname, port: Number(new URL(base).port) || 8808 }).slice(0, 160) }))
          return { refresh: true }
        },
        load: (_scope, event) => slow('正在加载模型', async signal => {
          if (!connected) throw Error('请先点击连接')
          const v = values(event), model = String(v.model || state.model), size = Number(v.size || state.size)
          if (!state.models.some(m => m.value === model) || ![512, 768, 1024].includes(size)) throw Error('请选择列表中的模型和分辨率')
          await api(base, '/select', { model_id: model, width: size, height: size }, signal)
          update({ model, size: String(size), status: '加载中', detail: '加载请求已提交；点击刷新状态确认就绪。' })
          await status(signal)
        }),
        stop: () => slow('卸载模型', async signal => {
          const s = await api(base, '/status', undefined, signal)
          if (s.serving_model_id) await api(base, '/stop', { model_id: s.serving_model_id }, signal)
          await status(signal)
        }),
        generate: (_scope, event) => {
          if (job || controlBusy) return { toast: '有任务进行中，请稍候' }
          if (!connected) return { toast: '请先连接并加载模型' }
          const v = values(event), prompt = String(v.prompt ?? state.prompt).trim(), negative = String(v.negative ?? state.negative)
          const steps = Number(v.steps ?? state.steps), cfg = Number(v.cfg ?? state.cfg), seed = Number(v.seed ?? state.seed)
          const bad = !prompt ? '提示词不能为空'
            : prompt.length > 160 ? `提示词过长：最多 160 字，当前 ${prompt.length} 字`
            : negative.length > 60 ? `负面提示词过长：最多 60 字，当前 ${negative.length} 字`
            : !Number.isInteger(steps) || steps < 1 || steps > 50 ? '步数需为 1–50 的整数'
            : !Number.isFinite(cfg) || cfg < 1 || cfg > 20 ? 'CFG 需为 1–20'
            : !Number.isInteger(seed) || seed < -1 || seed > 2147483647 ? '种子需为 -1（随机）或 0–2147483647 的整数'
            : ''
          if (bad) return { toast: bad }
          const controller = new AbortController(); job = controller
          update({ prompt, negative, steps, cfg, seed, jobId: randomUUID(), path: '', preview: blank, status: '生成中', progress: 0, total: steps, result: '正在检查模型状态…', last_error: '' })
          const host = new URL(base).hostname
          const timeout = setTimeout(() => controller.abort(), 10 * 60 * 1000)
          jobPromise = (async () => {
            let failure = '', sawProgress = false, phase = 'control'
            const connectionCodes = ['ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED']
            const controlPort = Number(new URL(base).port) || 8808
            try {
              const s = await status(controller.signal)
              if (s.state !== 'running' || !s.serving_model_id) throw Error('模型尚未就绪：请先加载模型并刷新状态')
              phase = 'generate'
              update({ result: '等待推理服务…' })
              let announced = 0
              const ready = await waitPort(host, GENERATE_PORT, PREFLIGHT_MS, controller.signal, elapsed => {
                if (elapsed - announced < 3000) return
                announced = elapsed
                update({ result: `等待推理服务…已等 ${Math.round(elapsed / 1000)} 秒（模型冷启动约 20 秒）` })
              })
              if (!ready) {
                const refused = Error('')
                refused.code = 'ECONNREFUSED'
                throw refused
              }
              const url = new URL(base); url.port = String(GENERATE_PORT)
              const request = { prompt, negative_prompt: negative, steps, cfg, scheduler: 'dpm', seed: seed < 0 ? Math.floor(Math.random() * 2147483647) : seed, width: s.width || 512, height: s.height || 512, output_format: 'png', show_diffusion_process: false }
              const post = () => fetch(url.origin + '/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request), signal: controller.signal })
              let response
              try { response = await post() }
              catch (e) {
                if (sawProgress || !connectionCodes.includes(causeCode(e))) throw e
                await sleep(600)
                response = await post()
              }
              await readEvents(response, async e => {
                if (e.type === 'progress') { sawProgress = true; update({ progress: e.step || 0, total: e.total_steps || steps, result: `采样 ${e.step}/${e.total_steps}` }) }
                if (e.type === 'complete') {
                  const bytes = Buffer.from(String(e.image || ''), 'base64')
                  if (!bytes.length || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw Error('收到的图片格式有误')
                  await mkdir(outputDir, { recursive: true })
                  const path = join(outputDir, `dream-${Date.now()}-${request.seed}.png`)
                  await writeFile(path, bytes, { flag: 'wx' })
                  const preview = `data:image/png;base64,${bytes.toString('base64')}`
                  update({ path, preview: Buffer.byteLength(preview) <= 64000 ? preview : blank, progress: state.total, status: '就绪', result: `已保存 ${e.width}×${e.height} · 后端报告 ${((e.generation_time_ms || 0) / 1000).toFixed(2)} 秒 · 种子 ${request.seed}`, last_error: '' })
                }
              })
            } catch (e) { failure = failureText(e, { aborted: controller.signal.aborted, timeoutMs: phase === 'control' ? 8000 : PREFLIGHT_MS, port: phase === 'control' ? controlPort : GENERATE_PORT, host, role: phase }) }
            finally {
              clearTimeout(timeout)
              if (job === controller) {
                job = null
                if (failure) {
                  const synced = await status().then(() => true).catch(() => false)
                  update(synced ? { result: `生成失败：${failure}`, last_error: failure } : { status: '连接失败', detail: failure, result: `生成失败：${failure}`, last_error: failure })
                }
              }
            }
          })()
          return { toast: '生成已启动，进度在面板显示' }
        },
        cancel: () => { if (!job) return { toast: '当前没有生成任务' }; job.abort(); return { toast: '正在取消生成' } },
        'copy-path': () => state.path ? { copy: state.path, toast: '图片路径已复制' } : { toast: '还没有生成图片' },
        'insert-image': () => state.path ? { insert: `![Local Dream](<${state.path}>)` } : { toast: '还没有生成图片' }
      }
    }
    ctx.dshGo.panel('dream-panel', panel)
    const snapshot = () => ({ host: base, generate_port: GENERATE_PORT, connected, busy: Boolean(job || controlBusy), status: state.status, detail: state.detail, last_error: state.last_error || null, models: state.models, selected_model: state.model, generation: { job_id: state.jobId || null, active: Boolean(job), step: state.progress, total_steps: state.total, result: state.result, image_path: state.path || null } })
    ctx.inject(['tools'], toolCtx => {
      // ToolDefinition uses the registry's public JSON Schema contract directly.
      toolCtx.tools.register({
        name: 'localdream_control',
        description: '直接控制本地画室插件，与手机面板共享连接、模型和进度。action: connect 连接（默认本机8808并读取模型）；models/status 只读查询；load 加载指定model_id和size；generate 启动出图（先连接并确保模型running，返回job_id）；wait 等待指定job_id完成并返回image_path，无需循环查询；job 查询任务；cancel 取消；stop 卸载模型；reference 查SD提示词手册（手册需自备，放 reference/sd-prompt-handbook.md，见 reference/README.md；中→英标签对照，离线可用，无需连接）：无参列章节目录，section 取整节（如 1.1 或 头发），query 搜中英文关键词，写prompt前先查它选标签，负向提示词可参考 Neg 节。生成不会自动加载模型，stop前先cancel并wait。工具不会自动发送聊天消息。出图后可用read_image查看并在回复中展示image_path。',
        parameters: { type: 'object', properties: {
          action: { type: 'string', enum: ['connect', 'models', 'status', 'load', 'generate', 'wait', 'job', 'cancel', 'stop', 'reference'] },
          section: { type: 'string', description: 'reference使用：章节编号或关键词，如 1.1、头发、光线属性、Neg' },
          query: { type: 'string', description: 'reference使用：搜索手册词条的中英文关键词，如 ahoge、刘海' },
          host: { type: 'string', description: '仅connect使用，例如127.0.0.1:8808' },
          model_id: { type: 'string', description: 'load使用，来自models列表' },
          size: { type: 'integer', enum: [512, 768, 1024] },
          prompt: { type: 'string', maxLength: 160 }, negative_prompt: { type: 'string', maxLength: 60 },
          steps: { type: 'integer', minimum: 1, maximum: 50 }, cfg: { type: 'number', minimum: 1, maximum: 20 },
          seed: { type: 'integer', minimum: -1, maximum: 2147483647 },
          job_id: { type: 'string', description: 'wait/job/cancel使用，防止误操作其他任务' }
        }, required: ['action'], additionalProperties: false },
        timeoutMs: 610000,
        isConcurrencySafe: () => false,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          presentationMeta: (_args, value) => ({ 'dsh-go/view': value.reference ? { type: 'stack', title: 'SD 提示词手册', children: [
            { type: 'metric', label: (value.reference.section || (value.reference.query ? `搜索 ${value.reference.query}` : '章节目录')).slice(0, 24), value: value.reference.entries ? `${value.reference.entries.length} 条` : value.reference.matches ? `${value.reference.matches.length}/${value.reference.total} 条` : `${value.reference.sections?.length || 0} 节`, caption: value.message || value.reference.note || '' }
          ] } : { type: 'stack', title: '本地画室', children: [
            { type: 'metric', label: '状态', value: value.status || '未知', caption: value.message || value.detail || '' },
            { type: 'text', text: value.last_error || value.generation?.image_path || value.generation?.result || '' }
          ] } })
        },
        async execute(args, exec) {
          const signal = exec.signal
          try {
          signal?.throwIfAborted()
          const action = args.action
          if (!['connect', 'models', 'status', 'load', 'generate', 'wait', 'job', 'cancel', 'stop', 'reference'].includes(action)) throw Error('未知画室操作')
          if (action === 'reference') return await reference(args)
          if (['wait', 'job', 'cancel'].includes(action) && args.job_id && args.job_id !== state.jobId) return { ok: false, message: '任务编号不匹配', ...snapshot() }
          if (action === 'job') return { ok: true, ...snapshot() }
          if (action === 'wait') {
            if (!jobPromise) return { ok: false, message: state.last_error || '尚未启动生成任务', ...snapshot() }
            const current = job, pending = jobPromise
            const abort = () => current?.abort()
            signal?.addEventListener('abort', abort, { once: true })
            try { signal?.throwIfAborted(); await pending; signal?.throwIfAborted() }
            finally { signal?.removeEventListener('abort', abort); if (jobPromise === pending) jobPromise = null }
            return { ok: Boolean(state.path), message: state.last_error || state.result, ...snapshot() }
          }
          if (action === 'models' || action === 'status') {
            const backend = await status(signal)
            if (action === 'models') {
              const catalog = await api(base, '/models', undefined, signal)
              return { ok: true, ...snapshot(), backend, catalog }
            }
            return { ok: true, ...snapshot(), backend }
          }
          if (action === 'generate' && !args.prompt?.trim()) return { ok: false, message: 'generate需要prompt', ...snapshot() }
          const input = action === 'connect' ? { host: args.host || state.host }
            : action === 'load' ? { model: args.model_id || state.model, size: args.size || state.size }
            : action === 'generate' ? { prompt: args.prompt, negative: args.negative_prompt ?? state.negative, steps: args.steps ?? state.steps, cfg: args.cfg ?? state.cfg, seed: args.seed ?? state.seed } : {}
          const before = state.jobId
          const effect = panel.actions[action]({}, { value: input })
          if (effect.pending) {
            const result = await effect.result(signal || new AbortController().signal)
            return { ok: state.status !== '连接或操作失败', message: result.toast, ...snapshot() }
          }
          return { ok: action === 'generate' ? Boolean(job) && state.jobId !== before : action === 'cancel', message: effect.toast, ...snapshot() }
          } catch (e) {
            if (signal?.aborted) throw e
            const url = new URL(base)
            throw Error(failureText(e, { timeoutMs: 8000, host: url.hostname, port: Number(url.port) || 8808, role: 'control' }))
          }
        }
      })
    })
    // ===== Nightmare 画室：独立 App，局域网 API 默认 8820，Bearer 令牌鉴权，与本地画室入口分开 =====
    let nmBase = 'http://127.0.0.1:8820', nmToken = '', nmConnected = false, nmJob = null, nmJobPromise = null, nmBusy = false
    let nm = { host: nmBase, tokenInput: '', tokenSet: false, connection: '未连接', status: '未连接', detail: '填地址与令牌后连接。令牌只存本机 nightmare.json，界面不回显。', models: [], flows: [], flow: 'txt2img', prompt: '', negative: '', result: '尚未运行', path: '', preview: blank, last_error: '' }
    const nmListeners = new Set()
    let nmPollTimer = null
    function nmUpdate(patch) { Object.assign(nm, patch); if (disposed) return; for (const emit of nmListeners) emit({ ...nm, tokenInput: '' }) }
    function nmStartPoll() { if (nmPollTimer) return; nmPollTimer = setInterval(() => { if (nmConnected && !nmJob && !nmBusy && !disposed) nmApi('/info', undefined, undefined, 5000).then(info => nmUpdate({ status: info.busy ? '运行中' : '空闲' })).catch(() => {}) }, POLL_MS); nmPollTimer.unref?.() }
    function nmStopPoll() { if (nmPollTimer && !nmListeners.size) { clearInterval(nmPollTimer); nmPollTimer = null } }
    function nmEndpoint(value) {
      const raw = String(value || '127.0.0.1:8820')
      const u = new URL(raw.includes('://') ? raw : `http://${raw}`)
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash || u.pathname !== '/') throw Error('请填写主机地址，例如 127.0.0.1:8820')
      if (!u.port) u.port = '8820'
      return u.origin
    }
    readFile(nmConfigFile, 'utf8').then(text => { const c = JSON.parse(text); if (!nmConnected && !nmJob) { nmBase = nmEndpoint(c.host); nmToken = String(c.token || ''); nmUpdate({ host: nmBase, tokenSet: Boolean(nmToken) }) } }).catch(() => {})
    async function nmApi(path, body, signal, timeoutMs = 8000) {
      const res = await fetch(nmBase + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'Content-Type': 'application/json', ...(nmToken ? { Authorization: `Bearer ${nmToken}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]) })
      if (res.status === 401) throw Error('令牌无效或已更换（401）：请在面板重新粘贴令牌')
      if (!res.ok) {
        let detail = ''
        try { const text = await res.text(); try { const parsed = JSON.parse(text); detail = String(parsed.error || parsed.message || '').trim() } catch { detail = text.trim() } } catch {}
        throw Error(`接口返回 ${res.status}${detail ? `: ${detail.slice(0, 120)}` : ''}`)
      }
      return res.json()
    }
    function nmFailure(e) {
      if (e?.name === 'AbortError') return '已取消'
      if (e?.name === 'TimeoutError') return '等待 Nightmare 响应超时'
      const code = causeCode(e)
      if (code === 'ECONNREFUSED') return `Nightmare 无响应（${nmBase}）：请确认 App 已打开并开启局域网监听`
      const text = String(e?.message || '').trim()
      return text && !/^fetch failed$/i.test(text) ? text.slice(0, 160) : `访问 ${nmBase} 失败，请确认 Nightmare 正在运行`
    }
    function nmSlow(label, task) {
      if (nmJob || nmBusy) return { toast: '有任务正在进行，请先等待或取消' }
      nmBusy = true
      return { pending: { label, timeoutMs: 60000 }, result: async signal => {
        try { return await task(signal) || { toast: '操作完成' } }
        catch (e) { const text = nmFailure(e); nmUpdate({ status: '连接或操作失败', detail: text, last_error: text }); return { toast: '操作未完成，见面板说明' } }
        finally { nmBusy = false }
      } }
    }
    function nmFindImages(value, out = []) {
      if (out.length >= 4) return out
      if (typeof value === 'string') {
        const s = value.trim()
        if (s.startsWith('data:image/')) { const b = Buffer.from(s.slice(s.indexOf(',') + 1), 'base64'); if (b.length) out.push({ bytes: b }) }
        else if (/^https?:\/\/\S+\.(png|jpe?g|webp)(\?|$)/i.test(s)) out.push({ url: s })
        else if (s.startsWith('/') && /\.(png|jpe?g|webp)$/i.test(s)) out.push({ path: s })
        else if (s.length > 256 && /^[A-Za-z0-9+/=\s]+$/.test(s)) { const b = Buffer.from(s, 'base64'); const hex = b.subarray(0, 8).toString('hex'); if (hex.startsWith('89504e47') || hex.startsWith('ffd8ff') || b.subarray(0, 4).toString('ascii') === 'RIFF') out.push({ bytes: b }) }
      } else if (Array.isArray(value)) { for (const v of value) nmFindImages(v, out) }
      else if (value && typeof value === 'object') { for (const v of Object.values(value)) nmFindImages(v, out) }
      return out
    }
    // Nightmare 参数覆盖：便捷字段按别名命中节点 params；overrides 按键名通配；node_overrides 按 id/type/序号精确合并；graph 整体透传。
    const NM_PARAM_ALIASES = {
      steps: ['steps', 'num_inference_steps', 'num_steps'],
      cfg: ['cfg', 'cfg_scale', 'cfgscale', 'guidance_scale', 'guidance'],
      seed: ['seed'],
      width: ['width'],
      height: ['height'],
      denoise: ['denoise', 'denoising_strength', 'strength'],
      scheduler: ['scheduler'],
      sampler: ['sampler', 'sampler_name'],
      batch: ['batch', 'batch_size', 'batch_count']
    }
    function nmParseRunOpts(v) {
      const int = (x, lo, hi, name) => { if (x === undefined || x === null || x === '') return undefined; const n = Number(x); if (!Number.isInteger(n) || n < lo || n > hi) throw Error(`${name}需为${lo}–${hi}的整数`); return n }
      const num = (x, lo, hi, name) => { if (x === undefined || x === null || x === '') return undefined; const n = Number(x); if (!Number.isFinite(n) || n < lo || n > hi) throw Error(`${name}需在${lo}–${hi}`); return n }
      const str = (x, name) => { if (x === undefined || x === null || x === '') return undefined; const s = String(x).trim(); if (!s || s.length > 40) throw Error(`${name}为空或过长`); return s }
      const req = []
      const push = (key, value, aliases) => { if (value !== undefined) req.push({ key, value, aliases }) }
      push('steps', int(v.steps, 1, 150, 'steps'), NM_PARAM_ALIASES.steps)
      push('cfg', num(v.cfg, 0, 30, 'cfg'), NM_PARAM_ALIASES.cfg)
      push('seed', int(v.seed, -1, 2147483647, 'seed'), NM_PARAM_ALIASES.seed)
      push('width', int(v.width, 64, 4096, 'width'), NM_PARAM_ALIASES.width)
      push('height', int(v.height, 64, 4096, 'height'), NM_PARAM_ALIASES.height)
      push('denoise', num(v.denoise, 0, 1, 'denoise'), NM_PARAM_ALIASES.denoise)
      push('batch', int(v.batch, 1, 8, 'batch'), NM_PARAM_ALIASES.batch)
      push('scheduler', str(v.scheduler, 'scheduler'), NM_PARAM_ALIASES.scheduler)
      push('sampler', str(v.sampler, 'sampler'), NM_PARAM_ALIASES.sampler)
      if (v.overrides !== undefined && v.overrides !== null) {
        if (typeof v.overrides !== 'object' || Array.isArray(v.overrides)) throw Error('overrides需为对象')
        const entries = Object.entries(v.overrides)
        if (entries.length > 32) throw Error('overrides最多32项')
        for (const [k, value] of entries) { if (!k || k.length > 60) throw Error('overrides键为空或过长'); req.push({ key: k, value, aliases: [k.toLowerCase()] }) }
      }
      let nodeOverrides = []
      if (v.node_overrides !== undefined && v.node_overrides !== null) {
        if (!Array.isArray(v.node_overrides) || v.node_overrides.length > 16) throw Error('node_overrides需为≤16项数组')
        nodeOverrides = v.node_overrides.map(o => {
          if (!o || typeof o.node !== 'string' || !o.node || !o.params || typeof o.params !== 'object' || Array.isArray(o.params)) throw Error('node_overrides项需含node与params')
          return { node: o.node.slice(0, 60), params: o.params }
        })
      }
      let graph = null
      if (v.graph !== undefined && v.graph !== null) {
        if (typeof v.graph !== 'object' || Array.isArray(v.graph) || !Array.isArray(v.graph.nodes)) throw Error('graph需含nodes数组')
        graph = v.graph
      }
      return { req, nodeOverrides, graph }
    }
    function nmApplyParams(nodes, opts) {
      const applied = [], missed = []
      for (const { key, value, aliases } of opts.req) {
        let hits = 0
        for (const n of nodes) {
          if (!n || typeof n !== 'object' || !n.params || typeof n.params !== 'object') continue
          for (const pk of Object.keys(n.params)) if (aliases.includes(pk.toLowerCase())) { n.params[pk] = value; hits++ }
        }
        if (hits) applied.push(`${key}=${typeof value === 'object' ? '…' : value}×${hits}`)
        else missed.push(key)
      }
      for (const o of opts.nodeOverrides) {
        let hits = 0
        nodes.forEach((n, i) => {
          if (!n || typeof n !== 'object') return
          if (String(n.id) === o.node || String(n.type) === o.node || String(i) === o.node) { n.params = { ...(n.params || {}), ...o.params }; hits++ }
        })
        if (hits) applied.push(`node:${o.node}×${hits}`)
        else missed.push(`node:${o.node}`)
      }
      return { applied, missed }
    }
    const nmPanel = {
      view: () => ({ v: 2, type: 'stack', title: 'Nightmare 画室', accent: 'violet', children: [
        { type: 'metric', label: '后端状态', value: bind('status'), caption: bind('connection') },
        { type: 'form', submit: { id: 'nm-connect', args: { host: bind('host'), token: bind('tokenInput') } }, submitLabel: '连接／刷新', children: [
          field('textField', 'API 地址', 'host', { maxLength: 160, placeholder: '127.0.0.1:8820' }),
          field('textField', '令牌（留空沿用已存）', 'tokenInput', { maxLength: 128, placeholder: '粘贴 Bearer 令牌' })
        ] },
        { type: 'text', text: bind('detail'), tone: 'muted' },
        nm.models.length
          ? { type: 'text', text: `已装模型：${nm.models.map(m => String(m.name || m.id || m)).join(', ').slice(0, 120)}` }
          : { type: 'callout', text: '模型列表为空：请先在 Nightmare App 里安装模型，API 只负责跑工作流。', tone: 'warn' },
        { type: 'form', submit: { id: 'nm-run', args: { flow: bind('flow'), prompt: bind('prompt'), negative: bind('negative') } }, submitLabel: '运行工作流', children: [
          field('select', '工作流', 'flow', { options: nm.flows.length ? nm.flows : [{ label: '先连接以加载', value: 'txt2img' }] }),
          field('textField', '正向提示词（留空用配方默认）', 'prompt', { multiline: true, maxLines: 4, maxLength: 2000 }),
          field('textField', '负向提示词（可空）', 'negative', { multiline: true, maxLines: 2, maxLength: 1000 })
        ] },
        { type: 'actions', items: [{ label: '刷新状态', action: 'nm-refresh', icon: 'refresh' }, { label: '取消运行', action: 'nm-cancel', icon: 'stop' }] },
        { type: 'text', text: bind('result'), tone: 'muted' },
        { type: 'actions', items: [{ label: '复制输出路径', action: 'nm-copy-path', icon: 'copy' }, { label: '贴图到输入框', action: 'nm-insert-image', icon: 'image' }] },
        { type: 'text', text: bind('path'), tone: 'muted' },
        { type: 'image', src: bind('preview'), alt: '出图预览', aspect: 1 },
        { type: 'text', text: '输出保存在下载目录 DSH-Go/Nightmare。令牌只存本机配置文件，面板不回显。', tone: 'muted' }
      ] }),
      data: (_scope, emit) => { nmListeners.add(emit); emit({ ...nm, tokenInput: '' }); nmStartPoll(); return () => { nmListeners.delete(emit); nmStopPoll() } },
      actions: {
        'nm-connect': (_scope, event) => nmSlow('连接 Nightmare', async signal => {
          const v = values(event), candidate = nmEndpoint(v.host || nm.host), token = String(v.token || '').trim() || nmToken
          const probe = await fetch(candidate + '/info', { signal: AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]) })
          const info = await probe.json()
          if (info.app !== 'nightmare') throw Error('目标不是 Nightmare（/info 的 app 不是 nightmare）')
          nmBase = candidate; nmToken = token
          const catalog = await nmApi('/models', undefined, signal)
          const flows = await nmApi('/flows', undefined, signal)
          const list = (flows.recipes || []).slice(0, 30).map(r => ({ label: String(r.label || r.id).slice(0, 60), value: String(r.id).slice(0, 40) }))
          nmConnected = true
          nmUpdate({ host: nmBase, tokenSet: Boolean(nmToken), connection: `nightmare · v${info.version}`, status: info.busy ? '运行中' : '空闲', models: (catalog.models || []).slice(0, 24), flows: list, flow: list.some(f => f.value === nm.flow) ? nm.flow : list[0]?.value || '', detail: '已连接。选工作流运行；提示词留空用配方默认。', last_error: '' })
          await writeFile(nmConfigFile, JSON.stringify({ host: nmBase, token: nmToken }))
          return { toast: '已连接 Nightmare', refresh: true }
        }),
        'nm-refresh': () => nmSlow('刷新 Nightmare', async signal => {
          const info = await nmApi('/info', undefined, signal)
          const catalog = await nmApi('/models', undefined, signal)
          const flows = await nmApi('/flows', undefined, signal)
          const list = (flows.recipes || []).slice(0, 30).map(r => ({ label: String(r.label || r.id).slice(0, 60), value: String(r.id).slice(0, 40) }))
          nmUpdate({ status: info.busy ? '运行中' : '空闲', connection: `nightmare · v${info.version}`, models: (catalog.models || []).slice(0, 24), flows: list, flow: list.some(f => f.value === nm.flow) ? nm.flow : list[0]?.value || '' })
          return { toast: '已刷新', refresh: true }
        }),
        'nm-run': (_scope, event) => {
          if (nmJob || nmBusy) return { toast: '有任务正在进行，请等待' }
          if (!nmConnected) return { toast: '请先连接 Nightmare' }
          const v = values(event), flow = String(v.flow || nm.flow), prompt = String(v.prompt ?? nm.prompt).trim(), negative = String(v.negative ?? nm.negative).trim()
          let opts
          try { opts = nmParseRunOpts(v) } catch (e) { return { toast: String(e.message).slice(0, 40) } }
          if (!opts.graph && !nm.flows.some(f => f.value === flow)) return { toast: '请从列表选择工作流' }
          if (prompt.length > 2000 || negative.length > 1000) return { toast: '提示词过长' }
          const controller = new AbortController(); nmJob = controller
          nmUpdate({ flow, prompt, negative, result: '正在提交工作流…', path: '', preview: blank, last_error: '' })
          const timeout = setTimeout(() => controller.abort(), 10 * 60 * 1000)
          nmJobPromise = (async () => {
            let failure = '', overrideNote = ''
            try {
              let nodes, graphId
              if (opts.graph) { nodes = opts.graph.nodes; graphId = opts.graph.id || flow }
              else {
                const recipe = await nmApi(`/flows/${encodeURIComponent(flow)}`, undefined, controller.signal)
                nodes = Array.isArray(recipe.nodes) ? JSON.parse(JSON.stringify(recipe.nodes)) : []
                graphId = recipe.id || flow
              }
              if (prompt || negative) for (const n of nodes) if (n.type === 'core.prompt' && n.params) { if (prompt) n.params.prompt = prompt; if (negative) n.params.negative = negative }
              const { applied, missed } = nmApplyParams(nodes, opts)
              overrideNote = applied.length ? `覆盖 ${applied.join(' ')}` : ''
              if (missed.length) overrideNote += `${overrideNote ? ' · ' : ''}未命中 ${missed.join(',')}`
              const res = await nmApi('/run', { graph: { format: opts.graph?.format ?? 2, id: graphId, nodes } }, controller.signal, 10 * 60 * 1000)
              if (Array.isArray(res.failed) && res.failed.length) throw Error(`节点失败：${JSON.stringify(res.failed).slice(0, 160)}`)
              const found = nmFindImages(res.results)
              let saved = '', bytes = null
              const isImageBytes = b => { const hex = b.subarray(0, 8).toString('hex'); return hex.startsWith('89504e47') || hex.startsWith('ffd8ff') || b.subarray(0, 4).toString('ascii') === 'RIFF' }
              for (const item of found) {
                if (item.bytes?.length) { bytes = item.bytes; break }
                if (item.url) { const r = await fetch(item.url, { signal: AbortSignal.timeout(15000) }); if (!r.ok) throw Error(`下载输出失败 ${r.status}`); bytes = Buffer.from(await r.arrayBuffer()); break }
                if (item.path) {
                  // App 内部路径（如 /results/<run>/output.png）：先经 API 取回，再试本地文件系统
                  try { const r = await fetch(nmBase + item.path, { headers: nmToken ? { Authorization: `Bearer ${nmToken}` } : {}, signal: AbortSignal.timeout(15000) }); if (r.ok) { const b = Buffer.from(await r.arrayBuffer()); if (isImageBytes(b)) { bytes = b; break } } } catch {}
                  try { const b = await readFile(item.path); if (isImageBytes(b)) { bytes = b; break } } catch {}
                }
              }
              if (bytes?.length) {
                await mkdir(nmOutputDir, { recursive: true })
                const hex = bytes.subarray(0, 8).toString('hex')
                const ext = hex.startsWith('89504e47') ? 'png' : hex.startsWith('ffd8ff') ? 'jpg' : 'webp'
                saved = join(nmOutputDir, `nightmare-${res.run || Date.now()}.${ext}`)
                try { await writeFile(saved, bytes, { flag: 'wx' }) } catch { saved = join(nmOutputDir, `nightmare-${Date.now()}.${ext}`); await writeFile(saved, bytes) }
                const preview = `data:image/${ext};base64,${bytes.toString('base64')}`
                nmUpdate({ preview: Buffer.byteLength(preview) <= 64000 ? preview : blank })
              } else if (found[0]?.path) saved = found[0].path
              const summary = `${overrideNote ? overrideNote + ' · ' : ''}运行 ${res.run || '?'} · ${res.ms ?? '?'}ms${Array.isArray(res.warnings) && res.warnings.length ? ` · 警告 ${res.warnings.length}` : ''}`
              const savedNote = saved ? (saved.startsWith(nmOutputDir) ? '输出已保存' : `输出在 App 内（${saved}），未取回本地 · 原始结果 ${JSON.stringify(res.results ?? []).slice(0, 160)}`) : `结果摘要 ${JSON.stringify(res.results ?? []).slice(0, 200)}`
              nmUpdate({ path: saved, status: '空闲', result: `${summary} · ${savedNote}`, last_error: '' })
            } catch (e) { failure = nmFailure(e) }
            finally { clearTimeout(timeout); if (nmJob === controller) { nmJob = null; if (failure) nmUpdate({ result: `运行失败：${failure}`, last_error: failure }) } }
          })()
          return { toast: '已提交，结果在面板显示' }
        },
        'nm-cancel': () => {
          nmJob?.abort()
          nmApi('/cancel', {}, undefined, 5000).then(r => nmUpdate({ result: r.cancelled ? '已取消当前运行' : '当前没有运行中的任务' })).catch(e => nmUpdate({ result: nmFailure(e) }))
          return { toast: '已发送取消请求' }
        },
        'nm-copy-path': () => nm.path ? { copy: nm.path, toast: '已复制输出路径' } : { toast: '还没有输出' },
        'nm-insert-image': () => nm.path ? { insert: `![Nightmare](<${nm.path}>)` } : { toast: '还没有输出' }
      }
    }
    ctx.dshGo.panel('nightmare-panel', nmPanel)
    ctx.inject(['tools'], toolCtx => {
      toolCtx.tools.register({
        name: 'nightmare_control',
        description: '控制 Nightmare 画室 App（与本地画室 Local Dream 相互独立；局域网 API 默认 127.0.0.1:8820，Bearer 令牌鉴权）。action：connect 连接（host/token 可选，缺省读面板已存配置）；status/models/flows 只读查询；recipe 取指定 flow 的完整配方节点（看参数名用）；run 运行工作流（flow 如 txt2img/img2img/inpaint/upscale/remove_bg/t2v，prompt/negative 可选覆盖；steps/cfg/seed/width/height/denoise/scheduler/sampler/batch 按别名覆盖配方节点同名参数（SDXL_SWAP 后端忽略 width/height，改画幅用 overrides:{"aspect":"2:3"}，长边 1024）；overrides 按键名通配覆盖；node_overrides 按节点 id/type/序号精确合并 params；graph 传完整 {format:2,id,nodes} 直接透传），同步等待结果并返回输出路径，结果里报告覆盖命中/未命中；cancel 取消当前运行。模型需先在 Nightmare App 内安装。出图后用 read_image 查看路径并在回复中展示。',
        parameters: { type: 'object', properties: {
          action: { type: 'string', enum: ['connect', 'status', 'models', 'flows', 'recipe', 'run', 'cancel'] },
          host: { type: 'string', description: '仅 connect 用，例如 127.0.0.1:8820' },
          token: { type: 'string', description: '仅 connect 用；省略时读面板已存令牌' },
          flow: { type: 'string', description: 'run/recipe 用，flows 里的工作流 id' },
          prompt: { type: 'string', maxLength: 2000 }, negative: { type: 'string', maxLength: 1000 },
          steps: { type: 'integer', minimum: 1, maximum: 150, description: 'run 用：采样步数' },
          cfg: { type: 'number', minimum: 0, maximum: 30, description: 'run 用：CFG/引导强度' },
          seed: { type: 'integer', minimum: -1, maximum: 2147483647, description: 'run 用：随机种子' },
          width: { type: 'integer', minimum: 64, maximum: 4096, description: 'run 用：出图宽（SDXL_SWAP 后端忽略此键，实际尺寸由 aspect 决定，竖图用 overrides:{"aspect":"2:3"}）' },
          height: { type: 'integer', minimum: 64, maximum: 4096, description: 'run 用：出图高（SDXL_SWAP 后端忽略此键，实际尺寸由 aspect 决定）' },
          denoise: { type: 'number', minimum: 0, maximum: 1, description: 'run 用：img2img/inpaint 去噪强度' },
          scheduler: { type: 'string', maxLength: 40, description: 'run 用：调度器，如 dpm/karras' },
          sampler: { type: 'string', maxLength: 40, description: 'run 用：采样器名' },
          batch: { type: 'integer', minimum: 1, maximum: 8, description: 'run 用：批次数' },
          overrides: { type: 'object', additionalProperties: true, description: 'run 用：按键名覆盖所有节点 params 的同名参数（大小写不敏感），如 {"guidance_scale":6}' },
          node_overrides: { type: 'array', maxItems: 16, items: { type: 'object', properties: { node: { type: 'string', description: '节点 id、type 或序号' }, params: { type: 'object', additionalProperties: true } }, required: ['node', 'params'], additionalProperties: false }, description: 'run 用：按节点精确合并 params（可写入配方没有的键）' },
          graph: { type: 'object', additionalProperties: true, description: 'run 用：完整 graph 透传 {format:2,id,nodes}；给了就不取配方，prompt/negative 与覆盖仍会应用' }
        }, required: ['action'], additionalProperties: false },
        timeoutMs: 610000,
        isConcurrencySafe: () => false,
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
          presentationMeta: (_args, value) => ({ 'dsh-go/view': { type: 'stack', title: 'Nightmare 画室', children: [
            { type: 'metric', label: '状态', value: String(value.status || value.message || '未知').slice(0, 24), caption: String(value.host || '').slice(0, 40) },
            { type: 'text', text: String(value.image_path || value.result || value.last_error || '').slice(0, 200) }
          ] } })
        },
        async execute(args, exec) {
          const signal = exec.signal
          try {
            signal?.throwIfAborted()
            const action = args.action
            if (action === 'connect') {
              const effect = nmPanel.actions['nm-connect']({}, { value: { host: args.host || nm.host, token: args.token || '' } })
              const r = effect.pending ? await effect.result(signal || new AbortController().signal) : effect
              return { ok: nmConnected, message: r.toast, host: nmBase, token_set: Boolean(nmToken), status: nm.status, models: nm.models, flows: nm.flows }
            }
            if (!nmConnected) return { ok: false, message: '未连接：先 connect（令牌可在面板填写或经 token 传入）' }
            if (action === 'status') return { ok: true, status: nm.status, info: await nmApi('/info', undefined, signal) }
            if (action === 'models') return { ok: true, ...(await nmApi('/models', undefined, signal)) }
            if (action === 'flows') return { ok: true, ...(await nmApi('/flows', undefined, signal)) }
            if (action === 'recipe') { const f = String(args.flow || nm.flow); return { ok: true, flow: f, ...(await nmApi(`/flows/${encodeURIComponent(f)}`, undefined, signal)) } }
            if (action === 'cancel') { nmJob?.abort(); return { ok: true, ...(await nmApi('/cancel', {}, signal)) } }
            if (action === 'run') {
              const effect = nmPanel.actions['nm-run']({}, { value: { flow: args.flow || nm.flow, prompt: args.prompt ?? '', negative: args.negative ?? '', steps: args.steps, cfg: args.cfg, seed: args.seed, width: args.width, height: args.height, denoise: args.denoise, scheduler: args.scheduler, sampler: args.sampler, batch: args.batch, overrides: args.overrides, node_overrides: args.node_overrides, graph: args.graph } })
              if (effect.toast !== '已提交，结果在面板显示') return { ok: false, message: effect.toast }
              const pending = nmJobPromise
              if (pending) { const abort = () => nmJob?.abort(); signal?.addEventListener('abort', abort, { once: true }); try { await pending } finally { signal?.removeEventListener('abort', abort); if (nmJobPromise === pending) nmJobPromise = null } }
              return { ok: !nm.last_error, message: nm.result, image_path: nm.path || null, last_error: nm.last_error || null }
            }
            return { ok: false, message: '未知操作' }
          } catch (e) { if (signal?.aborted) throw e; throw Error(nmFailure(e)) }
        }
      })
    })

    ctx.on('dispose', () => { disposed = true; job?.abort(); nmJob?.abort(); listeners.clear(); strips.clear(); nmListeners.clear(); if (pollTimer) { clearInterval(pollTimer); pollTimer = null } if (nmPollTimer) { clearInterval(nmPollTimer); nmPollTimer = null } })
  })
}
