/**
 * 生图面板的共享类型。
 *
 * 这些类型刻意按「宿主路由会返回什么」来定，而不是按某个后端实现来定 ——
 * 阶段 3 把实现从 mock 换成真 fetch 时，UI 一行都没改。
 */

/** 生图协议。各家接口形式不同，所以这是配置项而非硬编码。 */
export type Protocol = 'openrouter' | 'openai' | 'gemini' | 'custom'

/**
 * 输出图片格式。
 *
 * `svg` 是**必须的**：上游 6 个矢量化模型（`recraft/*-vector`）的
 * `output_format` 枚举只有 `["svg"]`，发别的都是越界值。
 */
export type OutputFormat = 'png' | 'jpeg' | 'webp' | 'svg'

/** 参考图张数区间（`min >= 1` = 必须给底图，是「改图专用」模型）。 */
export interface ReferenceRange {
  min: number
  max: number
}

/** 一个 provider 允许透传的私有参数（key 就是它的 slug）。 */
export interface ProviderOption {
  /** 作 `provider.options[<slug>]` 的键；**带区域/variant 后缀，必须按接口返回的用**。 */
  slug: string
  /** 展示名。 */
  name: string
  /** 允许透传的参数名。 */
  params: string[]
}

/**
 * 一个模型参数在界面上的规格。
 *
 * 为什么不能直接用 `supported_parameters` 渲染：它的描述符只说明**声明形状**
 * （`enum` / `range` / `boolean`），而**形状不等于值类型** ——
 * `seed: {type:'boolean'}` 是说「支持 seed 这个字段」，值其实是整数；
 * `size: {type:'boolean'}` 同理，值是字符串（`"2K"` / `"2048x2048"`）。
 * 所以「控件形态 / 值类型 / 中文标签」由宿主侧的字段规格表补齐，
 * 只有取值来源（枚举值 / 区间）来自上游。
 *
 * 这张表是**按模型变**的：选 A 模型可能是「比例 + 分辨率 + 张数」，
 * 选 B 模型可能是「尺寸 + 背景 + 种子」。界面完全由它驱动。
 */
export interface ParameterField {
  /** 请求体字段名，如 `n` / `resolution` / `background`。 */
  name: string
  /** 中文标签。 */
  label: string
  /** 控件形态。 */
  control: 'select' | 'count' | 'number' | 'toggle' | 'text'
  /** 写进请求体时的值类型。 */
  valueType: 'string' | 'integer' | 'boolean'
  /** 分组：`output` = 输出规格（常态展示），`advanced` = 高级。 */
  group: 'output' | 'advanced'
  /** `select` / `count` 的候选值（只来自该模型自己的声明）。 */
  values?: string[]
  /** `number` 的区间。 */
  min?: number
  /** `number` 的区间。 */
  max?: number
  /** 留空是否等于「不发这个字段」。 */
  clearable: boolean
  /** 首次见到该字段时用的值；`''` = 默认不发。 */
  default: string
  /** 一句说明。 */
  hint: string
}

