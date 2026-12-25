/**
 * 宿主半边实跑自检：把 `lib/index.js` 装进一个假 webServer，起一个真 HTTP 服务，
 * 然后逐条打真实路由。**不需要重启 DSH** —— 这是搬迁阶段最有性价比的验证手段
 * （真机重启一轮约 1 分钟，且要老板手动操作）。
 *
 * 覆盖：
 *   1. 路由注册数量与路径（与 package 里那张 API 表逐条比对）
 *   2. 各条路由的基本应答（health / config / models / history / draft / logs）
 *   3. loopback 与 body 上限的行为
 *   4. 未实现的路由不会误命中
 *
 * 注意：**不测 `/generate`**（会真花钱、且需要有效 API Key）；那条留给 M6 真机验收。
 *
 * 用法：node scripts/host-smoke.mjs
 */
import { createServer } from 'node:http'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

const failures = []
function check(name, ok, detail) {
  if (!ok) failures.push(detail === undefined ? name : `${name} —— ${detail}`)
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `  (${detail})`}`)
}

const mod = await import(pathToFileURL(path.join(root, 'lib', 'index.js')).href)

/*
 * 请求层计划是纯函数（`planGeneration` 不碰网络），直接 import `src` 里的实现：
 * 本轮的作业不跑 `build`（会和并行改入口/客户端的作业抢 `lib/`），拿旧产物测
 * 新逻辑只会测了个寂寞。
 */
const providersSrc = await import(pathToFileURL(path.join(root, 'src', 'providers.ts')).href)
const openrouterSrc = await import(pathToFileURL(path.join(root, 'src', 'openrouter.ts')).href)
const configSrc = await import(pathToFileURL(path.join(root, 'src', 'config-store.ts')).href)

// ------------------------------------------------------- 假 webServer 装配

/** 注册表：{ kind, path, handler }[]，与 DSH 的 webServer 契约同形。 */
const routes = []
const fakeWebServer = {
  register(options) {
    routes.push(options)
    return () => {
      const index = routes.indexOf(options)
      if (index >= 0) routes.splice(index, 1)
    }
  },
}

const disposersRun = []
/**
 * 可现场插拔的宿主服务。
 *
 * 大部分用例要在「服务缺失」的前提下跑（比如 /active-model 必须如实回 no-active-model），
 * 只有「浏览器断开后宿主是否真的中止上游」那条要临时插上假的 llm / attachments。
 */
const services = { llm: undefined, attachments: undefined, agentDefaultModel: undefined }
const fakeContext = {
  inject(_deps, callback) {
    callback({
      webServer: fakeWebServer,
      get(name) {
        return services[name]
      },
      effect(setup) {
        const dispose = setup()
        disposersRun.push(dispose)
        return dispose
      },
    })
  },
}

mod.apply(fakeContext)

check('apply() 之后有路由注册', routes.length > 0, `${routes.length} 条`)
check('每一条都带 kind 与 path', routes.every((r) => r.kind === 'exact' || r.kind === 'prefix'))
check('每一条都带 handler 函数', routes.every((r) => typeof r.handler === 'function'))

// 与 API 表比对：表里每条都应挂上
const apiPaths = Object.values(mod.API ?? {})
const registeredPaths = new Set(routes.map((r) => r.path))
const missing = apiPaths.filter((p) => !registeredPaths.has(p))
check('API 表里的路径全部挂上', missing.length === 0, missing.join(', ') || `${apiPaths.length} 条全挂`)

// ------------------------------------------------------------- 起真服务

const server = createServer((req, res) => {
  const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
  // prefix 优先长匹配，exact 精确匹配 —— 与 webServer 语义一致
  const prefix = routes
    .filter((r) => r.kind === 'prefix' && (pathname === r.path || pathname.startsWith(`${r.path}/`)))
    .sort((a, b) => b.path.length - a.path.length)[0]
  const exact = routes.find((r) => r.kind === 'exact' && r.path === pathname)
  const hit = prefix ?? exact
  if (hit === undefined) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, code: 'not-found', path: pathname }))
    return
  }
  try {
    hit.handler(req, res)
  } catch (error) {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: false, code: 'handler-threw', message: String(error) }))
  }
})

/*
 * 端口交给系统分配（listen 0），不再硬编码 4793。
 * 起因：2026-11-08 本机 4793 被占用，listen 直接 EACCES 让整套自检挂在第一个
 * 用例上。自检脚本不该依赖某个具体端口是否空闲。
 */
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const PORT = server.address().port

/** 打一条路由，返回 { status, body, text }。 */
async function hit(method, route, { body, headers } = {}) {
  const response = await fetch(`http://127.0.0.1:${PORT}${route}`, {
    method,
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let parsed
  try { parsed = JSON.parse(text) } catch { parsed = undefined }
  return { status: response.status, body: parsed, text, headers: Object.fromEntries(response.headers) }
}

// ------------------------------------------------------------- 逐条验证

const health = await hit('GET', '/dsh-creative/health')
check('GET /health 200', health.status === 200, String(health.status))
check('/health ok=true', health.body?.ok === true, JSON.stringify(health.body)?.slice(0, 120))
check('/health 报告插件名', health.body?.plugin === 'dsh-creative-studio' || health.body?.name === 'dsh-creative-studio', String(health.body?.plugin ?? health.body?.name))
check('/health 报告了数据目录', typeof health.body?.home === 'string', health.body?.home)

const config = await hit('GET', '/dsh-creative/config')
check('GET /config 200', config.status === 200, String(config.status))
check('/config 不回传明文 Key', !JSON.stringify(config.body ?? {}).includes('"apiKey":"sk-'), '未泄漏')

const models = await hit('GET', '/dsh-creative/models')
check('GET /models 有应答', models.status === 200 || models.status === 400, String(models.status))
check('/models 回 JSON', models.body !== undefined, models.text.slice(0, 80))

