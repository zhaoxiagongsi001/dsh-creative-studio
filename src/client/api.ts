/**
 * 真后端：打宿主路由 `/dsh-creative/*`。
 *
 * 这是 {@link Backend} 的生产实现 —— UI 不认识它，只认识接口，所以接上它
 * 不需要改任何组件（这是阶段 2 就留好的缝）。`mock.ts` 已删除：留着两份实现
 * 迟早会出现「改了一边、界面看起来正常、其实没生效」。
 *
 * 三条纪律：
 *   1. **明文 Key 只出现在 PUT 的请求体里**，进去就没了 —— 读回来的配置里
 *      只有 `hasKey` / `keyHint`。前端任何地方都不缓存明文。
 *   2. **路径只在这一处拼**。宿主侧同一张表在 `src/index.ts` 的 `API` 里，
 *      `scripts/host-check.mjs` 会断言两边字面一致。
 *   3. **失败要能读懂**。宿主回 `{ ok: false, code, message }`，这里原样抛出
 *      那句 message —— 面板把它显示给用户，不做二次美化。
 */
import { DEFAULT_CONFIG } from './defaults.ts'
import { billingOfCode } from '../shared/billing.ts'
import {
  GenerateError,
  type ActiveModelResult,
  type Backend,
  type GeneratedImage,
  type GenerateRequest,
  type HostLogEntry,
  type HostLogs,
  type ImageParams,
  type ImportDraftRequest,
  type ImportDraftResult,
  type ModelCapabilities,
  type ModelOption,
  type PanelConfig,
  type PanelDraft,
  type ReferenceSlotPlan,
  type ParameterField,
  type Protocol,
  type ProviderOption,
  type ReferenceRange,
  type ReverseCardGroup,
  type ReverseImages,
  type ReverseOptions,
  type ReverseResult,
  type ReverseSkillStatus,
} from './types.ts'

/**
 * 宿主路由（相对路径，不带前导斜杠）。
 *
 * 与 `src/index.ts` 的 `API` 表一一对应。刻意写相对形式：DSH 可能被反代挂在
 * 前缀下（`https://host/app/dsh/`），根绝对路径会绕过前缀直接 404 ——
 * 这正是 `dshmarket` 踩过的坑（#345）。
 */
const ROUTES = {
  config: 'dsh-creative/config',
  models: 'dsh-creative/models',
  capabilities: 'dsh-creative/capabilities',
  history: 'dsh-creative/history',
  imageDetail: 'dsh-creative/detail',
  generate: 'dsh-creative/generate',
  save: 'dsh-creative/save',
  open: 'dsh-creative/open',
  logs: 'dsh-creative/logs',
  draft: 'dsh-creative/draft',
  import: 'dsh-creative/import',
  reverse: 'dsh-creative/reverse',
  cards: 'dsh-creative/cards',
  activeModel: 'dsh-creative/active-model',
  skill: 'dsh-creative/skill',
} as const

/** 请求头里的 JSON 类型。 */
const JSON_HEADERS = { 'content-type': 'application/json' }

/**
 * 把一个相对路由解析成当前页面挂载点下的绝对路径。
 *
 * 锚点是 `document.baseURI`（宿主实际服务 UI 的那个目录），不是 `location.pathname`
 * —— dsh 的 Web UI 不做路径路由，所以 `pathname` 不能当挂载点用。
 * @param route - {@link ROUTES} 里的相对路径。
 * @returns 可直接喂给 `fetch` 的路径。
 */
export function apiPath(route: string): string {
  const relative = route.replace(/^\/+/, '')
  if (typeof document === 'undefined') return `/${relative}`
  const base = document.baseURI
  if (typeof base !== 'string' || base === '') return `/${relative}`
  try {
    /*
     * **必须保留 search**（2026-11-21 评审 CL-01）。
     *
     * 旧写法只回 `u.pathname`，把 `?model=…` / `?limit=…` / `?format=text` 整段丢掉了，
     * 而这三个 query 都是宿主明确要读的：
     *   · `/capabilities?model=` → 宿主回 400「缺少 model 参数」，调用方又是 catch{} 静默，
     *     于是报价 / 参数表 / 参考图上限长期走兜底，界面上看不出来；
     *   · `/logs?limit=` → 退回默认 200 行；
     *   · `/logs?format=text` → 下载拿到 JSON 而不是 .txt。
     * pathname 与 search 分开取再拼，别用 `u.toString()`：后者会把 base 的 origin 也带回来，
     * 在反代挂前缀的场景反而把前缀写死。
     */
    const url = new URL(relative, base)
    return `${url.pathname}${url.search}`
  } catch {
    return `/${relative}`
  }
}

/** 可读的错误文本。 */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 宿主路由返回的业务失败，附带机器可读的 code。 */
export class HostRouteError extends Error {
  /** 宿主给的错误码，如 `bad-extra-json`。 */
  readonly code: string
  /** HTTP 状态码（网络层失败时为 0）。 */
  readonly status: number
  /**
   * 宿主附带的诊断行（`/generate` 失败时给）。
   *
   * 这是「看不全」的补丁：上游只说一句 `HTTP 400 …`，而这几行告诉用户
   * 「我们实际发了哪些字段、裁掉了什么、日志文件在哪」。
   */
  readonly diagnostics: string[]

  constructor(message: string, code: string, status: number, diagnostics: string[] = []) {
    super(message)
    this.name = 'HostRouteError'
    this.code = code
    this.status = status
    this.diagnostics = diagnostics
  }
}