/** 面板配置。对应宿主 `~/.dsh/dsh-imagegen-panel/config.json` 的**可下发部分**。 */
export interface PanelConfig {
  protocol: Protocol
  /** 各协议基础地址。OpenRouter 默认 https://openrouter.ai/api/v1 */
  baseUrl: string
  /**
   * Key 是否已在宿主侧配置好。
   *
   * 注意这里是 **boolean 而不是 key 本身** —— 宿主路由只回 `hasKey`，
   * 明文永不下发到浏览器。阶段 3 的实现必须守住这条。
   */
  hasKey: boolean
  /** Key 的掩码尾串，仅用于让用户确认「配的是哪一把」。宿主提供。 */
  keyHint: string
  /** 默认模型 id，如 google/gemini-3-pro-image */
  model: string
  /** 出图后自动落盘目录 */
  autoSaveDir: string
  /** 高级：原样透传给提供商的额外 JSON */
  extraJson: string
  /** 超时秒数 */
  timeoutSec: number
  outputFormat: OutputFormat
  /**
   * 反推技能目录（老板 2026-11-16：技能升级不该改代码）。
   *
   * 空串 = 默认 `$DSH_HOME/skills/image-prompt-reverse`；也可写技能名或绝对路径。
   * 宿主每次反推都重新扫描该目录的 `SKILL.md` + `references/*.md`。
   *
   * **为什么是可空的（CL-02）**：宿主 `GET /config` 的 `PublicConfig` 会回这个字段，
   * 但客户端旧版整条链路都没接它 —— 读出来永远是空、存回去也不带。补链路时不能给它
   * 塞默认值当「已知值」：宿主 `PUT /config` 是**增量**语义（只应用出现过的字段），
   * 客户端没真的读到就硬回一个默认值，会把宿主磁盘上那份真实配置覆盖掉。
   * 所以 `undefined` 是**有含义**的：表示「客户端不知道，回传时不要提这个字段」。
   */
  reverseSkillDir?: string
  /**
   * 反推技能里**要裁掉的章节标题**（宿主默认 `['工作流程']`；空数组 = 全文加载）。
   *
   * 按章节标题匹配而不是行号，技能升级后顺序变了也指得准。可空语义同上：缺字段即
   * `undefined`，回传时省略整个字段，交给宿主保留它自己那份值；空数组是**合法值**
   * （= 全文加载），必须原样回传，不能当成「没配」丢掉。
   */
  reverseSkillDropSections?: string[]
}

/** 可选生图模型（阶段 4 由 `GET /images/models` 动态拉取）。 */
export interface ModelOption {
  id: string
  /** 能力标签，如「图生图」「1:1…21:9」 */
  caps: string[]
  /** 展示用价格，如 `$0.039/张` */
  price: string
  /** 是否支持参考图（图生图）。不支持时 UI 应禁用参考图槽。 */
  supportsReferences: boolean
  /**
   * 参考图张数区间。
   *
   * 为什么不能写死一个上限：实测 59 个模型的上限从 **1 到 20** 都有，其中 15 个
   * 只允许 1 张；另有 5 个 `min >= 1`（不给底图就是非法请求）。
   */
  references: ReferenceRange
  /**
   * 该模型支持的参数候选值。
   *
   * 关键设计：比例 / 分辨率 / 张数 / 质量 / 输出格式的候选值是**模型能力驱动**的，
   * 不是硬编码。阶段 4 从 `GET /images/models/<id>/endpoints` 的
   * `supported_parameters` 生成（key 缺失 = 不支持；`outputFormat` 为空数组表示
   * 该模型不声明这个字段，发过去只会被忽略）。
   */
  options: {
    aspectRatio: string[]
    resolution: string[]
    count: string[]
    quality: string[]
    outputFormat: string[]
  }
  /**
   * 该模型可配置的参数表 —— **界面就是按它渲染的**。
   *
   * 与 `options` 的关系：同一份事实的两种形态。`options` 只覆盖固定的四项
   * （比例/分辨率/张数/质量），是「没有能力表的协议」那条老路用的；
   * `parameters` 覆盖该模型声明的**全部**字段，选不同模型就长不一样。
   */
  parameters: ParameterField[]
  /** 顶层 `supports_streaming`（`stream` 不在 `supported_parameters` 里）。 */
  supportsStreaming: boolean
}

/** 一次生成的请求参数。 */
export interface GenerateRequest {
  prompt: string
  model: string
  aspectRatio: string
  resolution: string
  count: number
  quality: string
  /** 参考图的 data URL（图生图）。空数组 = 纯文生图。 */
  references: string[]
  /**
   * 模型驱动表单收集到的其它字段（键 = 请求体字段名，值一律字符串）。
   *
   * 键的集合完全由所选模型的 `parameters` 决定。空串 = 用户没填 → 宿主不发这个字段。
   */
  extra?: Record<string, string>
}