const history = await hit('GET', '/dsh-creative/history')
check('GET /history 200', history.status === 200, String(history.status))
const historyCount = Array.isArray(history.body?.images) ? history.body.images.length : undefined
check('/history 回图片数组', historyCount !== undefined, `count=${historyCount}`)
check('/history 读到了老板的历史图（>0）', (historyCount ?? 0) > 0, `count=${historyCount}`)

const draft = await hit('GET', '/dsh-creative/draft')
check('GET /draft 200', draft.status === 200, String(draft.status))
check('/draft 回草稿对象', typeof draft.body?.draft === 'object', JSON.stringify(draft.body)?.slice(0, 100))

// 取全量缓冲：缩略图队列会在启动日志之后追加 warn，只取 5 条会把「已挂载」那条挤掉。
const logs = await hit('GET', '/dsh-creative/logs?limit=200')
check('GET /logs 200', logs.status === 200, String(logs.status))
check('/logs 回日志列表', Array.isArray(logs.body?.entries ?? logs.body?.logs), Object.keys(logs.body ?? {}).join(','))
// 落盘在沙箱内会因 EPERM 失败（真实 DSH 进程有权限），但内存缓冲必须照常有记录。
const logText = JSON.stringify(logs.body ?? {})
check('/logs 里有「已挂载 N 条路由」启动记录', logText.includes('已挂载'), logText.slice(0, 120))
check('/logs 即使落盘失败也能从内存缓冲读到', (logs.body?.entries?.length ?? 0) > 0, `entries=${logs.body?.entries?.length}`)

// 方法约束
const wrongMethod = await hit('PUT', '/dsh-creative/health')
check('health 非 GET 被拒（405）', wrongMethod.status === 405, String(wrongMethod.status))

// 未知路由不能命中
const unknown = await hit('GET', '/dsh-creative/does-not-exist')
check('未知路由 404', unknown.status === 404, String(unknown.status))

// loopback 校验：这条路由写本地文件，非本机来源必须 403
// （本机请求打不到 403 分支，所以只断言「本机是允许的」= 非 403）
check('本机请求未被 loopback 守卫误拒', health.status !== 403, String(health.status))

// ---------------------------------------------- 反推域：路由解析与图片解码

const fakeAgentModel = {
  currentSelection: () => ({ provider: 'openrouter-customer', model: 'deepseek/deepseek-v4.1-flash' }),
}
const routeWithService = mod.routeOf({ get: (k) => (k === 'agentDefaultModel' ? fakeAgentModel : undefined) })
check(
  'routeOf：跟随 DSH 当前聊天模型（不是生图模型）',
  routeWithService?.provider === 'openrouter-customer' && routeWithService?.model === 'deepseek/deepseek-v4.1-flash',
  JSON.stringify(routeWithService),
)
check('routeOf：来源标为 agentDefaultModel', routeWithService?.source === 'agentDefaultModel', String(routeWithService?.source))

// 2026-11-07 修掉的**逻辑 bug**：读不到当前模型时不再静默回落到硬编码模型
const routeNoService = mod.routeOf({ get: () => undefined })
check('routeOf：没有该服务时返回 undefined（不再偷偷换模型）', routeNoService === undefined, JSON.stringify(routeNoService))
const routeThrows = mod.routeOf({ get: () => { throw new Error('restricted context') } })
check('routeOf：服务读取抛错时返回 undefined 而不是抛出', routeThrows === undefined, JSON.stringify(routeThrows))
check('routeOf：任何失败路径都不会出现硬编码 opencode-go', JSON.stringify([routeNoService, routeThrows]).includes('opencode-go') === false)

const routeOverride = mod.routeOf({ get: () => undefined }, { provider: 'p', model: 'm' })
check('routeOf：请求可显式覆盖', routeOverride?.source === 'request' && routeOverride?.provider === 'p', JSON.stringify(routeOverride))

// activeModelOf：界面反推前显示的那个模型
const activeHit = mod.activeModelOf({ get: (k) => (k === 'agentDefaultModel' ? fakeAgentModel : undefined) })
check('activeModelOf：读到当前聊天模型', activeHit?.provider === 'openrouter-customer' && activeHit?.model === 'deepseek/deepseek-v4.1-flash', JSON.stringify(activeHit))
check('activeModelOf：读不到时返回 undefined（不伪造）', mod.activeModelOf({ get: () => undefined }) === undefined)
// 多个上下文：第一个抛、第二个命中
const multiCtx = mod.activeModelOf([
  { get: () => { throw new Error('restricted') } },
  { get: (k) => (k === 'agentDefaultModel' ? fakeAgentModel : undefined) },
])
check('activeModelOf：受限上下文抛错时继续试下一个上下文', multiCtx?.model === 'deepseek/deepseek-v4.1-flash', JSON.stringify(multiCtx))

const pngPixel = 'data:image/png;base64,' + Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64')
const decoded = mod.decodeDataUrl(pngPixel)
check('decodeDataUrl：解出字节与媒体类型', decoded?.mediaType === 'image/png' && decoded?.bytes?.byteLength === 8, JSON.stringify(decoded?.mediaType))
check('decodeDataUrl：非图片 data URL 拒绝', mod.decodeDataUrl('data:text/plain;base64,aGk=') === undefined)
check('decodeDataUrl：image/jpg 归一化成 image/jpeg', mod.decodeDataUrl('data:image/jpg;base64,aGk=')?.mediaType === 'image/jpeg')

// -------------------------- 输出协议解析（一行类型 + 六段正文，单版）
// 2026-11-07 实测：JSON 块 + 三版标记的协议被模型整块忽略，改成纯文本元信息行。
// 2026-11-22 协议 v3：删掉「卡片：」行（界面不再消费推荐卡），这里钉住四件事：
// 守格式 / 不守格式 / 旧「卡片：」行被跳掉 / 元信息混进正文的兜底。