/**
 * 打一次宿主路由，返回 `ok: true` 的响应体。
 *
 * 网络层失败（宿主半边没挂上、路由 404、非 JSON 响应）统一抛
 * {@link HostRouteError}：调用方只需要处理一种错误形状。
 * @param route - 相对路由。
 * @param init - fetch 参数。
 * @returns 解析后的响应对象。
 */
async function callHost(route: string, init?: RequestInit): Promise<Record<string, unknown>> {
  const path = apiPath(route)
  let response: Response
  try {
    response = await fetch(path, { headers: { accept: 'application/json' }, ...init })
  } catch (error) {
    throw new HostRouteError(`连不上宿主路由 ${path}：${messageOf(error)}`, 'network', 0)
  }

  let body: unknown
  try {
    body = await response.json()
  } catch {
    throw new HostRouteError(
      `宿主路由 ${path} 返回了非 JSON（HTTP ${response.status}）—— 多半是路由没挂上，被 SPA 兜底处理了`,
      'non-json',
      response.status,
    )
  }
  if (typeof body !== 'object' || body === null) {
    throw new HostRouteError(`宿主路由 ${path} 返回了非对象响应`, 'bad-shape', response.status)
  }

  const record = body as Record<string, unknown>
  if (record.ok !== true) {
    const message = typeof record.message === 'string' && record.message !== ''
      ? record.message
      : `宿主路由 ${path} 拒绝了请求（HTTP ${response.status}）`
    const code = typeof record.code === 'string' ? record.code : 'unknown'
    const diagnostics = Array.isArray(record.diagnostics)
      ? record.diagnostics.filter((item): item is string => typeof item === 'string')
      : []
    throw new HostRouteError(message, code, response.status, diagnostics)
  }
  return record
}

// -------------------------------------------------------------- 响应收敛

/** 取字符串字段，缺省时回退。 */
function asString(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback
}

/** 协议取值守卫。 */
function isProtocol(value: unknown): value is Protocol {
  return value === 'openrouter' || value === 'openai' || value === 'gemini' || value === 'custom'
}

/** 输出格式取值守卫。`svg` 是上游矢量化模型唯一接受的格式。 */
function isOutputFormat(value: unknown): value is PanelConfig['outputFormat'] {
  return value === 'png' || value === 'jpeg' || value === 'webp' || value === 'svg'
}

/**
 * 字符串数组守卫（「技能裁掉的章节」清单）。
 *
 * 空数组合法（= 技能全文加载），所以不能用「非空」当守卫；只要每一项都是字符串就收。
 * 数组里混进非字符串说明宿主那边被手改过，这时整条当**未知**处理（不回传），
 * 而不是猜一个值写回去 —— 见 `toOutboundConfig` 的增量语义说明。
 */
function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

/** 张数区间（缺省 0/0 = 不支持参考图）。 */
function toReferenceRange(raw: unknown): ReferenceRange {
  const source = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const num = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  const min = num(source.min)
  return { min, max: Math.max(min, num(source.max)) }
}

/**
 * 把宿主回的配置收敛成 {@link PanelConfig}。
 *
 * 宽松：字段缺失/类型不对就退回默认值。宿主已经校验过一遍，这里只是不让一个
 * 意外字段把整个面板打成白屏。
 * @param raw - 响应里的 `config`。
 * @returns 面板可直接用的配置。
 */
export function toPanelConfig(raw: unknown): PanelConfig {
  const source = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  return {
    protocol: isProtocol(source.protocol) ? source.protocol : DEFAULT_CONFIG.protocol,
    baseUrl: asString(source.baseUrl, DEFAULT_CONFIG.baseUrl),
    // 这两个字段**只信宿主**：hasKey 是布尔、keyHint 是掩码，明文根本到不了这里。
    hasKey: source.hasKey === true,
    keyHint: asString(source.keyHint, ''),
    model: asString(source.model, DEFAULT_CONFIG.model),
    autoSaveDir: asString(source.autoSaveDir, DEFAULT_CONFIG.autoSaveDir),
    extraJson: typeof source.extraJson === 'string' ? source.extraJson : DEFAULT_CONFIG.extraJson,
    timeoutSec: typeof source.timeoutSec === 'number' && Number.isFinite(source.timeoutSec)
      ? source.timeoutSec
      : DEFAULT_CONFIG.timeoutSec,
    outputFormat: isOutputFormat(source.outputFormat) ? source.outputFormat : DEFAULT_CONFIG.outputFormat,
    // 反推技能的两个字段（CL-02：宿主一直在回，客户端两个方向都丢了）。
    // 只在宿主**确实给了合法值**时才收，缺字段 / 形状不对就留 `undefined` ——
    // 这个「没有」本身是要回传给调用方的信息，不能拿默认值冒充已知值。
    ...(typeof source.reverseSkillDir === 'string' ? { reverseSkillDir: source.reverseSkillDir } : {}),
    ...(isStringArray(source.reverseSkillDropSections)
      ? { reverseSkillDropSections: [...source.reverseSkillDropSections] }
      : {}),
  }
}

/**
 * 取出要发给宿主的字段。
 *
 * 刻意**丢掉** `hasKey` / `keyHint`：那是宿主算出来的状态，前端回传只会制造
 * 「谁说了算」的歧义。明文 Key 走 `plainKey` 参数，是另一条独立通道。
 *
 * 反推技能的两个字段（CL-02）**只在客户端真的读到过时才带**：宿主 `PUT /config`
 * 是增量语义，没出现过的字段它会保留磁盘上的原值；反过来，硬塞 `undefined`
 * （序列化成 `null` 的通道）或塞一个默认值，就会把用户自己配的技能目录 / 裁章节
 * 悄悄清掉 —— 这正是本缺陷「读不到、存回去也被覆盖」的另一半。
 * @param config - 面板配置。
 * @returns 只含宿主可写字段的对象。
 */