/** 一张生成的图。 */
export interface GeneratedImage {
  id: string
  /** 占位图形变体键（历史里的种子数据 / 无真图时用）。 */
  art: string
  /**
   * 真图的地址（宿主 `/dsh-creative/image/<id>`，已按挂载点解析成绝对路径）。
   *
   * 阶段 4 起是真图；`art` 只在没有它时才被渲染成占位插画。
   */
  imageUrl?: string
  /** 像素尺寸，展示用 */
  size: string
  /** OpenRouter 返回的 `usage.cost`（美元）。失败/未计费时为 undefined。 */
  cost?: number
  /** 生成耗时（秒） */
  seconds: number
  prompt: string
  aspectRatio: string
  resolution: string
  createdAt: number
  /** 落盘在宿主数据目录里的完整路径（`~/.dsh/dsh-imagegen-panel/out/…`） */
  savedPath?: string
  /**
   * **自动另存到工作区目录**后的完整路径（配置了「自动保存目录」时才有）。
   *
   * 与 `savedPath` 的区别：`savedPath` 是插件的仓库，`autoSavedPath` 是用户配的那个目录 ——
   * 也就是他真正会去找图的地方。界面上优先显示后者。
   */
  autoSavedPath?: string
  /** 同一次生成实际落盘的张数（`n > 1` 时大于 1）。 */
  count?: number
  /**
   * 生成这张图时用的模型。
   *
   * 面板**不会**因为点了一条历史记录就切模型（老板拍板：设置区的模型不动），
   * 所以这个值只用来在结果行里如实告诉用户「这张是哪个模型生的」。
   * 2026-10-11 之前的历史条目没有这一项。
   */
  model?: string
  /** 生成时面板上的参数（回填参数区用）。老条目没有。 */
  params?: ImageParams
  /**
   * **真正发给上游**的标量字段（结果行显示用）。
   *
   * 与 {@link GeneratedImage.params} 的差别是刻意的：面板值可能被配置里那段
   * 「额外参数」JSON 覆盖，也可能因为该模型不声明而被裁掉；显示这一份才不是骗人。
   */
  sentFields?: Record<string, string>
  /** 参考图张数（参考图的 data URL 本身不落盘）。 */
  referenceCount?: number
}

/**
 * 一张图「当时用的参数」。
 *
 * 键与 {@link GenerateRequest} 的字段对齐：`aspectRatio` / `resolution` / `count` /
 * `quality` 是四个一等字段，其余在 `extra` 里（键 = 请求体字段名）。
 */
export interface ImageParams {
  aspectRatio: string
  resolution: string
  count: number
  quality: string
  extra: Record<string, string>
}

/**
 * 面板草稿（宿主 `<数据目录>/draft.json`）。
 *
 * 它跨 DSH 重启活着，所以「首次进入面板时提示词该不该在」这条规则可以在重启后
 * 照样成立：`prompt` 与 `lastGeneratedPrompt` 不同 = 有一份没生成过的草稿。
 */
export interface PanelDraft {
  /** 输入框里的提示词。 */
  prompt: string
  /** 参数区的取值（`ParamState` 的原样）。 */
  params: { aspectRatio: string; resolution: string; count: string; quality: string }
  /** 模型驱动表单里那些额外字段。 */
  extra: Record<string, string>
  /** 最后一次**成功生成**用的提示词。 */
  lastGeneratedPrompt: string
  /**
   * 最后一次**成功生成**的那张图的 id（`''` = 还没有 / 已清空）。
   *
   * 面板重挂载（切会话再回来）或 DSH 重启后，舞台靠它把那张图找回来 ——
   * 见 `ImageGenPanel.tsx` 的 `stageImageIdFor()`。旧版本落的盘里没有这个键，
   * 解析时按空串处理（= 舞台不恢复，其余行为不变）。
   */
  lastImageId: string
  /**
   * 外部导入**待面板消费**的参考图（data URL 数组）。
   *
   * 生命周期只有「导入 → 下一次面板挂载」这一段：面板读到就把它们搬进内存的参考图槽，
   * 并立刻回写一份 `[]` 清空（见 `ImageGenPanel.tsx` 的 `applyPendingImport`）。
   * 旧宿主 / 旧草稿文件没有这个键 → 客户端解析成 `[]`（= 没有待生效导入）。
   */
  pendingReferences?: string[]
  /**
   * 反推交接过来的**参考图角色标签**（`1 面部` / `2 服装` / `3 姿态`）。
   *
   * 与反推侧 Δ 的 `referencePlan` 同源（需求 FR-7.3）：面板拿它给参考图槽打标签，
   * 于是「提示词说参考图 2、槽里却是第 1 张」这种错位从结构上不可能发生。
   * 只在两次挂载之间短暂存在（与 `pendingReferences` 同生命周期），旧草稿没有这个键。
   */
  referenceSlots?: ReferenceSlotPlan[]
  /** 服务端写入时间（毫秒）；`0` = 还没有草稿。 */
  updatedAt: number
}