const goodOutput = [
  '类型：人像 · 写真',
  '',
  '# 0 - 任务目标',
  '复刻室内人像。',
  '# 1 - 主体',
  '一位成年女性。',
].join('\n')
const parsedGood = mod.parseReverseOutput(goodOutput)
check('协议：类型行被解析', parsedGood.type === '人像 · 写真', parsedGood.type)
check('协议：正文从 # 0 开始（元信息已剥离）', parsedGood.text.startsWith('# 0 - 任务目标'), parsedGood.text.slice(0, 30))
check('协议：正文里不残留类型行', !parsedGood.text.includes('类型：'))
check('协议：正常输出无降级警告', parsedGood.warnings.length === 0, parsedGood.warnings.join('；'))
check('协议：解析结果不再带 cards 字段（协议 v3）', parsedGood.cards === undefined, JSON.stringify(parsedGood.cards))

// 模型完全不守格式：只有正文
const noMeta = mod.parseReverseOutput('# 0 - 任务目标\n一段正文')
check('协议：没有元信息时正文完整保留', noMeta.text === '# 0 - 任务目标\n一段正文', noMeta.text.slice(0, 30))
check('协议：没有元信息时 type 为空（交给本地推断）', noMeta.type === '')
check('协议：没有元信息会记警告', noMeta.warnings.some((w) => w.includes('类型行')), noMeta.warnings.join('；'))

// 旧协议残留：模型还按老习惯写「卡片：…」行 —— 当元信息跳掉，既不解析也不进正文
const legacyCards = mod.parseReverseOutput('类型：风景\n卡片：poster-bold-title、poster-gradient-bg\n\n# 0 - 任务目标\n正文一段足够长的话，用来避开「正文疑似被裁掉」的兜底判定。')
check('协议：旧「卡片：」行被跳掉（协议 v3 已下线）',
  legacyCards.text.startsWith('# 0 - 任务目标') && !legacyCards.text.includes('卡片'),
  legacyCards.text.slice(0, 40))
check('协议：旧「卡片：」行不产生 id 列表', legacyCards.cards === undefined)

// 元信息用英文冒号也能识别
const looseMeta = mod.parseReverseOutput('Type: 海报 · 促销\nCards: poster-bold-title\n\n# 0 - 任务目标\n正文一段足够长的话，用来避开兜底判定。')
check('协议：英文行首也能识别', looseMeta.type === '海报 · 促销', looseMeta.type)
check('协议：英文 cards 行同样被跳掉', looseMeta.text.startsWith('# 0 - 任务目标'), looseMeta.text.slice(0, 30))

// 空输入
const empty = mod.parseReverseOutput('')
check('协议：空输入给出警告而不是抛错', empty.text === '' && empty.warnings.length > 0)

// ---------------------------------------- 本地推断兜底（模型不守格式时的第二条路）

const portraitText = [
  '# 0 - 任务目标：一张人像写真',
  '# 1 - 主体：成年东亚女性，面部柔光，妆容自然，发丝被窗光勾亮，半身取景，肤色白皙，眼神放松。',
  '# 2 - 风格：暖调胶片',
].join('\n')
const inferred = mod.inferType(portraitText)
check('推断：人像正文推断出人像类型', inferred.startsWith('人像'), inferred)

const productText = '产品白底特写，瓶身与礼盒陈列，材质光泽清晰，电商主图，卖点文字区留白。'
check('推断：产品正文推断出产品类型', mod.inferType(productText).startsWith('产品'), mod.inferType(productText))

check('推断：无关文本不硬猜', mod.inferType('这是一段没有任何画面信息的说明文字。') === '', mod.inferType('这是一段没有任何画面信息的说明文字。'))
check('推断：空文本返回空', mod.inferType('') === '')
check('推断：卡片本地匹配已下线（matchCards 不再导出）', mod.matchCards === undefined)

// 当前聊天模型（界面反推前显示用）
const activeResp = await hit('GET', '/dsh-creative/active-model')
check('GET /active-model 200', activeResp.status === 200, String(activeResp.status))
// smoke 跑在独立进程里，没有真的 agentDefaultModel 服务 → 应当如实回 ok:false，而不是伪造模型
check(
  '/active-model 拿不到服务时如实回 no-active-model（不伪造）',
  activeResp.body?.ok === false && activeResp.body?.code === 'no-active-model',
  JSON.stringify(activeResp.body),
)

// ------------------------------------------------- 浏览器断开是否真的中止上游
//
// 2026-11-08 修的缺陷：原来只挂 `req.on('close')`，实测收不到「浏览器断开」——
// 点取消 / 切走 / 关窗之后上游继续跑满 175 秒，token 照烧。
// 这条用例插上假的 llm + attachments，发一个真请求，中途 abort 客户端，
// 断言「假上游手里的 AbortSignal 真的被 abort 了」。

let upstreamSignal
/** 永不自己结束的假上游：等到 signal abort 才返回。 */
async function* neverEndingStream({ signal }) {
  upstreamSignal = signal
  await new Promise((resolve) => {
    if (signal.aborted) { resolve(); return }
    signal.addEventListener('abort', resolve, { once: true })
    // 兜底：自检不能被一条挂住的用例拖死。
    setTimeout(resolve, 8000)
  })
  if (!signal.aborted) yield { type: 'text-delta', text: '迟到的正文' }
}

services.llm = { stream: neverEndingStream }
services.attachments = { saveImages: async () => [{ id: 'smoke-attachment' }] }
services.agentDefaultModel = { currentSelection: () => ({ provider: 'smoke', model: 'smoke-model' }) }