export function toOutboundConfig(config: PanelConfig): Record<string, unknown> {
  const outbound: Record<string, unknown> = {
    protocol: config.protocol,
    baseUrl: config.baseUrl,
    model: config.model,
    autoSaveDir: config.autoSaveDir,
    extraJson: config.extraJson,
    timeoutSec: config.timeoutSec,
    outputFormat: config.outputFormat,
  }
  // 已知才带：`''`（= 默认技能目录）和 `[]`（= 全文加载）都是**合法值**，必须原样回传。
  if (typeof config.reverseSkillDir === 'string') outbound.reverseSkillDir = config.reverseSkillDir
  if (isStringArray(config.reverseSkillDropSections)) {
    outbound.reverseSkillDropSections = [...config.reverseSkillDropSections]
  }
  return outbound
}

/**
 * 收敛「模型可配置参数表」。
 *
 * 每个字段都要过一遍类型守卫才收：宿主已经按字段规格表组装过，但这里是最后一道
 * 防线 —— 一个形状不对的字段会让参数行渲染成空白控件，比整行不显示更难排查。
 * @param raw - 响应里的 `parameters`。
 * @returns 可渲染的参数字段；形状不对的条目直接丢弃。
 */
export function toParameters(raw: unknown): ParameterField[] {
  if (!Array.isArray(raw)) return []
  const controls = ['select', 'count', 'number', 'toggle', 'text']
  const valueTypes = ['string', 'integer', 'boolean']
  const out: ParameterField[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const source = item as Record<string, unknown>
    const name = asString(source.name, '')
    if (name === '') continue
    const control = controls.includes(asString(source.control, '')) ? asString(source.control, '') as ParameterField['control'] : 'text'
    const valueType = valueTypes.includes(asString(source.valueType, ''))
      ? asString(source.valueType, '') as ParameterField['valueType']
      : 'string'
    const num = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) ? value : undefined
    const values = Array.isArray(source.values)
      ? source.values.filter((entry): entry is string => typeof entry === 'string')
      : undefined
    out.push({
      name,
      label: asString(source.label, name),
      control,
      valueType,
      group: source.group === 'advanced' ? 'advanced' : 'output',
      ...values === undefined || values.length === 0 ? {} : { values },
      ...num(source.min) === undefined ? {} : { min: num(source.min)! },
      ...num(source.max) === undefined ? {} : { max: num(source.max)! },
      clearable: source.clearable === true,
      default: asString(source.default, ''),
      hint: asString(source.hint, ''),
    })
  }
  return out
}

/** 参数候选值表（五项都必须是字符串数组）。 */
function toOptions(raw: unknown): ModelOption['options'] {
  const source = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const list = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  return {
    aspectRatio: list(source.aspectRatio),
    resolution: list(source.resolution),
    count: list(source.count),
    quality: list(source.quality),
    outputFormat: list(source.outputFormat),
  }
}

/**
 * 收敛模型列表。
 *
 * 没有 `id` 的条目直接丢弃 —— 一个 id 为空的模型会让下拉框出现一个选不中的幽灵项。
 * @param raw - 响应里的 `models`。
 * @returns 可用的模型候选。
 */
export function toModelOptions(raw: unknown): ModelOption[] {
  if (!Array.isArray(raw)) return []
  const out: ModelOption[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue
    const source = item as Record<string, unknown>
    if (typeof source.id !== 'string' || source.id === '') continue
    out.push({
      id: source.id,
      caps: Array.isArray(source.caps) ? source.caps.filter((cap): cap is string => typeof cap === 'string') : [],
      price: asString(source.price, ''),
      supportsReferences: source.supportsReferences === true,
      references: toReferenceRange(source.references),
      options: toOptions(source.options),
      parameters: toParameters(source.parameters),
      supportsStreaming: source.supportsStreaming === true,
    })
  }
  return out
}

/* ------------------------------------------------------- 生成旁路信息（P2-3） */

/**
 * 一次生成里宿主如实交代、但**不属于任何一张图**的三份清单。
 *
 * 2026-11-29 起宿主在 `/generate` 的响应体里回它们（与 `src/index.ts` 的 `writeJson`
 * 同一份形状）：
 *  - `dropped`：模型不声明 / 取值不合法，**没发出去**的字段；
 *  - `overridden`：发出去了、但值不是面板上那个（被「额外参数」里的非面板字段改掉）；
 *  - `ignored`：A 方案落地后**面板本次提交的字段优先**，配置里同名字段被忽略的键。
 *
 * 它们只在「刚生成完」这一屏有意义（历史条目只记自己那张图的 `sentFields`），
 * 所以挂在 `run.image` 上单程传递，不进 `types.ts` 的持久形状。
 */
export interface GenerateNotice {
  dropped: string[]
  overridden: string[]
  ignored: string[]
}

/**
 * 旁路信息的属性名。
 *
 * 刻意用非枚举属性挂到图上（见 {@link attachGenerateNotice}）：图片对象会被并进
 * `history`、可能被别处 `JSON.stringify` / 展开拷贝，多一个可枚举键就有机会漏进
 * 落盘或快照里 —— 而它不是图片的固有字段。
 */