/**
 * 一张生图参考图的角色标签（需求 FR-7.3 / FR-7.4）。
 *
 * 由反推侧 `Delta.referencePlan` 派生，经草稿交接到生图面板；宿主只做形状收敛，
 * **不重新推导编号** —— 编号只有一处定义，复制一份就会漂。
 */
export interface ReferenceSlotPlan {
  /** 编号（1 起，连续）。 */
  index: number
  /**
   * 新结果（2026-12-19 重构）：`shared` = 共用的主参考图；`own` = 某部位单独参考图。
   * 旧归档里可能还是 `face` / `clothing` / `pose` —— 能读就照原标签显示。
   */
  role: 'shared' | 'own' | 'face' | 'clothing' | 'pose'
  /** 槽位标签文字：新结果 `主参考图（脸·身材）` / `服装参考图`；旧归档 `面部` / `人物` …。 */
  label: string
  /** 旧归档的「要能看清全身」标记；新结果没有这个语义（只兼容读取）。 */
  needFullBody?: boolean
  /** 这张图承担哪些部位（新结果才有）：face / body / clothing / pose。 */
  parts?: string[]
}

/**
 * 一次外部导入的请求体（`POST /dsh-creative/import`）。
 *
 * 由**另一个插件**（反推工作台）构造并发送；面板自己不调它，但 `Backend.importDraft()`
 * 是给「将来也想从面板侧触发导入」留的同一份形参。
 */
export interface ImportDraftRequest {
  /** 要送进输入框的提示词（必填，`''` 合法 = 只导入参考图）。 */
  prompt: string
  /**
   * 参考图 data URL（`data:image/…`）。
   *
   * 硬约束：单张 ≤ 4 MB 字符、最多 16 张、合计 ≤ 20 M 字符 —— 与客户端
   * `Composer.tsx` 的 `MAX_REFERENCE_BYTES` / `GLOBAL_MAX_REFERENCES` /
   * `MAX_REFERENCES_TOTAL_CHARS` 同一口径。**请在导入方先下采样**（长边 2048）：
   * 宿主不会替你压图，超限的项会被静默丢弃。
   */
  references?: string[]
  /**
   * 参考图角色标签（可选）。
   *
   * 反推交接时带上它，生图面板就能把第 1/2/3 张标成「面部 / 服装 / 姿态」，
   * 并在生成前按张数校验（需求 FR-7.3 / FR-7.4）。不传 = 面板照旧显示「底图」。
   */
  referenceSlots?: ReferenceSlotPlan[]
  /** 参数覆盖（只认这四项，缺的沿用当前草稿；`count` 是字符串）。 */
  params?: Partial<Pick<PanelDraft['params'], 'aspectRatio' | 'resolution' | 'count' | 'quality'>>
  /**
   * 最后一次「成功生成」用的提示词。
   *
   * 一般**别传**。坑在这里：面板进场规则是 `prompt === lastGeneratedPrompt` → 输入框显示空，
   * 所以宿主要保证两者不同 —— 不传（或传了与 `prompt` 相同的值）时宿主一律落成空串。
   * 详见 `IMPORT-API.md`。
   */
  lastGeneratedPrompt?: string
}

/** 一次外部导入的结果。 */
export interface ImportDraftResult {
  /** 落盘后的草稿（含 `pendingReferences`，面板下次挂载会消费掉）。 */
  draft: PanelDraft
  /** 草稿文件绝对路径（真机排查用）。 */
  path: string
}