const abortController = new AbortController()
const reversePending = fetch(`http://127.0.0.1:${PORT}/dsh-creative/reverse`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ image: `data:image/png;base64,${Buffer.from('smoke').toString('base64')}` }),
  signal: abortController.signal,
}).then((response) => response.text()).catch(() => 'aborted-by-client')

// 等反推真正进到上游（signal 挂上）再断开，避免断在路由之前测了个寂寞
const enterDeadline = Date.now() + 3000
while (Date.now() < enterDeadline && upstreamSignal === undefined) {
  await new Promise((resolve) => setTimeout(resolve, 25))
}
check('反推请求进入了上游（假 llm 被调用）', upstreamSignal !== undefined)

abortController.abort()
await reversePending

const abortDeadline = Date.now() + 3000
while (Date.now() < abortDeadline && upstreamSignal?.aborted !== true) {
  await new Promise((resolve) => setTimeout(resolve, 25))
}
check('浏览器断开后宿主真的中止了上游（不再白烧 token）', upstreamSignal?.aborted === true)

// 服务摘掉，别影响后面的用例（它们要在「服务缺失」的前提下断言）
services.llm = undefined
services.attachments = undefined
services.agentDefaultModel = undefined

// 正常跑完那条路也必须验证：新挂的 `res.on('close')` 若误伤，会把**每一次**反推
// 都在中途掐掉（表现为「反推永远超时/失败」），而这个回归在断开用例里看不出来。
services.llm = {
  async *stream() {
    yield { type: 'text-delta', text: '类型：人像 · 写真\n\n# 0 - 任务目标\n正文一段' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}
services.attachments = { saveImages: async () => [{ id: 'smoke-attachment' }] }
services.agentDefaultModel = { currentSelection: () => ({ provider: 'smoke', model: 'smoke-model' }) }

const normalReverse = await hit('POST', '/dsh-creative/reverse', {
  body: { image: `data:image/png;base64,${Buffer.from('smoke').toString('base64')}` },
})
check('正常反推走通（新监听的 close 没有误伤）', normalReverse.status === 200 && normalReverse.body?.ok === true, JSON.stringify(normalReverse.body)?.slice(0, 120))
check('正常反推返回六段正文', typeof normalReverse.body?.text === 'string' && normalReverse.body.text.includes('任务目标'), String(normalReverse.body?.text)?.slice(0, 40))
check('正常反推解析出图片类型', normalReverse.body?.type === '人像 · 写真', String(normalReverse.body?.type))
// 2026-11-22：推荐卡整条链路下线，响应里不该再有这两个字段（界面也不读它们了）。
check('反推响应不再带卡片推荐字段（协议 v3 下线）',
  normalReverse.body?.recommendedCards === undefined && normalReverse.body?.cardsSource === undefined,
  JSON.stringify(Object.keys(normalReverse.body ?? {})))
// 2026-11-16 重构：响应里带上参考图分工（界面小字与生图槽标签都靠它，批二接界面）。
check(
  '反推响应带参考图分工（新模型默认：空计划 + 不需要贴参考图）',
  Array.isArray(normalReverse.body?.referencePlan)
  && Array.isArray(normalReverse.body?.referenceLabels)
  && normalReverse.body.referenceLabels.length === 0
  && normalReverse.body?.referenceHint === '不需要贴参考图',
  JSON.stringify(normalReverse.body?.referenceLabels),
)
// 新参数模型走真路由：换脸 + 换服装共用主参考图 → 响应里应回 1 张共享主参考图的槽位与提示。
const sharedReverse = await hit('POST', '/dsh-creative/reverse', {
  body: {
    images: { source: `data:image/png;base64,${Buffer.from('smoke').toString('base64')}` },
    options: {
      subject: 'person',
      parts: {
        face: { source: 'reference', text: '', ownRef: false },
        body: { source: 'original', text: '', ownRef: false },
        clothing: { source: 'reference', text: '', ownRef: false },
        pose: { source: 'original', text: '', ownRef: false },
      },
      modifyText: '',
      nsfw: '',
    },
  },
})
check(
  '新参数走真路由：换脸 + 换服装共用主参考图 → 标签 / 提示 / 槽位同源',
  sharedReverse.status === 200
  && sharedReverse.body?.ok === true
  && JSON.stringify(sharedReverse.body?.referenceLabels) === JSON.stringify(['1 主参考图（脸·服装）'])
  && sharedReverse.body?.referenceHint === '生图需贴 1 张参考图：1 主参考图（脸·服装）'
  && sharedReverse.body?.referencePlan?.[0]?.role === 'shared'
  && sharedReverse.body?.referencePlan?.[0]?.label === '主参考图（脸·服装）',
  JSON.stringify({ labels: sharedReverse.body?.referenceLabels, plan: sharedReverse.body?.referencePlan }),
)
// 旧客户端形状（`{ image }`）仍然可用：宿主只取这一张图，多带的字段静默忽略。
const legacyReverse = await hit('POST', '/dsh-creative/reverse', {
  body: {
    image: `data:image/png;base64,${Buffer.from('smoke').toString('base64')}`,
    images: { clothing: 'data:image/png;base64,bm90LWEtaW1hZ2U=' },
  },
})
check('旧客户端多带附加图：忽略不报错', legacyReverse.status === 200 && legacyReverse.body?.ok === true, JSON.stringify(legacyReverse.body)?.slice(0, 120))

services.llm = undefined
services.attachments = undefined
services.agentDefaultModel = undefined

const cardsResp = await hit('GET', '/dsh-creative/cards')
check('GET /cards 200', cardsResp.status === 200, String(cardsResp.status))
check('/cards 读出 6 组建议卡片', Array.isArray(cardsResp.body?.groups) && cardsResp.body.groups.length === 6, `${cardsResp.body?.groups?.length} 组`)
const reverseGet = await hit('GET', '/dsh-creative/reverse')
check('reverse 非 POST 被拒（405）', reverseGet.status === 405, String(reverseGet.status))
const reverseBadImage = await hit('POST', '/dsh-creative/reverse', { body: { image: 'nope' } })
check('reverse 非图片 body 回 400 bad-image', reverseBadImage.status === 400 && reverseBadImage.body?.code === 'bad-image', String(reverseBadImage.body?.code))

// 图片 prefix 路由：拿历史里的第一个 id 试
const firstId = Array.isArray(history.body?.images) ? history.body.images[0]?.id : undefined
if (typeof firstId === 'string' && firstId !== '') {
  const image = await hit('GET', `/dsh-creative/image/${firstId}`)
  check('GET /image/<id> 200', image.status === 200, String(image.status))
  check('/image/<id> 回了非空字节', image.text.length > 1000, `${image.text.length} chars`)
  /*
   * 2026-11-17 提速：/history 只回精简字段（提示词 / 参数 / 落盘路径不进列表），
   * 点开某张时用 /image-detail/<id> 取全文。这两条钉住拆分没退化。
   */
  const firstItem = history.body.images[0]
  check('/history 列表不含整段提示词（瘦身）', firstItem?.prompt === undefined, typeof firstItem?.prompt)
  check('/history 列表仍带缩略图地址', typeof firstItem?.imageUrl === 'string' && firstItem.imageUrl !== '', String(firstItem?.imageUrl))
  const detail = await hit('GET', `/dsh-creative/detail/${firstId}`)
  check('GET /detail/<id> 200', detail.status === 200, String(detail.status))
  check('/detail 回了提示词与落盘路径',
    typeof detail.body?.image?.prompt === 'string' && typeof detail.body?.image?.savedPath === 'string',
    `prompt=${typeof detail.body?.image?.prompt} savedPath=${typeof detail.body?.image?.savedPath}`)
  /*
   * 缩略图：`?thumb=1` 必须也是 200 —— 有缓存回 160px 小图，没缓存回原图 + 排队生成。
   * 这里只能断言「可用」（生成是异步的，测试跑的时候可能还没好）。
   */
  const thumb = await hit('GET', `/dsh-creative/image/${firstId}?thumb=1`)
  check('GET /image/<id>?thumb=1 200', thumb.status === 200, String(thumb.status))
  check('/image/<id>?thumb=1 有字节', thumb.text.length > 200, `${thumb.text.length} chars`)
  /*
   * 图片响应的安全头（2026-12-01 P1-4）。
   *
   * `media_type` 来自上游，原样当 content-type 会让被控网关在同源下渲染 HTML/JS。
   * 这里钉住两件事：必须带 nosniff；content-type 必须落在图片白名单里。
   */
  check('/image 回 nosniff', String(thumb.headers['x-content-type-options'] ?? '') === 'nosniff',
    String(thumb.headers['x-content-type-options']))
  const imageType = String(thumb.headers['content-type'] ?? '')
  check('/image 的 content-type 在图片白名单内',
    ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/svg+xml'].includes(imageType), imageType)
  /*
   * 缩略图模块的静态契约（2026-11-17）：路径约定 + 没缓存时安全返回 undefined。
   * 真机实测收益：整库 146 张 283 MB → 缩略图合计约 1 MB（约 280 倍），
   * 平均单张 1.9 MB → 7 KB。这里不依赖 ffmpeg 是否安装，只钉住约定。
   */
  check('缩略图路径在 thumbs/ 下且为 .jpg', /[\\/]thumbs[\\/].*\.jpg$/u.test(mod.thumbPathOf('smoke-id')), mod.thumbPathOf('smoke-id'))
  check('缩略图宽度 160（覆盖 76px 的 2x）', mod.THUMB_WIDTH === 160, String(mod.THUMB_WIDTH))
  const missingThumb = await mod.readThumbBytes(`no-such-${Date.now()}`)
  check('没缓存时返回 undefined（回退原图，不抛错）', missingThumb === undefined, typeof missingThumb)
} else {
  check('历史里至少有一张图（用于测 /image）', false, 'history 为空')
}

// ---------------------------------------- 请求层：合并语义 / 白名单 / gemini（2026-11-29）
//
// 钉死三个已确认的缺陷：extraJson 无条件覆盖面板 background；params===undefined
// 时「全放行」导致未知模型发全量字段；gemini 把额外参数平铺到顶层每次 400。

const baseInput = {
  prompt: 'smoke',
  model: 'smoke/model',
  aspectRatio: '1:1',
  resolution: '2K',
  count: 1,
  quality: '',
  references: [],
  extra: {},
}
const planSettings = (protocol, extraJson, supportsStreaming) => ({
  protocol,
  baseUrl: 'https://example.invalid/api/v1',
  outputFormat: 'png',
  extraJson,
  ...(supportsStreaming === undefined ? {} : { supportsStreaming }),
})

// a) 面板背景必须压住额外参数里的同名键
const panelBackground = providersSrc.planGeneration(
  { ...baseInput, extra: { background: 'auto' } },
  planSettings('openrouter', '{\n  "background": "opaque"\n}'),
  'sk-smoke',
  { background: { type: 'boolean' } },
)
check('面板背景不被额外参数覆盖（body.background=auto）', panelBackground.body.background === 'auto', JSON.stringify(panelBackground.body.background))
check('被面板压住的配置键记进 ignored', Array.isArray(panelBackground.ignored) && panelBackground.ignored.includes('background'), JSON.stringify(panelBackground.ignored))
check('同一个键不会再被记成 overridden', !panelBackground.overridden.includes('background'), JSON.stringify(panelBackground.overridden))

// 面板提交过、但被能力表裁掉的键同样归面板所有：配置不能悄悄换成别的值
const droppedPanelKey = providersSrc.planGeneration(
  { ...baseInput, extra: { background: 'auto' } },
  planSettings('openrouter', '{\n  "background": "opaque"\n}'),
  'sk-smoke',
  {},
)
check(
  '面板字段被裁时配置也不能顶替（记 ignored）',
  !('background' in droppedPanelKey.body) && droppedPanelKey.ignored.includes('background'),
  JSON.stringify({ body: droppedPanelKey.body.background, ignored: droppedPanelKey.ignored }),
)

// b) 没有能力表（custom / 未知模型）只发核心白名单
const noTable = providersSrc.planGeneration(
  { ...baseInput, extra: { background: 'auto', size: '2K', seed: '42', stream: 'true' } },
  planSettings('custom', '{}', true),
  'sk-smoke',
  undefined,
)
const noTableKeys = ['background', 'size', 'seed', 'stream']
check(
  '无能力表时不发 background/size/seed/stream',
  noTableKeys.every((key) => !(key in noTable.body)),
  JSON.stringify(noTable.body),
)
check(
  '无能力表时核心字段照发（model/prompt/n/aspect_ratio/resolution/output_format）',
  ['model', 'prompt', 'n', 'aspect_ratio', 'resolution', 'output_format'].every((key) => key in noTable.body),
  JSON.stringify(Object.keys(noTable.body)),
)
check(
  '无能力表时被裁字段如实记 dropped',
  noTableKeys.every((key) => noTable.dropped.some((item) => item.startsWith(key))),
  JSON.stringify(noTable.dropped),
)

// b2) 配置独有的键不许绕过能力表（2026-12-01 P2-A1）
//
// 旧实现只保护「面板提交的键」，配置里的 `{"n":4}` / `{"seed":42}` 照样写进 body ——
// 模型没声明这个字段，违背插件最核心的「key 缺失 = 不支持、一个都不发」。
const noNParams = {
  aspect_ratio: { type: 'enum', values: ['16:9'] },
  output_format: { type: 'enum', values: ['png'] },
}
const configN = providersSrc.planGeneration(baseInput, planSettings('openrouter', '{"n":4}'), 'sk-smoke', noNParams)
check('配置里的 n 不绕过能力表（body 无 n）', !('n' in configN.body), JSON.stringify(configN.body))
check('被面板压住的 n 记进 ignored', configN.ignored.includes('n'), JSON.stringify({ ignored: configN.ignored, dropped: configN.dropped }))
const configSeed = providersSrc.planGeneration(baseInput, planSettings('openrouter', '{"seed":42}'), 'sk-smoke', noNParams)
check('模型没声明的 seed 不进 body', !('seed' in configSeed.body), JSON.stringify(configSeed.body))
check(
  '被能力表拒的配置键在 dropped 里说明原因',
  configSeed.dropped.some((item) => item.includes('seed') && item.includes('未发送')),
  JSON.stringify(configSeed.dropped),
)
const seedDeclared = providersSrc.planGeneration(
  baseInput,
  planSettings('openrouter', '{"seed":42}'),
  'sk-smoke',
  { ...noNParams, seed: { type: 'boolean' } },
)
check('模型声明了的配置键仍照发（seed 对照组）', seedDeclared.body.seed === 42, JSON.stringify(seedDeclared.body))

// b3) 流式开关不再出现在参数表（2026-12-01 P2-A3）
const streamFields = openrouterSrc.parametersFrom({ output_format: { type: 'enum', values: ['png'] } }, true)
check(
  '模型支持 SSE 时也不显示「流式预览」开关（本版未接）',
  !streamFields.some((field) => field.name === 'stream'),
  JSON.stringify(streamFields.map((field) => field.name)),
)

// b4) gemini 一次只出一张（2026-12-01 P2-A2）
const geminiMulti = providersSrc.planGeneration({ ...baseInput, count: 3 }, planSettings('gemini', '{}'), 'k', undefined)
const geminiConfig = geminiMulti.body.generationConfig ?? {}
check('gemini 不发 candidateCount', !('candidateCount' in geminiConfig), JSON.stringify(geminiConfig))
check(
  'gemini 的张数被忽略且写进 dropped',
  geminiMulti.dropped.some((item) => item.includes('Gemini 图像模型一次只出一张')),
  JSON.stringify(geminiMulti.dropped),
)

// c) gemini 请求体顶层只允许 contents / generationConfig
const gemini = providersSrc.planGeneration(
  baseInput,
  planSettings('gemini', '{\n  "provider": { "sort": "price" }\n}'),
  'sk-smoke',
  undefined,
)
const geminiTopKeys = Object.keys(gemini.body).sort().join(',')
check('gemini 请求体顶层只有 contents/generationConfig', geminiTopKeys === 'contents,generationConfig', geminiTopKeys)
check('gemini 把额外参数记进 ignored 而不是塞进 body', gemini.ignored.includes('provider'), JSON.stringify(gemini.ignored))
check(
  'gemini 的 dropped 写明协议不支持额外参数',
  gemini.dropped.some((item) => item.includes('gemini 协议不支持额外参数')),
  JSON.stringify(gemini.dropped),
)

// c2) openai 请求体不许带 provider（2026-12-01 P1-2）
//
// `provider` 是 OpenRouter 的路由字段，官方 OpenAI 对未知参数报 400；0.5.0 只给 gemini
// 做了「不合并」，openai 一直在原样塞。这四条钉住新口径：不认的键记 ignored + 说原因，
// 认的键（output_compression 等）仍能透传。
const openaiPlan = providersSrc.planGeneration(
  baseInput,
  planSettings('openai', '{\n  "provider": { "sort": "price" }\n}'),
  'sk-smoke',
  undefined,
)
check('openai 请求体不含 provider', !('provider' in openaiPlan.body), JSON.stringify(openaiPlan.body))
check('openai 把不认的额外参数记进 ignored', openaiPlan.ignored.includes('provider'), JSON.stringify(openaiPlan.ignored))
check(
  'openai 的 dropped 写明接口不认这些键',
  openaiPlan.dropped.some((item) => item.includes('OpenAI 接口不认') && item.includes('provider')),
  JSON.stringify(openaiPlan.dropped),
)
const openaiKept = providersSrc.planGeneration(
  baseInput,
  planSettings('openai', '{"output_compression":80}'),
  'sk-smoke',
  undefined,
)
check('openai 白名单内的额外参数仍能透传', openaiKept.body.output_compression === 80, JSON.stringify(openaiKept.body))

// d) 四协议 ignored / overridden 形状与语义一致（配置键不静默丢失）
const protocolPlans = ['openrouter', 'openai', 'gemini', 'custom'].map((protocol) =>
  providersSrc.planGeneration(
    baseInput,
    planSettings(protocol, '{\n  "provider": { "sort": "price" }\n}'),
    'sk-smoke',
    protocol === 'openrouter' ? { provider: { type: 'boolean' } } : undefined,
  ),
)
check(
  '四协议 ignored / overridden 都是数组',
  protocolPlans.every((plan) => Array.isArray(plan.ignored) && Array.isArray(plan.overridden)),
  JSON.stringify(protocolPlans.map((plan) => [Array.isArray(plan.ignored), Array.isArray(plan.overridden)])),
)
check(
  '四协议都不静默吞掉配置键（provider 要么进 body 要么进 ignored）',
  protocolPlans.every((plan) => 'provider' in plan.body || plan.ignored.includes('provider')),
  JSON.stringify(protocolPlans.map((plan) => ({ body: 'provider' in plan.body, ignored: plan.ignored }))),
)
check(
  '同一键不会既记 ignored 又记 overridden',
  protocolPlans.every((plan) => plan.overridden.every((key) => !plan.ignored.includes(key))),
  JSON.stringify(protocolPlans.map((plan) => [plan.ignored, plan.overridden])),
)

// 配置版本 2：旧出厂额外参数迁移、用户自改的保留、短 Key 不回显
check('配置版本号升到 2', configSrc.CONFIG_VERSION === 2, String(configSrc.CONFIG_VERSION))
check(
  '旧出厂额外参数迁移成只留 provider',
  configSrc.coerceSettings({ extraJson: configSrc.LEGACY_DEFAULT_EXTRA_JSON }).extraJson === configSrc.DEFAULT_EXTRA_JSON,
  configSrc.coerceSettings({ extraJson: configSrc.LEGACY_DEFAULT_EXTRA_JSON }).extraJson,
)
check(
  '用户自改的额外参数原样保留',
  configSrc.coerceSettings({ extraJson: '{"seed":7}' }).extraJson === '{"seed":7}',
  configSrc.coerceSettings({ extraJson: '{"seed":7}' }).extraJson,
)
check('短 Key（<=6 字符）只给固定掩码，不回显', configSrc.maskKey('sk-123') === '••••', configSrc.maskKey('sk-123'))

// ------------------------------------------------------------- 收尾
//
// `/generate` 的上限测试必须**在关服务器之前**跑（它要打真实 HTTP）。
const overSized = await hit('POST', '/dsh-creative/generate', {
  body: { config: {}, request: { prompt: 'x'.repeat(33 * 1024 * 1024) } },
})
check(
  '生图：超过 32MB 的请求体被拒（4xx，且没有打到上游）',
  overSized.status >= 400 && overSized.status < 500,
  `${overSized.status} ${String(overSized.body?.code ?? '')}`,
)

await new Promise((resolve) => server.close(resolve))

check('卸载回调可用（effect 返回了 disposer）', disposersRun.length > 0, `${disposersRun.length} 个`)
try {
  for (const dispose of disposersRun) dispose()
  check('disposer 执行后路由清空', routes.length === 0, `剩 ${routes.length} 条`)
} catch (error) {
  check('disposer 执行不抛错', false, String(error))
}

// ------------------------------------------------ 路由安全围栏（2026-12-01 批 4）
//
// 这是「只允许本机同源、挡住 DNS 重绑定、防跨站拿 Key」的唯一闸门，旧自检对它零覆盖
// （只有一条「本机请求没被误拒」）。这里伪造 req 对象逐条打三条判据。

const fakeReq = (over = {}) => ({
  socket: { remoteAddress: over.address ?? '127.0.0.1' },
  headers: {
    host: over.host ?? '127.0.0.1:4867',
    ...(over.origin === undefined ? {} : { origin: over.origin }),
    ...(over.site === undefined ? {} : { 'sec-fetch-site': over.site }),
  },
})
check('围栏：环回 + 同源 → 放行', mod.isLoopbackRequest(fakeReq()) === true)
check('围栏：非环回对端 → 拒绝', mod.isLoopbackRequest(fakeReq({ address: '192.168.1.9' })) === false)
check('围栏：Host 是外网域名（DNS 重绑定）→ 拒绝', mod.isLoopbackRequest(fakeReq({ host: 'evil.example.com' })) === false)
check('围栏：跨站 Origin → 拒绝', mod.isLoopbackRequest(fakeReq({ origin: 'https://evil.example.com' })) === false)
check('围栏：sec-fetch-site=cross-site → 拒绝', mod.isLoopbackRequest(fakeReq({ site: 'cross-site' })) === false)
check('围栏：Host 头缺失 → 拒绝', mod.isLoopbackRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }) === false)

/** 一个只吐一次的 async iterable（模拟 IncomingMessage）。 */
const bodyReq = (payload) => ({
  async *[Symbol.asyncIterator]() { yield Buffer.from(payload, 'utf8') },
})
const parsedBody = await mod.readJsonBody(bodyReq('{"a":1}'))
check('读体：正常 JSON 解出对象', parsedBody?.a === 1, JSON.stringify(parsedBody))
const overLimit = await mod.readJsonBody(bodyReq('{"a":1}'), 4)
check('读体：超过 maxBytes 返回 undefined', overLimit === undefined, JSON.stringify(overLimit))
const notJson = await mod.readJsonBody(bodyReq('not-json'))
check('读体：非 JSON 返回 undefined', notJson === undefined, JSON.stringify(notJson))

// ------------------------------------------------ 缩略图服务路径（2026-12-01 批 4）
//
// 旧断言「没缓存返回 undefined」在 readThumbBytes 恒返回 undefined 时**也为真**——
// 于是把缩略图功能整个弄废也不会有任何测试变红。这里造一个真文件再删，两个方向都钉住。

// 缩略图落在数据目录下（沙箱外不可写），这里临时把 home 指到系统临时目录。
const prevHome = process.env.DSH_IMAGEGEN_HOME
const thumbHome = await mkdtemp(path.join(tmpdir(), 'thumb-probe-'))
process.env.DSH_IMAGEGEN_HOME = thumbHome
try {
  const thumbProbeId = `smoke-thumb-${Date.now()}`
  const thumbProbePath = mod.thumbPathOf(thumbProbeId)
  await mkdir(path.dirname(thumbProbePath), { recursive: true })
  await writeFile(thumbProbePath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
  const thumbHit = await mod.readThumbBytes(thumbProbeId)
  check('缩略图：文件存在时读得到字节', thumbHit !== undefined && thumbHit.length === 4, String(thumbHit?.length))
  /*
   * 注意：`readThumbBytes` 有进程内缓存（THUMB_CACHE_LIMIT 张），删掉文件后同一个 id
   * 仍会命中缓存 —— 所以「没有缓存时返回 undefined」必须用一个**从没读过**的 id 来验。
   * 旧断言用「随机 id」恰好满足，但配上恒 undefined 的实现也全绿，等于没测到磁盘读取。
   */
  const thumbMissingId = `smoke-thumb-missing-${Date.now()}`
  const thumbMiss = await mod.readThumbBytes(thumbMissingId)
  check('缩略图：从没见过的 id 返回 undefined（不凭空造）', thumbMiss === undefined, String(thumbMiss?.length))
} finally {
  if (prevHome === undefined) delete process.env.DSH_IMAGEGEN_HOME
  else process.env.DSH_IMAGEGEN_HOME = prevHome
  await rm(thumbHome, { recursive: true, force: true })
}

// ------------------------------------------------ 四协议请求体（2026-12-01 批 4）
//
// 旧自检只断言「ignored/overridden 是数组」和 gemini 的顶层键名，openai 的 body / URL /
// auth 头全裸：把 response_format 改 url、URL 改 /images/edits、quality 改名都能全绿。
// 这里钉住四协议各自真正会发出去的东西。

const geminiPlan2 = providersSrc.planGeneration(
  { ...baseInput, references: ['data:image/png;base64,AAAA'] },
  planSettings('gemini', '{}'),
  'sk-gemini',
  undefined,
)
check('gemini：URL 指向 :generateContent 且带模型名', /\/models\/smoke\/model:generateContent$/u.test(geminiPlan2.url), geminiPlan2.url)
check('gemini：鉴权走 x-goog-api-key', geminiPlan2.headers['x-goog-api-key'] === 'sk-gemini', JSON.stringify(geminiPlan2.headers))
const geminiParts = geminiPlan2.body.contents?.[0]?.parts ?? []
check('gemini：正文进 parts[].text', geminiParts[0]?.text === 'smoke', JSON.stringify(geminiParts[0]))
check(
  'gemini：参考图进 inline_data（mime + base64）',
  geminiParts.some((part) => part.inline_data?.mime_type === 'image/png' && typeof part.inline_data?.data === 'string'),
  JSON.stringify(geminiParts.slice(1)),
)
check(
  'gemini：responseModalities 是 ["IMAGE"]',
  JSON.stringify(geminiPlan2.body.generationConfig?.responseModalities) === '["IMAGE"]',
  JSON.stringify(geminiPlan2.body.generationConfig),
)

const openaiPlan2 = providersSrc.planGeneration(baseInput, planSettings('openai', '{}'), 'sk-openai', undefined)
check('openai：URL 指向 /images/generations', /\/images\/generations$/u.test(openaiPlan2.url), openaiPlan2.url)
check(
  'openai：鉴权走 Authorization: Bearer',
  (openaiPlan2.headers.authorization ?? openaiPlan2.headers.Authorization) === 'Bearer sk-openai',
  JSON.stringify(openaiPlan2.headers),
)
check('openai：要求 b64_json', openaiPlan2.body.response_format === 'b64_json', JSON.stringify(openaiPlan2.body.response_format))
check(
  'openrouter / custom：走 /images',
  providersSrc.planGeneration(baseInput, planSettings('custom', '{}'), 'k', undefined).url.endsWith('/images'),
)
check(
  'openrouter：走 /images',
  providersSrc.planGeneration(baseInput, planSettings('openrouter', '{}'), 'k', undefined).url.endsWith('/images'),
)

// ------------------------------------------------ 生图请求体上限（2026-12-01 批 4）
//
// `/generate` 整条链路旧自检零覆盖（host-smoke 头注释自述不测它）。这里至少钉住
// 「33 MB 的请求体在进上游之前就被拒」—— 若上限被去掉，这个请求会真的去调上游。
// 注意：这段必须放在**关服务器之前**，所以写在「收尾」段开头（见文件末）。

console.log()
if (failures.length > 0) {
  console.error(`${failures.length} 项失败：`)
  for (const line of failures) console.error(`  - ${line}`)
  process.exitCode = 1
} else {
  console.log('宿主实跑自检全绿')
}