const GENERATE_NOTICE_KEY = '__generateNotice'

/**
 * 把三份清单挂到图片对象上（不改图的可枚举形状）。
 *
 * 挂在图上而不是另开一份模块状态：它的生命周期**恰好等于** `RunState.done` 里那张图 ——
 * 面板卸载重挂、切模式回来，只要执行体还停在 done，摘要就还在；下一次生成 / 取消 / 清空
 * 自然带走，不用额外清理。
 * @param image - `createHttpBackend().generate()` 造出来的那张图（调用方独占的新对象）。
 * @param notice - 三份清单。
 * @returns 同一个对象（方便链式返回）。
 */
function attachGenerateNotice(image: GeneratedImage, notice: GenerateNotice): GeneratedImage {
  try {
    Object.defineProperty(image, GENERATE_NOTICE_KEY, {
      value: notice,
      enumerable: false,
      configurable: true,
    })
  } catch {
    // defineProperty 被拒绝（理论上不会，图片是普通对象）：摘要显示不出来而已，
    // 绝不能因为它让一次已经出图并计费的生成被判失败。
  }
  return image
}

/**
 * 读回一张图上挂着的生成旁路信息。
 * @param image - `run.image`（历史条目上不会附带）。
 * @returns 三份清单；没有（老宿主 / 刷新后重放的状态）时 undefined。
 */
export function generateNoticeOf(image: GeneratedImage | undefined): GenerateNotice | undefined {
  if (image === undefined) return undefined
  const notice = (image as GeneratedImage & { [GENERATE_NOTICE_KEY]?: GenerateNotice })[GENERATE_NOTICE_KEY]
  if (typeof notice !== 'object' || notice === null) return undefined
  return notice
}

/** 收敛「字符串数组」型清单：非数组 → 空数组，非字符串项丢弃。 */
function toNoticeList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((item): item is string => typeof item === 'string' && item !== '')
}

/**
 * 收敛一张图（历史条目 / 生成结果同形）。
 * @param raw - 宿主给的图对象。
 * @returns 可渲染的图；结构不成形时返回 undefined（该条目被跳过）。
 */
export function toImage(raw: unknown): GeneratedImage | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const source = raw as Record<string, unknown>
  const id = typeof source.id === 'string' && source.id !== '' ? source.id : undefined
  if (id === undefined) return undefined
  // `imageUrl` 是宿主给的**相对路径**，这里按挂载点解析 —— 反代挂前缀也取得到图。
  const imageUrl = typeof source.imageUrl === 'string' && source.imageUrl !== ''
    ? apiPath(source.imageUrl)
    : undefined
  const model = asString(source.model, '')
  const params = toImageParams(source.params)
  const sentFields = toStringMap(source.sentFields)
  const referenceCount = typeof source.referenceCount === 'number' && Number.isFinite(source.referenceCount)
    ? Math.max(0, Math.round(source.referenceCount))
    : undefined
  return {
    id,
    art: asString(source.art, 'a'),
    ...imageUrl === undefined ? {} : { imageUrl },
    size: asString(source.size, ''),
    ...typeof source.cost === 'number' && Number.isFinite(source.cost) ? { cost: source.cost } : {},
    seconds: typeof source.seconds === 'number' && Number.isFinite(source.seconds) ? source.seconds : 0,
    prompt: asString(source.prompt, ''),
    aspectRatio: asString(source.aspectRatio, '1:1'),
    resolution: asString(source.resolution, '1K'),
    createdAt: typeof source.createdAt === 'number' && Number.isFinite(source.createdAt) ? source.createdAt : Date.now(),
    ...typeof source.savedPath === 'string' && source.savedPath !== '' ? { savedPath: source.savedPath } : {},
    ...typeof source.autoSavedPath === 'string' && source.autoSavedPath !== '' ? { autoSavedPath: source.autoSavedPath } : {},
    ...typeof source.count === 'number' && Number.isFinite(source.count) && source.count > 1 ? { count: source.count } : {},
    // ---- 2026-10-11 新增：这张图当时用的是哪个模型、哪些参数。
    // 老条目没有这些键 —— 界面按「升级前的记录」降级，不用空对象冒充。
    ...model === '' ? {} : { model },
    ...params === undefined ? {} : { params },
    ...sentFields === undefined ? {} : { sentFields },
    ...referenceCount === undefined ? {} : { referenceCount },
  }
}

/**
 * 收敛「当时用的参数」。
 * @param raw - 宿主给的 `params`。
 * @returns 参数快照；结构不成形时返回 undefined（当作老条目）。
 */
/**
 * 这张图是否带完整字段（提示词 / 参数 / 落盘路径）。
 *
 * 2026-11-17 起 `/history` 只回摘要，点开某张才取详情。判断「要不要再取一次」时
 * **不能看 `prompt !== ''`**：提示词为空的老图会被误判成摘要、每次点击多发一次请求
 * （OCR 评审 M2）。这里看的是只有完整形状才有的字段。
 *
 * @param image - 列表项或详情对象。
 * @returns 带完整字段时 true。
 */
export function hasFullDetail(image: GeneratedImage): boolean {
  return image.savedPath !== undefined || image.params !== undefined || image.prompt !== ''
}

export function toImageParams(raw: unknown): ImageParams | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const source = raw as Record<string, unknown>
  const count = typeof source.count === 'number' && Number.isFinite(source.count) ? Math.max(1, Math.round(source.count)) : 1
  return {
    aspectRatio: asString(source.aspectRatio, ''),
    resolution: asString(source.resolution, ''),
    count,
    quality: asString(source.quality, ''),
    extra: toStringMap(source.extra) ?? {},
  }
}