/** 一个模型的权威能力明细（`GET /capabilities` 的返回体）。 */
export interface ModelCapabilities {
  model: string
  /** 展示用价格，如 `$0.041/张（1k）`。上游算不出时为空串。 */
  price: string
  supportsReferences: boolean
  caps: string[]
  /** 提供该模型的 provider 名（如 Google AI Studio）。 */
  providers: string[]
  /** 允许透传的额外字段（「额外参数」提示用）。 */
  passthrough: string[]
  /** 每个 provider 的 slug 与可透传参数 —— 拼 `provider.options` 的键就在这儿。 */
  providerOptions: ProviderOption[]
  /** 该模型当前有没有可服务的通道。false = 调了必失败，UI 应拦住。 */
  available: boolean
  /** 参考图张数区间。 */
  references: ReferenceRange
  /**
   * 模型自己声明的参考图上限（未按网关全局 `maxItems: 16` 收敛）。
   *
   * 大于 `references.max` 时界面要解释差额：模型说 20 张、接口只收 16 张。
   */
  referencesDeclaredMax: number
  options: ModelOption['options']
  /**
   * 该模型可配置的参数表（endpoint 级并集，比列表接口更权威）。
   *
   * 界面用它渲染参数行；为空数组表示拿不到能力表（非 OpenRouter 协议），
   * 那时退化成固定的四项。
   */
  parameters: ParameterField[]
  /** 是否有任何 endpoint 原生支持 SSE。 */
  supportsStreaming: boolean
}

/** 面板的一次生成状态机。 */
export type RunState =
  | { kind: 'idle' }
  | { kind: 'running'; startedAt: number }
  | { kind: 'done'; image: GeneratedImage }
  /**
   * `billing: 'unknown'` 用于「请求发出去了但没等到结果」（刷新/关窗打断）：
   * 这种情况下上游可能已经出图并扣费，不能再断言「本次未计费」。
   */
  | { kind: 'error'; message: string; detail: string; billing?: 'unknown' }

/** 生成失败时抛出的错误，携带面向用户的原始报错文本。 */
export class GenerateError extends Error {
  /** 提供商返回的原始报错，原样展示给用户（如 OpenRouter 的 402 文案）。 */
  readonly detail: string

  /**
   * 计费口径存疑时标 `'unknown'`。
   *
   * 超时 / 上游 5xx / 链路中断都属于「请求已经发出去，但没拿到结果」——上游可能
   * 已经出图并扣费。明确的前置校验失败（没选模型、提示词空）才是确定未计费。
   */
  readonly billing?: 'unknown'

  constructor(message: string, detail: string, billing?: 'unknown') {
    super(message)
    this.name = 'GenerateError'
    this.detail = detail
    this.billing = billing
  }
}