/** 收敛一个「字符串 → 字符串」的扁平表；不是对象时返回 undefined。 */
function toStringMap(raw: unknown): Record<string, string> | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'string') out[key] = value
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = String(value)
    else if (typeof value === 'boolean') out[key] = String(value)
  }
  return out
}

/**
 * 草稿里「用户手改过」的字段表（P2-4，A 方案的输出格式跟随）。
 *
 * 键 = 请求体字段名（`output_format` / `aspect_ratio` / …），值恒为 `true`。
 * 语义只有一条：**手改过的字段以面板为准，没改过的字段让配置里的值优先**
 * （收敛逻辑在 `ImageGenPanel.tsx` 的 `snapExtra()`）。
 *
 * 它是**可选**的：旧草稿 / 旧宿主没有这个键 = 一个都没改过，此时配置值生效 ——
 * 这正是升级后老用户第一次进面板想看到的行为。
 */
export type DraftTouched = Record<string, true>

/**
 * 收敛草稿里的 `touchedFields`。
 *
 * 只认值为 `true` 的键（或任意真值），键名限长、条数限量：这份表会被拼进请求体，
 * 被手改过的草稿文件不该能凭它撑大请求 / 制造怪键。
 * @param raw - 草稿里的 `touchedFields`。
 * @returns 干净的字段表；形状不对时 `{}`。
 */
function toTouchedFields(raw: unknown): DraftTouched {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}
  const out: DraftTouched = {}
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= 64) break
    if (!value) continue
    if (name === '' || name.length > 64) continue
    out[name] = true
  }
  return out
}

/**
 * 读出一份草稿里「用户手改过的字段」。
 *
 * 单独做成函数而不是加进 `PanelDraft` 接口：`types.ts` 本轮有别的写入方，
 * 而这条信息**只影响收敛策略**、不被任何界面直接渲染，旁路读取冲突面最小。
 * @param draft - 宿主回的 / 内存里的草稿。
 * @returns 字段表；旧草稿没有这个键时 `{}`（= 都没动过）。
 */
export function touchedFieldsOf(draft: PanelDraft | undefined): DraftTouched {
  if (draft === undefined) return {}
  const raw = (draft as PanelDraft & { touchedFields?: DraftTouched }).touchedFields
  return raw === undefined ? {} : { ...raw }
}

/** 收敛一份草稿。
 * @param raw - 宿主给的 `draft`（`null` = 还没有草稿）。
 * @returns 草稿；没有/结构不成形时返回 undefined。
 */
export function toPanelDraft(raw: unknown): PanelDraft | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const source = raw as Record<string, unknown>
  const params = (typeof source.params === 'object' && source.params !== null ? source.params : {}) as Record<string, unknown>
  const draft: PanelDraft = {
    prompt: asString(source.prompt, ''),
    params: {
      aspectRatio: asString(params.aspectRatio, ''),
      resolution: asString(params.resolution, ''),
      count: asString(params.count, '1') || '1',
      quality: asString(params.quality, ''),
    },
    extra: toStringMap(source.extra) ?? {},
    lastGeneratedPrompt: asString(source.lastGeneratedPrompt, ''),
    // 舞台恢复用的那根引用。旧宿主 / 旧草稿文件里没有这个键 → 空串 = 不恢复舞台。
    lastImageId: asString(source.lastImageId, ''),
    // 外部导入待面板消费的参考图。宿主已经收敛过一遍（条数/单张上限），这里是最后
    // 一道防线：过滤掉非字符串与非 data URL，免得一个坏值让参考图槽渲染成裂图。
    pendingReferences: toPendingReferences(source.pendingReferences),
    // 参考图角色标签（`1 面部` 这种）。旧宿主 / 旧草稿没有这个键 → `[]`。
    referenceSlots: toReferenceSlots(source.referenceSlots),
    updatedAt: typeof source.updatedAt === 'number' && Number.isFinite(source.updatedAt) ? source.updatedAt : 0,
  }
  /*
   * P2-4：把「手改过的字段」旁路挂上去（只在这一份里非空时才挂）。
   * 挂在返回对象上（而不是塞进 `PanelDraft` 接口）有两个好处：
   *  - 旧草稿没有这个键 → 读出来的对象上就没有这个属性，`touchedFieldsOf()` 给 `{}`；
   *  - `applyPendingImport` 的 `{ ...draft }` 回写会原样带着它，不会把「用户改过哪个」
   *    在导入参考图那一次往返里悄悄丢掉。
   */
  const touched = toTouchedFields(source.touchedFields)
  if (Object.keys(touched).length > 0) {
    ;(draft as PanelDraft & { touchedFields?: DraftTouched }).touchedFields = touched
  }
  return draft
}

/**
 * 收敛草稿里的参考图角色标签。
 *
 * 与宿主 `coerceReferenceSlots` 同口径（角色三种、编号 1–16、label 非空、编号不重排），
 * 这里再收一遍是因为草稿文件可能被手改过，而标签错位比没标签更误导。
 */
function toReferenceSlots(raw: unknown): ReferenceSlotPlan[] {
  if (!Array.isArray(raw)) return []
  const roles: ReferenceSlotPlan['role'][] = ['shared', 'own', 'face', 'clothing', 'pose']
  const out: ReferenceSlotPlan[] = []
  const seen = new Set<number>()
  for (const item of raw) {
    if (out.length >= MAX_PENDING_REFERENCES) break
    if (typeof item !== 'object' || item === null) continue
    const source = item as Record<string, unknown>
    const index = typeof source.index === 'number' && Number.isInteger(source.index) ? source.index : 0
    if (index < 1 || index > MAX_PENDING_REFERENCES || seen.has(index)) continue
    if (typeof source.role !== 'string' || !roles.includes(source.role as ReferenceSlotPlan['role'])) continue
    const label = asString(source.label, '').trim().slice(0, 24)
    if (label === '') continue
    const parts = Array.isArray(source.parts)
      ? source.parts.filter((p): p is string => typeof p === 'string').slice(0, 4)
      : undefined
    seen.add(index)
    out.push({
      index,
      role: source.role as ReferenceSlotPlan['role'],
      label,
      needFullBody: source.needFullBody === true,
      ...(parts !== undefined && parts.length > 0 ? { parts } : {}),
    })
  }
  return out
}

/** 客户端侧 `pendingReferences` 的兜底上限（与 `Composer.tsx` 的网关硬限同值）。 */
const MAX_PENDING_REFERENCES = 16

/** 客户端侧单张参考图的字符上限（与 `Composer.tsx` 的 `MAX_REFERENCE_BYTES` 同值）。 */
const MAX_PENDING_REFERENCE_CHARS = 4 * 1024 * 1024

/**
 * 收敛「待生效参考图」。
 * @param raw - 宿主草稿里的 `pendingReferences`。
 * @returns data URL 数组；不是数组时返回 `[]`（旧草稿的正常形态）。
 */
function toPendingReferences(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const item of raw) {
    if (out.length >= MAX_PENDING_REFERENCES) break
    if (typeof item !== 'string') continue
    if (!item.startsWith('data:image/')) continue
    if (item.length > MAX_PENDING_REFERENCE_CHARS) continue
    out.push(item)
  }
  return out
}

/**
 * 收敛模型能力明细。
 * @param raw - 响应里的 `capabilities`。
 * @returns 面板可直接用的能力对象；缺字段时给安全默认。
 */
export function toCapabilities(raw: unknown): ModelCapabilities {
  const source = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
  const providerOptions: ProviderOption[] = []
  if (Array.isArray(source.providerOptions)) {
    for (const item of source.providerOptions) {
      if (typeof item !== 'object' || item === null) continue
      const entry = item as Record<string, unknown>
      const slug = asString(entry.slug, '')
      if (slug === '') continue
      providerOptions.push({ slug, name: asString(entry.name, slug), params: strings(entry.params) })
    }
  }
  return {
    model: asString(source.model, ''),
    price: asString(source.price, ''),
    supportsReferences: source.supportsReferences === true,
    caps: strings(source.caps),
    providers: strings(source.providers),
    passthrough: strings(source.passthrough),
    providerOptions,
    // 拿不到这个字段时按「可用」处理（老宿主 / 其他协议）—— 宁可放行一次必失败的调用，
    // 也不要因为字段缺失就把模型全标成不可用。
    available: source.available !== false,
    references: toReferenceRange(source.references),
    referencesDeclaredMax: typeof source.referencesDeclaredMax === 'number' && Number.isFinite(source.referencesDeclaredMax)
      ? Math.max(0, Math.round(source.referencesDeclaredMax))
      : 0,
    options: toOptions(source.options),
    parameters: toParameters(source.parameters),
    supportsStreaming: source.supportsStreaming === true,
  }
}

/**
 * 收敛一条宿主日志（级别不认识就按 info 记）。
 * @param raw - 宿主给的条目。
 * @returns 可渲染的日志；没有正文时返回 undefined（该条被跳过）。
 */
export function toLogEntry(raw: unknown): HostLogEntry | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const source = raw as Record<string, unknown>
  const text = asString(source.text, '')
  if (text === '') return undefined
  const level = source.level === 'warn' || source.level === 'error' ? source.level : 'info'
  return {
    seq: typeof source.seq === 'number' && Number.isFinite(source.seq) ? source.seq : 0,
    at: asString(source.at, ''),
    level,
    text,
  }
}

// ------------------------------------------------------------------ 后端
/**
 * 造一个打宿主路由的后端。
 * @returns 生产用 {@link Backend} 实现。
 */