/** UI 需要的后端能力面。阶段 3 起由 `api.ts`（打宿主 `/dsh-creative/*`）实现。 */
export interface Backend {
  /**
   * 读配置。
   * @param signal - 卸载/切换面板时取消在飞请求。
   */
  loadConfig(signal?: AbortSignal): Promise<PanelConfig>
  /**
   * 保存配置。
   *
   * `plainKey` 是**独立通道**：它只在这一次调用里存在，宿主吞掉它、只回掩码。
   * 空串表示「不改动已有的 Key」—— 面板从来不持有明文，所以也无法回传明文。
   * @param config - 配置字段（`hasKey` / `keyHint` 由宿主决定，会被忽略）。
   * @param plainKey - 新输入的明文 Key，空串 = 不改。
   * @param signal - 取消在飞请求。
   * @returns 宿主归一化后的配置（含新的 `hasKey` / `keyHint`）。
   */
  saveConfig(config: PanelConfig, plainKey: string, signal?: AbortSignal): Promise<PanelConfig>
  /**
   * 拉模型候选（候选值由上游 `supported_parameters` 驱动）。
   *
   * `note` 用于「这个协议根本没有能力表」这类如实说明（OpenAI / Gemini / 自定义）——
   * 面板会把它显示出来，而不是假装「拉到 0 个模型」。
   */
  listModels(config: PanelConfig, signal?: AbortSignal): Promise<{ models: ModelOption[]; note?: string }>
  /**
   * 拉某个模型的权威能力与定价。
   *
   * 模型列表接口不含定价，所以选中模型后再单独拉一次 —— 换来的是界面上那句
   * `$0.041/张（1k）` 是真报价，而不是编的。
   * @param config - 当前配置（提供 Base URL）。
   * @param modelId - 模型 id，如 `google/gemini-3-pro-image`。
   * @param resolution - 当前分辨率档位，用于挑对应档位的报价。
   * @param signal - 取消在飞请求。
   */
  modelCapabilities(config: PanelConfig, modelId: string, resolution?: string, signal?: AbortSignal): Promise<ModelCapabilities>
  /** 生成一张图。 */
  generate(config: PanelConfig, request: GenerateRequest, signal?: AbortSignal): Promise<GeneratedImage>
  /** 历史列表（阶段 4 起读宿主索引，最新在前）。列表只含精简字段。 */
  listHistory(signal?: AbortSignal): Promise<GeneratedImage[]>
  /** 单张图的完整字段（提示词 / 参数 / 落盘路径）：列表精简后点开某张时按需取。 */
  imageDetail(id: string, signal?: AbortSignal): Promise<GeneratedImage | undefined>
  /**
   * 把某张图另存一份到目录（面板上的「保存」按钮）。
   *
   * 目标只给**目录**，文件名由宿主决定 —— 用户给一个没有扩展名的完整路径之后，
   * 自己都认不出是什么格式。
   * @param id - 图片 id。
   * @param target - 目标目录；省略时用配置里的「自动保存目录」。
   * @param signal - 取消在飞请求。
   * @returns 落地后的完整路径。
   */
  saveImage(id: string, target?: string, signal?: AbortSignal): Promise<string>
  /**
   * 用**系统默认程序**打开某张图的本地原图。
   *
   * 这件事只能由宿主做：浏览器最多下载或新开标签页，起不来老板的看图工具。
   * 宿主回的是那张图的绝对路径，面板拿它拼提示文案。
   * @param id - 图片 id。
   * @param signal - 取消在飞请求。
   * @returns 被打开的绝对路径。
   */
  openImage(id: string, signal?: AbortSignal): Promise<string>
  /**
   * 读宿主侧日志（面板「查看日志」抽屉）。
   *
   * 为什么要有这条：桌面版 DSH 没有可见的宿主控制台（宿主进程的 stdout 没人接），
   * `console.log` 里的东西老板根本看不到。日志改由宿主留一份缓冲 + 落盘，这里取回来
   * 直接渲染在面板里 —— 排查不再依赖一个不存在的窗口。
   * @param limit - 取最后 N 条。
   * @param signal - 取消在飞请求。
   */
  fetchLogs(limit?: number, signal?: AbortSignal): Promise<HostLogs>
  /**
   * 读面板草稿。
   *
   * 返回 `undefined` = 还没有草稿（宿主回了 `draft: null`，或这条路由不可用）——
   * 两种情况对面板是同一个意思：不要拿内存里的旧状态冒充「我上次写的东西」。
   * @param signal - 取消在飞请求。
   */
  loadDraft(signal?: AbortSignal): Promise<PanelDraft | undefined>
  /**
   * 写面板草稿（边打字边自动落盘，失败不致命）。
   *
   * 失败**不抛**：草稿丢一份不该弹一个错误框打断用户，宿主侧已经记了 warn 日志。
   * @param draft - 要落盘的草稿。
   * @param signal - 取消在飞请求。
   * @returns 是否写成功（给自检与将来的「草稿没存上」提示用）。
   */
  saveDraft(draft: PanelDraft, signal?: AbortSignal): Promise<boolean>
  /**
   * 把「提示词 + 参考图 + 参数」一次性导入面板（`POST /dsh-creative/import`）。
   *
   * 这是**给另一个插件用的通道**（反推工作台确认提示词后调它，再 `selectPanel('imagegen')`
   * 切过去）。与 {@link Backend.saveDraft} 的差别：body 上限放宽到 28 MB 装得下参考图，
   * 并且宿主会把 `lastGeneratedPrompt` 与 prompt 强制写成不同值 —— 否则面板进场会
   * 判「上次生成过」而显示空输入框。
   * @param request - 提示词、参考图 data URL、参数覆盖。
   * @param signal - 取消在飞请求。
   * @returns 落盘后的草稿 + 文件路径；失败照常抛 {@link HostRouteError}。
   */
  importDraft(request: ImportDraftRequest, signal?: AbortSignal): Promise<ImportDraftResult>
  /**
   * 反推：**一到三张图** + 一组选项 → 六段提示词（`POST /dsh-creative/reverse`）。
   *
   * 第一张永远是原图；可选再带「服饰参考图」「姿态参考图」—— 反推模型当场把它们的
   * 角色信息写成文字，生图阶段不再为这两项贴图（老板 2026-11-16 定的口径）。
   *
   * 长操作（实测 10–40 秒）：调用方**必须**传 `signal` 以便用户取消；
   * 宿主侧另有超时兜底，超时回 `code: 'timeout'` 而不是永远 pending。
   * @param images - 原图必填，服饰 / 姿态参考图可选（data URL）。
   * @param options - 换人 / 服装 / 锁定 / 卡片 / NSFW / 方言。
   * @param signal - 取消在飞请求。
   */
  reverse(images: ReverseImages, options: ReverseOptions, signal?: AbortSignal): Promise<ReverseResult>
  /**
   * 读建议卡片库（`GET /dsh-creative/cards`，6 组约 60 张）。
   *
   * 读不到不算失败：宿主回 `ok:false` 时这里返回空组 + 说明文字，
   * 界面照常可用（卡片只是锦上添花，不该拖垮反推主流程）。
   */
  loadCards(signal?: AbortSignal): Promise<{ groups: ReverseCardGroup[]; message?: string }>
  /**
   * 读反推技能状态（`GET /dsh-creative/skill`）。
   *
   * 界面用它显示「技能加载了几个文件、什么时候更新的」—— 老板 2026-11-16 要求技能
   * 可配置且**可见**：技能缺失时不再静默退化，而是当场告诉用户。
   */
  reverseSkill(signal?: AbortSignal): Promise<ReverseSkillStatus>
  /**
   * 读 DSH 当前配置的**聊天模型**（`GET /dsh-creative/active-model`）。
   *
   * 反推走聊天模型做多模态读图，不是生图模型。界面在反推前显示它，
   * 让老板知道「现在会用哪个模型」。读不到时返回 `ok:false` + 原因，
   * 界面据此禁用反推按钮 —— 绝不伪造一个模型名。
   */
  activeModel(signal?: AbortSignal): Promise<ActiveModelResult>
}

/** 当前聊天模型探测结果。 */
export interface ActiveModelResult {
  ok: boolean
  /** provider id，如 `workbuddy`。 */
  provider?: string
  /** 模型 id，如 `hy4free`。 */
  model?: string
  /** 固定 `chat`，用来和生图模型区分。 */
  kind?: 'chat'
  /** 失败码（如 `no-active-model`）。 */
  code?: string
  /** 失败的人话原因。 */
  message?: string
}

/** 一条宿主日志（形状由 `src/log-store.ts` 的 `LogEntry` 决定）。 */
export interface HostLogEntry {
  seq: number
  /** 本地时间 `2026-10-10 18:42:03`。 */
  at: string
  level: 'info' | 'warn' | 'error'
  text: string
}

/** 一次日志读取的结果。 */
export interface HostLogs {
  /** 新的在前。 */
  entries: HostLogEntry[]
  /** 磁盘上的日志文件（面板把它显示出来，方便直接去翻）。 */
  file: string
  /** 日志目录。 */
  dir: string
  /** 缓冲里当前的总条数。 */
  count: number
}

/* ============================================================ 反推域（图 → 词）

   合并后新增：反推不再是独立插件，而是这个面板「图 → 词」模式的产物。
   类型与 `src/reverse/generate.ts` 的请求/响应逐字段对应。
*/

import type { ReverseOptions } from '../reverse/params.ts'

/**
 * 反推选项。
 *
 * **定义在 `src/reverse/params.ts`**（2026-12-19 重构：主体 + 四部位来源 + NSFW 三档）：
 * 客户端与宿主曾经各写一份同形接口，改一个档位要改两处、且没有任何断言能拦住漂移。
 * 这里只转发，避免两处类型各说各话。
 */
export type { ReverseOptions }