export function createHttpBackend(): Backend {
  return {
    async loadConfig(signal) {
      const body = await callHost(ROUTES.config, signal === undefined ? {} : { signal })
      return toPanelConfig(body.config)
    },

    async saveConfig(config, plainKey, signal) {
      // 明文 Key 只在这一次 PUT 里存在。空串 = 不改动已有的 Key。
      const body = await callHost(ROUTES.config, {
        method: 'PUT',
        headers: JSON_HEADERS,
        body: JSON.stringify({ config: toOutboundConfig(config), apiKey: plainKey }),
        ...signal === undefined ? {} : { signal },
      })
      return toPanelConfig(body.config)
    },

    async listModels(_config, signal) {
      const body = await callHost(ROUTES.models, signal === undefined ? {} : { signal })
      return {
        models: toModelOptions(body.models),
        ...typeof body.note === 'string' && body.note !== '' ? { note: body.note } : {},
      }
    },

    async modelCapabilities(_config, modelId, resolution, signal) {
      const query = new URLSearchParams({ model: modelId })
      if (resolution !== undefined && resolution !== '') query.set('resolution', resolution)
      const body = await callHost(`${ROUTES.capabilities}?${query.toString()}`, signal === undefined ? {} : { signal })
      return toCapabilities(body.capabilities)
    },

    async generate(config, request: GenerateRequest, signal) {
      const started = Date.now()
      try {
        const body = await callHost(ROUTES.generate, {
          method: 'POST',
          headers: JSON_HEADERS,
          body: JSON.stringify({ config: toOutboundConfig(config), request }),
          ...signal === undefined ? {} : { signal },
        })
        const image = toImage(body.image)
        if (image === undefined) {
          // 宿主回了 200 但结构读不懂：请求确实发出去了，上游可能已出图计费。
          throw new GenerateError('生成失败', '宿主返回的图片结构不完整（缺少 id）', 'unknown')
        }
        const count = typeof body.count === 'number' && Number.isFinite(body.count) ? body.count : 1
        const result: GeneratedImage = {
          ...image,
          ...count > 1 ? { count } : {},
          seconds: image.seconds > 0 ? image.seconds : Math.round((Date.now() - started) / 1000),
        }
        // P2-3：三份清单跟着这张图回面板，供结果条下方的「本次已忽略 / 已覆盖」摘要用。
        // 老宿主没有这三个键 → 三个空数组（摘要不渲染），行为与改动前一致。
        return attachGenerateNotice(result, {
          dropped: toNoticeList(body.dropped),
          overridden: toNoticeList(body.overridden),
          ignored: toNoticeList(body.ignored),
        })
      } catch (error) {
        // 宿主拒绝 / 网络失败 / 上游报错，全都变成面板能直接展示的「生成失败 + 原文」。
        if (error instanceof GenerateError) throw error
        const code = error instanceof HostRouteError ? error.code : 'unknown'
        const lines = [messageOf(error), `（code: ${code}）`]
        // 诊断行是宿主给的「我到底发了什么」—— 直接摊在错误卡片里，
        // 用户不用去翻日志就能判断是不是参数没发对。
        if (error instanceof HostRouteError && error.diagnostics.length > 0) {
          lines.push('', '本次请求的实际参数：', ...error.diagnostics.map((line) => `· ${line}`))
        }
        // 这几类 code 表示请求已经发出去了（只是没拿到结果），上游可能已扣费；
        // 面板据此把「本次未计费」换成「以账单为准」，不要给出错误的账单承诺。
        // 判定表在 shared/billing.ts，有离线断言（scripts/persist-check.mjs）。
        throw new GenerateError('生成失败', lines.join('\n'), billingOfCode(code))
      }
    },

    async listHistory(signal) {
      const body = await callHost(ROUTES.history, signal === undefined ? {} : { signal })
      if (!Array.isArray(body.images)) return []
      return body.images.map(toImage).filter((image): image is GeneratedImage => image !== undefined)
    },

    /**
     * 单张图的完整字段（2026-11-17）。
     *
     * 历史列表为了瘦身只回精简字段（146 张实测 500 KB → 几十 KB），
     * 点开某张要回填提示词与参数时用这里取全文。取不到就返回 undefined（界面按降级处理）。
     */
    async imageDetail(id, signal) {
      const body = await callHost(`${ROUTES.imageDetail}/${encodeURIComponent(id)}`, signal === undefined ? {} : { signal })
      return toImage(body.image)
    },

    async saveImage(id, target, signal) {
      const body = await callHost(ROUTES.save, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ id, ...target === undefined ? {} : { target } }),
        ...signal === undefined ? {} : { signal },
      })
      const savedPath = typeof body.savedPath === 'string' ? body.savedPath : ''
      if (savedPath === '') throw new HostRouteError('宿主没有返回保存路径', 'bad-shape', 200)
      return savedPath
    },

    async openImage(id, signal) {
      const body = await callHost(ROUTES.open, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ id }),
        ...signal === undefined ? {} : { signal },
      })
      return typeof body.path === 'string' ? body.path : ''
    },

    async fetchLogs(limit = 200, signal) {
      const body = await callHost(`${ROUTES.logs}?limit=${encodeURIComponent(String(limit))}`, signal === undefined ? {} : { signal })
      const raw = Array.isArray(body.entries) ? body.entries : []
      return {
        entries: raw.map(toLogEntry).filter((entry): entry is HostLogEntry => entry !== undefined),
        file: asString(body.file, ''),
        dir: asString(body.dir, ''),
        count: typeof body.count === 'number' && Number.isFinite(body.count) ? body.count : raw.length,
      }
    },

    async loadDraft(signal) {
      const body = await callHost(ROUTES.draft, signal === undefined ? {} : { signal })
      return toPanelDraft(body.draft)
    },

    async saveDraft(draft, signal) {
      try {
        const body = await callHost(ROUTES.draft, {
          method: 'PUT',
          headers: JSON_HEADERS,
          body: JSON.stringify({ draft }),
          ...signal === undefined ? {} : { signal },
        })
        return body.ok === true
      } catch {
        // 草稿落盘失败不打扰用户：宿主已经记了 warn 日志，面板照常能用，
        // 而且下一次改动会再试一遍。**不能抛** —— 抛出去会打断正在打字的人。
        return false
      }
    },
    async importDraft(request: ImportDraftRequest, signal?: AbortSignal): Promise<ImportDraftResult> {
      const body = await callHost(ROUTES.import, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify(request),
        ...signal === undefined ? {} : { signal },
      })
      const draft = toPanelDraft(body.draft)
      // 和别的路由不同，这里**不能**静默降级：导入方要靠返回值确认「面板下次挂载
      // 真能拿到这些内容」，回一个空壳等于让它以为成功了。
      if (draft === undefined) {
        throw new HostRouteError('宿主没有返回导入后的草稿', 'bad-shape', 200)
      }
      return { draft, path: asString(body.path, '') }
    },
    async reverse(images: ReverseImages, options: ReverseOptions, signal?: AbortSignal): Promise<ReverseResult> {
      // 反推可能跑满几分钟：这里不做额外超时（自己再定一个只会和宿主的时间打架），
      // 但要**如实**把宿主的失败码与原文交回界面 —— 失败态的可读性全靠它。
      const body = await callHost(ROUTES.reverse, {
        method: 'POST',
        headers: JSON_HEADERS,
        body: JSON.stringify({ images, options }),
        ...signal === undefined ? {} : { signal },
      })
      const result: ReverseResult = {
        ok: body.ok === true,
        ...typeof body.text === 'string' ? { text: body.text } : {},
        ...typeof body.chars === 'number' ? { chars: body.chars } : {},
        ...typeof body.provider === 'string' ? { provider: body.provider } : {},
        ...typeof body.model === 'string' ? { model: body.model } : {},
        ...typeof body.routeSource === 'string' ? { routeSource: body.routeSource } : {},
        ...typeof body.type === 'string' ? { type: body.type } : {},
        ...typeof body.typeSource === 'string'
          ? { typeSource: body.typeSource as 'model' | 'inferred' | 'none' }
          : {},
        ...Array.isArray(body.warnings)
          ? { warnings: body.warnings.filter((item: unknown): item is string => typeof item === 'string') }
          : {},
        ...typeof body.elapsedMs === 'number' ? { elapsedMs: body.elapsedMs } : {},
        // v0.3.0：参考图分工（界面提示 + 生图槽标签 + 生成前校验都靠它）。
        ...typeof body.mode === 'string' ? { mode: body.mode as 'copy' | 'replace' | 'create' } : {},
        ...Array.isArray(body.referencePlan)
          ? {
              referencePlan: body.referencePlan.filter(
                (item: unknown): item is NonNullable<ReverseResult['referencePlan']>[number] =>
                  typeof item === 'object' && item !== null,
              ),
            }
          : {},
        ...Array.isArray(body.referenceLabels)
          ? { referenceLabels: body.referenceLabels.filter((item: unknown): item is string => typeof item === 'string') }
          : {},
        ...typeof body.referenceHint === 'string' ? { referenceHint: body.referenceHint } : {},
        ...typeof body.code === 'string' ? { code: body.code } : {},
        ...typeof body.message === 'string' ? { message: body.message } : {},
      }
      return result
    },
    async loadCards(signal?: AbortSignal): Promise<{ groups: ReverseCardGroup[]; message?: string }> {
      try {
        const body = await callHost(ROUTES.cards, { method: 'GET', ...signal === undefined ? {} : { signal } })
        if (body.ok !== true) {
          return { groups: [], message: asString(body.message, '卡片库读取失败') }
        }
        const groups = Array.isArray(body.groups) ? body.groups as ReverseCardGroup[] : []
        return { groups }
      } catch (error) {
        // 卡片只是锦上添花：读不到不该让反推整块不可用。
        return { groups: [], message: error instanceof Error ? error.message : String(error) }
      }
    },
    async reverseSkill(signal?: AbortSignal): Promise<ReverseSkillStatus> {
      try {
        const body = await callHost(ROUTES.skill, { method: 'GET', ...signal === undefined ? {} : { signal } })
        return {
          ok: body.ok === true,
          ...typeof body.ready === 'boolean' ? { ready: body.ready } : {},
          ...typeof body.dir === 'string' ? { dir: body.dir } : {},
          ...body.source === 'config' || body.source === 'default' || body.source === 'test'
            ? { source: body.source as 'config' | 'default' | 'test' }
            : {},
          ...Array.isArray(body.files)
            ? {
                files: body.files.filter(
                  (item: unknown): item is { name: string; bytes: number } =>
                    typeof item === 'object' && item !== null
                    && typeof (item as { name?: unknown }).name === 'string'
                    && typeof (item as { bytes?: unknown }).bytes === 'number',
                ),
              }
            : {},
          ...typeof body.totalBytes === 'number' ? { totalBytes: body.totalBytes } : {},
          ...typeof body.updatedAt === 'number' ? { updatedAt: body.updatedAt } : {},
          ...typeof body.message === 'string' ? { message: body.message } : {},
        }
      } catch (error) {
        // 技能状态只用于显示：读不到不该让反推不可用。
        return { ok: false, message: error instanceof Error ? error.message : String(error) }
      }
    },
    async activeModel(signal?: AbortSignal): Promise<ActiveModelResult> {
      try {
        const body = await callHost(ROUTES.activeModel, { method: 'GET', ...signal === undefined ? {} : { signal } })
        const result: ActiveModelResult = {
          ok: body.ok === true,
          ...typeof body.provider === 'string' ? { provider: body.provider } : {},
          ...typeof body.model === 'string' ? { model: body.model } : {},
          ...typeof body.kind === 'string' ? { kind: body.kind as 'chat' } : {},
          ...typeof body.code === 'string' ? { code: body.code } : {},
          ...typeof body.message === 'string' ? { message: body.message } : {},
        }
        return result
      } catch (error) {
        // 拿不到当前模型是**硬失败**，不能伪造：如实回 ok:false，界面据此禁用反推。
        return { ok: false, code: 'active-model-unreachable', message: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

export { ROUTES }