/**
 * 一次反推的图片：**只有原图**。
 *
 * 2026-11-16 起反推只吃一张图（老板拍板）：换脸 / 换衣 / 换姿势都在生图阶段贴参考图。
 * 原来的 `clothing` / `pose` 附加图字段已删除 —— 不留两套路径（需求 §9）。
 */
export interface ReverseImages {
  /** 原图（被反推的素材）。 */
  source: string
}

/** 反推技能状态（面板角标 + health）。 */
export interface ReverseSkillStatus {
  ok: boolean
  /** `SKILL.md` 读到了就算就位。 */
  ready?: boolean
  /** 实际使用的技能目录（绝对路径）。 */
  dir?: string
  /** 目录来源：配置 / 默认。 */
  source?: 'config' | 'default' | 'test'
  /** 已加载的文件清单。 */
  files?: Array<{ name: string; bytes: number }>
  /** 技能正文总字节。 */
  totalBytes?: number
  /** `SKILL.md` 的 mtime（毫秒）。 */
  updatedAt?: number
  /** 失败原因（只为排查用，不阻断反推）。 */
  message?: string
}

/** 一次反推的结果。成功时 `ok === true` 且带 `text`。 */
export interface ReverseResult {
  ok: boolean
  /** 六段正文（`ok === true` 时存在）。 */
  text?: string
  /** 字数。 */
  chars?: number
  /** 实际使用的 provider / model（宿主回报，便于对账）。 */
  provider?: string
  model?: string
  /** 路由来源：`request` / `agentDefaultModel` / `fallback`。 */
  routeSource?: string
  /** 耗时（毫秒）。 */
  elapsedMs?: number
  /** 图片类型判定（如「人像 · 写真」）；模型没给、本地也推断不出就是空串。 */
  type?: string
  /** 类型来源：模型判定 / 本地推断 / 都没有。界面据此标注，不冒充模型结论。 */
  typeSource?: 'model' | 'inferred' | 'none'
  /** 输出协议的降级说明（解析时发现模型没守格式才会出现）。 */
  warnings?: string[]
  /**
   * 任务模式：复刻 / 替换。
   *
   * 界面据此显示「本次是替换，被替换维度只写归属句」，也用来判断要不要提示贴参考图。
   */
  mode?: 'copy' | 'replace' | 'create'
  /**
   * 参考图分工（编号 → 角色），与提示词开头的分工表同源（2026-12-19 新模型）。
   *
   * 新结果是 `role: 'shared' | 'own'` + `label`（`主参考图（脸·身材）` / `服装参考图`）
   * + `parts`；旧归档的 `face` / `clothing` / `pose` 仍可能出现在这里，兼容读取。
   * 生图面板拿它给参考图槽打标签（`1 主参考图（脸·服装）` / `2 服装参考图`）。
   */
  referencePlan?: Array<{
    index: number
    role: 'shared' | 'own' | 'face' | 'clothing' | 'pose'
    /** 槽位标签（不带编号）：`主参考图（脸·身材）` / `服装参考图` / 旧 `面部` 等。 */
    label: string
    /** 旧归档的全身标记；新结果没有这个语义。 */
    needFullBody?: boolean
    /** 这张图承担的部位：face / body / clothing / pose（新结果才有）。 */
    parts?: string[]
    dimensions?: string[]
  }>
  /** 槽位标签（`1 主参考图（脸·服装）` 这种），顺序即剥图顺序。 */
  referenceLabels?: string[]
  /** 参数区底部小字：「生图需贴 2 张参考图：1 主参考图（脸·身材） · 2 服装参考图」。 */
  referenceHint?: string
  /** 提示词开头的分工表原文。 */
  referenceTable?: string[]
  /** 失败码：`timeout` / `upstream-error` / `llm-unavailable` / `bad-image` … */
  code?: string
  /** 失败的人话原因。 */
  message?: string
}

/** 建议卡片。 */
export interface ReverseCard {
  id: string
  name: string
  /** 为什么推荐它（悬停显示）。 */
  why: string
  /** 拼进提示词的片段。 */
  promptFragment?: string
}

/** 建议卡片分组（按图片类型分套）。 */
export interface ReverseCardGroup {
  type: string
  label: string
  /** 该套适用的图片类型关键词。 */
  matchTypes: string[]
  cards: ReverseCard[]
}
