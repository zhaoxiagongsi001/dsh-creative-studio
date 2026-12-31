/**
 * 左栏输入区：提示词 + 参考图 + 参数 + 生成。
 *
 * 设计要点（都来自已批准的原型）：
 *   - 参数候选值**由所选模型的能力驱动**，不是硬编码 —— 见 ModelOption.options；
 *     切到不支持参考图的模型时，参考图槽要禁用而不是静默忽略。
 *   - 生成中时主按钮换成「取消」，且提示词与参数保持可读（用户要能看着改）。
 *   - 参考图只接受图片；超过上限直接拒绝并提示，不静默丢弃。
 */
import { useEffect, useRef, useState } from 'react'
import { CheckIcon, ChevronIcon, GearIcon, InfoIcon, ListIcon, PlusIcon, SparkIcon, StopIcon, WarnIcon, XIcon } from './icons.tsx'
import type { ModelOption, OutputFormat, ParameterField, ReferenceSlotPlan } from './types.ts'
import { readPasteImages } from '../shared/paste.ts'
import css from './panel.module.css'

/**
 * 参考图上限的**兜底值**（拿不到模型能力时用）。
 *
 * 它**不是**上游规则：实测 59 个模型的上限从 1 到 20 都有，其中 17 个只允许 1 张。
 * 真实上限一律用 {@link referenceLimit} 从所选模型的 `input_references.max` 取。
 */
export const MAX_REFERENCES = 4

/**
 * `input_references` 的**网关全局上限**（官方 OpenAPI `maxItems: 16`）。
 *
 * 为什么必须单独记这一条：模型自己的能力表会报出比它更大的数 ——
 * 实测 `tencent/hy-image-v3.5-preview` 声明 `max: 20`。模型级枚举**网关不校验**，
 * 但**全局 `maxItems` 是校验的**（400 ZodError）。所以真正能发的张数是
 * `min(模型上限, 16)`，多出来的那张会让整次请求失败（全有或全无计费，
 * 不给钱但白等一次）。
 */
export const GLOBAL_MAX_REFERENCES = 16

/**
 * 该模型允许的参考图张数上限。
 * @param model - 所选模型（还没拉到时为 undefined）。
 * @returns 真实上限（已按全局 `maxItems: 16` 收敛）；模型信息缺失时退回 {@link MAX_REFERENCES}。
 */
export function referenceLimit(model: ModelOption | undefined): number {
  const max = model?.references?.max ?? 0
  if (max <= 0) return MAX_REFERENCES
  return Math.min(max, GLOBAL_MAX_REFERENCES)
}

/**
 * 该模型是否**必须**给参考图。
 *
 * `input_references.min >= 1` 的模型是「改图专用」（实测 5 个：`ming-image-0.1-design-layer`
 * 必须 1 张、`recraft-v4-styles` 四兄弟必须 ≥1）。不给底图就提交，上游必拒 ——
 * 这种错在本地拦住比让用户看 502 好。
 * @param model - 所选模型。
 * @returns 是否必填。
 */
export function referencesRequired(model: ModelOption | undefined): boolean {
  return (model?.references?.min ?? 0) >= 1
}

/** 参考图的本地表示。 */
export interface Reference {
  /** 稳定 key。 */
  id: string
  /** 文件名，展示在角标上。 */
  name: string
  /** 预览用 data URL。 */
  dataUrl: string
  /**
   * 来源历史图的 id（从历史右键「作为参考图」加进来时才有）。
   *
   * 用途是**去重**：同一张历史图不该被加两次 —— 菜单据此把那一项置灰。
   */
  sourceId?: string
  /**
   * 给用户看的一行处理说明（例如「已从 4096px 缩到 2048px」）。
   *
   * 参考图是随请求体一起 base64 发上去的，原图太大就会撞上游 413 ——
   * 客户端会先下采样。这件事**必须让用户看见**，否则他会以为发的是原图。
   */
  note?: string
}

/**
 * 参考图下采样的长边上限。
 *
 * 2048 的依据：它不是拍脑袋定的 —— 上游多数模型的分辨率档位到 2K/4K，
 * 但参考图只是「引导」，2048 长边足够保住构图与风格；而 base64 会让体积膨胀 4/3，
 * 一张 4096px 的 PNG 动辄 10 MB 以上，四张就是几十 MB，直接 413。
 */
export const MAX_REFERENCE_EDGE = 2048

/** 单张参考图重编码后的体积上限（data URL 字符数）；超过就再压一档。 */
export const MAX_REFERENCE_BYTES = 4 * 1024 * 1024

/**
 * 参考图的**总量**预算（data URL 字符数）。
 *
 * 为什么要有总量这一道：宿主 `/generate` 的请求体上限是 **32 MB**
 * （`src/index.ts` 的 `GENERATE_BODY_BYTES`），超限时 `readJsonBody()` 只能回一句
 * 「请求体不是合法 JSON，或超过了大小上限」—— 那个提示和真实原因对不上号，
 * 用户会去查 JSON 而不是查图片大小。而且单张上限卡不住总量：一张 4 MB × 16 张
 * 就是 64 MB，照样超。所以这里按总量算：**20 M 字符 ≈ 20 MB**，留足 JSON 包装、
 * 提示词与 base64 膨胀（4/3）的余量。
 */
export const MAX_REFERENCES_TOTAL_CHARS = 20 * 1024 * 1024

/** 一张参考图准备好之后的样子。 */
export interface PreparedReference {
  /** 可直接放进 `input_references[].image_url.url` 的 data URL。 */
  dataUrl: string
  /** 处理说明；没做任何处理时为空串。 */
  note: string
  /** data URL 的字符数（就是它占请求体的量）。 */
  chars: number
}

/**
 * 把一张图准备成可用的参考图：必要时下采样。
 *
 * 三条纪律：
 *  1. **失败即原样返回** —— 缩图是个优化，绝不能因为它把用户的图弄丢或弄坏。
 *     浏览器不支持 `createImageBitmap`、canvas 被污染、解码失败…一律退回原图。
 *  2. **不改格式语义**：PNG 保持 PNG（可能有透明通道），其余转 JPEG。
 *  3. **只在真的超限时才动**：小于上限的图一个字节都不改。
 * @param blob - 用户选的文件或从宿主取回的历史图。
 * @param budgetChars - 本轮还能用多少字符（总预算减去已有的参考图）。
 * @returns data URL + 说明 + 体积。
 */
export async function prepareReference(blob: Blob, budgetChars: number = MAX_REFERENCES_TOTAL_CHARS): Promise<PreparedReference> {
  const original = await readAsDataUrl(blob)
  // 本轮真正的上限：单张上限与「剩余总预算」取小。给一个下限，免得预算耗尽时
  // 被无限压到看不清。
  const cap = Math.max(256 * 1024, Math.min(MAX_REFERENCE_BYTES, budgetChars))
  // `createImageBitmap` 在部分内核/安全上下文里不可用 —— 那条路直接原样返回。
  if (typeof createImageBitmap !== 'function') return { dataUrl: original, note: '', chars: original.length }

  let bitmap: ImageBitmap | undefined
  try {
    bitmap = await createImageBitmap(blob)
    const longEdge = Math.max(bitmap.width, bitmap.height)
    // 本来就在上限内：一个字节都不改。
    if (longEdge <= MAX_REFERENCE_EDGE && original.length <= cap) {
      return { dataUrl: original, note: '', chars: original.length }
    }

    const keepPng = blob.type === 'image/png'
    // 逐档试，取第一个装得下的。PNG 的 quality 参数会被忽略，所以只能缩边。
    const plans = keepPng
      ? [{ edge: 2048, quality: 1 }, { edge: 1440, quality: 1 }, { edge: 1024, quality: 1 }]
      : [{ edge: 2048, quality: 0.92 }, { edge: 2048, quality: 0.78 }, { edge: 1440, quality: 0.7 }, { edge: 1024, quality: 0.62 }]

    let best = ''
    let bestEdge = longEdge
    let width = bitmap.width
    let height = bitmap.height
    for (const plan of plans) {
      const edge = Math.min(plan.edge, longEdge)
      const scale = edge / longEdge
      width = Math.max(1, Math.round(bitmap.width * scale))
      height = Math.max(1, Math.round(bitmap.height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext('2d')
      if (context === null) return { dataUrl: original, note: '', chars: original.length }
      context.drawImage(bitmap, 0, 0, width, height)
      const out = canvas.toDataURL(keepPng ? 'image/png' : 'image/jpeg', plan.quality)
      if (!out.startsWith('data:image/')) return { dataUrl: original, note: '', chars: original.length }
      best = out
      bestEdge = edge
      if (out.length <= cap) break
    }
    if (best === '') return { dataUrl: original, note: '', chars: original.length }

    const shrink = longEdge > bestEdge ? `${bitmap.width}×${bitmap.height} → ${width}×${height}` : '已压缩'
    return { dataUrl: best, note: `已自动缩小（${shrink}）`, chars: best.length }
  } catch {
    // 解码/编码任何一步失败都退回原图 —— 宁可让上游报 413，也不能丢用户的图。
    return { dataUrl: original, note: '', chars: original.length }
  } finally {
    bitmap?.close()
  }
}

/** 参数行的当前取值。 */
export interface ParamState {
  aspectRatio: string
  resolution: string
  count: string
  quality: string
}

/**
 * 有专属状态槽的四个字段。
 *
 * `aspect_ratio` / `resolution` / `n` / `quality` 从阶段 4 起就是 `GenerateRequest`
 * 的一等字段（宿主、适配层、自检都按它们写），所以模型驱动表单里遇到这四个
 * 仍然写回老槽位；其余字段（`background` / `seed` / `size` / `output_format` /
 * `output_compression` / `stream`）走 `extra`。
 * 这样界面可以整个换掉，线上协议一个字都不用动。
 */
const CORE_SLOTS: Record<string, keyof ParamState> = {
  aspect_ratio: 'aspectRatio',
  resolution: 'resolution',
  n: 'count',
  quality: 'quality',
}

/**
 * 没有能力表时（OpenAI / Gemini / 自定义协议，或老宿主）展示的固定四项。
 *
 * 候选值取**官方全局枚举**，而不是留一个「只有一个选项」的死下拉 ——
 * 这是改版前最难看的地方：50/59 个模型的「质量」下拉里只有当前值一项，
 * 点了等于没点。协议没有能力表这件事本身由配置弹层如实说明，
 * 这里至少给用户一个能选的集合。
 */
export const LEGACY_FIELDS: readonly ParameterField[] = [
  {
    name: 'aspect_ratio', label: '比例', control: 'select', valueType: 'string', group: 'output',
    values: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '4:5', '5:4', '21:9', 'auto'],
    clearable: false, default: '1:1', hint: '该协议没有能力表，这里是官方全局枚举。',
  },
  {
    name: 'resolution', label: '分辨率', control: 'select', valueType: 'string', group: 'output',
    values: ['512', '768', '1K', '1.5K', '2K', '4K'],
    clearable: false, default: '1K', hint: '该协议没有能力表，这里是官方全局枚举。',
  },
  {
    name: 'n', label: '张数', control: 'count', valueType: 'integer', group: 'output',
    values: ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'], min: 1, max: 10,
    clearable: false, default: '1', hint: '该协议没有能力表，这里是官方全局区间 1–10。',
  },
  {
    name: 'quality', label: '质量', control: 'select', valueType: 'string', group: 'output',
    values: ['auto', 'low', 'medium', 'high', 'xhigh', 'max'],
    clearable: false, default: 'auto', hint: '该协议没有能力表，这里是官方全局枚举。',
  },
]

/** {@link Composer} 的 props。 */
export interface ComposerProps {
  prompt: string
  onPromptChange: (value: string) => void
  references: Reference[]
  /** 新增一张参考图。dataUrl 已由本组件读好（必要时下采样），交给上层存起来。 */
  onAddReference: (name: string, dataUrl: string, note?: string) => void
  onRemoveReference: (id: string) => void
  params: ParamState
  onParamChange: (key: keyof ParamState, value: string) => void
  /** 当前模型；用于取参数候选值与参考图支持情况。 */
  model: ModelOption | undefined
  /** 正在生成。 */
  running: boolean
  /** 未配置时为 true：主按钮禁用、参考图槽禁用。 */
  notConfigured: boolean
  onGenerate: () => void
  onCancel: () => void
  /** 展开模型下拉。 */
  onOpenModelPicker: () => void
  /**
   * 打开「连接配置」弹层（协议 / Base URL / API Key / 默认模型 / 自动保存目录 / 高级）。
   *
   * 这个按钮原来钉在**整宽页头**的右上角，2026-10-18 老板要求挪走 —— 页头那一行
   * 的高度是从右边预览区身上扣的。现在它与模型 chip 同排：换模型和改配置本来就是
   * 同一件事，凑在一起还省一次跨半屏的鼠标移动。
   */
  onOpenConfig: () => void
  /** 生成耗时提示用的上一条耗时（秒）。 */
  lastSeconds: number | undefined
  /**
   * 「优化提示词」：用 prompt-forge 的「文生图优化」模板改写当前草稿。
   *
   * 走的是另一个插件的 LLM 渠道，所以**不要求本插件配好 Key**。
   */
  onOptimize: () => void
  /** 正在优化：输入框只读、按钮变「优化中…」。 */
  optimizing: boolean
  /** 有一份可以一键还原的草稿（提示词优化刚完成，或刚被点历史记录覆盖掉）。 */
  canUndo: boolean
  onUndo: () => void
  /**
   * 配置里的输出格式（可空 = 未知）。
   *
   * 现在只作为**非 OpenRouter 协议**（没有能力表）那一条路的默认值 ——
   * OpenRouter 下面格式是模型驱动表单里的一行，以该模型的枚举为准。
   */
  outputFormat?: OutputFormat
  /**
   * 该模型可配置的参数表 —— 界面**按它渲染参数行**。
   *
   * `undefined` 或空数组 = 拿不到能力表（OpenAI / Gemini / 自定义协议，或老宿主），
   * 那时退化成固定的四项（比例/分辨率/张数/质量），候选值用官方全局枚举。
   */
  parameters?: ParameterField[]
  /** 模型驱动表单里「非核心四项」的取值（键 = 请求体字段名）。 */
  extra?: Record<string, string>
  /** 改一个 `extra` 字段。 */
  onExtraChange?: (name: string, value: string) => void
  /**
   * 该模型**声明**的参考图上限（未按全局上限收敛的那个数）。
   *
   * 只有它大于 {@link GLOBAL_MAX_REFERENCES} 时才传进来：那是
   * `tencent/hy-image-v3.5-preview` 这种「模型说 20 张、接口只收 16 张」的情况，
   * 必须让用户知道差额是怎么来的。
   */
  referenceDeclaredMax?: number
  /**
   * 这条提示词要求的**参考图角色标签**（`1 面部` / `2 服装` / `3 姿态`）。
   *
   * 反推交接过来（需求 FR-7.3）：槽位上要标出「第几张是什么角色」，否则用户只能靠数
   * 顺序猜 —— 而顺序猜错就等于把衣服贴成脸。空数组 = 没有交接信息，按老样式显示。
   */
  referenceSlots?: ReferenceSlotPlan[]
  /**
   * 一句给用户的提示（参考图被拒时用）。
   *
   * 为什么需要：参考图拒绝原来是**静默**的（文件类型不对、超上限都直接 return），
   * 用户点了「添加」没反应，只能自己猜。可选 —— 不传就不提示，行为与旧版一致。
   */
  onNotice?: (text: string, kind?: 'ok' | 'err') => void
}

/** 把字符数说成人话（参考图预算用）。 */
function formatChars(chars: number): string {
  const mb = chars / (1024 * 1024)
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(chars / 1024)} KB`
}

/**
 * 「加参考图」按钮上的还差提示（需求 §6.3）。
 *
 * 交接过来的分工表说「要 3 张」，槽里只有 1 张时，按钮上直接写还差几张 ——
 * 比让用户自己数一遍《参考图 1 面部 / 2 服装 / 3 姿态》靠谱。
 * @returns 没有分工表 / 已经贴满时返回 undefined（按钮退回「添加」）。
 */
function nextSlotHint(slots: ReferenceSlotPlan[], filled: number): string | undefined {
  if (slots.length === 0 || filled >= slots.length) return undefined
  return `加参考图（还差 ${slots.length - filled} 张）`
}

/**
 * 把一个 Blob/File 读成 data URL。浏览器 FileReader，纯本地、不打网络。
 *
 * 导出是因为「历史图右键 → 作为参考图」也要用：那条路拿到的是一个从宿主取回的
 * Blob，不是用户选的文件。
 */
export function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => { resolve(String(reader.result)) }
    reader.onerror = () => { reject(reader.error ?? new Error('读取文件失败')) }
    reader.readAsDataURL(blob)
  })
}

/**
 * 已下线的参数：界面不渲染，**请求里也不再带**（老板 2026-11-16 截图 ③）。
 *
 * 三个都在「非核心四项」那一侧：
 *  - `seed`（2026-11-15 下线）：填死 = 每次一样、留空 = 每次随机，是最需要解释的一格，
 *    对出图没有可见收益；
 *  - `output_compression`：只对 jpeg/webp 生效、png 直接忽略，改成「上游默认」更省心；
 *  - `stream`：只有 OpenAI 系有原生 SSE，其余通道忽略，开了也看不见差别。
 *
 * 历史图的参数行**仍然照实显示**当时用过的这些字段（那是历史事实，见 labels.ts）——
 * 隐藏的只是「新请求的输入口」，不是「历史记录」。
 */
export const HIDDEN_PARAM_NAMES: readonly string[] = ['seed', 'output_compression', 'stream']

/** 该字段是否已下线（不渲染、不发送）。 */
export function isHiddenParam(name: string): boolean {
  return HIDDEN_PARAM_NAMES.includes(name)
}

/** 一个下拉参数（`enum` 与「张数」共用）。 */
function SelectField(props: {
  label: string
  value: string
  values: string[]
  hint?: string
  onChange: (value: string) => void
}): React.JSX.Element {
  // 当前值不在候选里时**把它临时插到最前面**：直接用 `<select value>` 指向一个
  // 不存在的 option，浏览器会显示成空白 —— 那看起来像坏了。插进去至少让用户
  // 知道现在是什么值，而收敛逻辑会在能力回来时把它换成合法值。
  const values = props.values.includes(props.value) || props.value === ''
    ? props.values
    : [props.value, ...props.values]
  // 2026-11-16：标签与控件**同一行**（原来是标签一行、控件一行，两项两行 52px）。
  // 一行 28px，5 个常用参数只占 3 行。用 <label> 包住，点标签也能展开下拉。
  return (
    <label className={css.paramField} title={props.hint ?? props.label}>
      <span className={css.paramLabel}>{props.label}</span>
      <span className={css.select}>
        <select value={props.value} onChange={(event) => { props.onChange(event.target.value) }}>
          {values.map((value) => <option key={value} value={value}>{value}</option>)}
        </select>
        <span className={css.chev}><ChevronIcon /></span>
      </span>
    </label>
  )
}

/**
 * 一个数值/文本参数。
 *
 * `clearable`（`size`）留空 = **不发这个字段**，placeholder 要说清「留空会怎样」。
 * 区间提示不再单独占一行，收进 `title`：这一格本身就有 placeholder 说明。
 */
function NumberField(props: {
  label: string
  value: string
  hint?: string
  min?: number
  max?: number
  numeric: boolean
  placeholder?: string
  onChange: (value: string) => void
}): React.JSX.Element {
  const hint = props.min !== undefined || props.max !== undefined
    ? `${props.hint ?? props.label}（允许 ${props.min ?? '?'} – ${props.max ?? '?'}）`
    : props.hint
  return (
    <label className={css.paramField} title={hint ?? props.label}>
      <span className={css.paramLabel}>{props.label}</span>
      <span className={css.paramInput}>
        <input
          className={css.mono}
          spellCheck={false}
          inputMode={props.numeric ? 'numeric' : 'text'}
          placeholder={props.placeholder ?? '留空 = 不发送'}
          value={props.value}
          onChange={(event) => { props.onChange(event.target.value) }}
        />
      </span>
    </label>
  )
}

/** 一个开关参数（`stream` 已下线，保留给将来模型新声明的 boolean 字段）。 */
function ToggleField(props: {
  label: string
  value: boolean
  hint?: string
  onChange: (value: boolean) => void
}): React.JSX.Element {
  return (
    <div className={css.paramField} title={props.hint ?? props.label}>
      <span className={css.paramLabel}>{props.label}</span>
      <button
        className={css.toggle}
        type="button"
        role="switch"
        aria-checked={props.value}
        aria-label={props.label}
        onClick={() => { props.onChange(!props.value) }}
      >
        <span className={css.toggleKnob} />
        <span className={css.toggleText}>{props.value ? '开' : '关'}</span>
      </button>
    </div>
  )
}

/** 左栏输入区。 */
export function Composer(props: ComposerProps): React.JSX.Element {
  const fileInput = useRef<HTMLInputElement>(null)
  /**
   * 提示词框的外壳（不是 textarea）。
   *
   * 左栏根上的兜底 drop 靠它判断「这一下落在正文里还是别处」：落在正文里可能是
   * 往提示词里插一段链接/文字（正常需求，不拦），落在别处就是浏览器要拿它导航。
   */
  const promptArea = useRef<HTMLDivElement>(null)
  const model = props.model
  const canReference = !props.notConfigured && (model?.supportsReferences ?? false)
  const refLimit = referenceLimit(model)
  /** 反推交接过来的参考图角色标签（空数组 = 没有交接信息，按老样式显示）。 */
  const slots = props.referenceSlots ?? []
  const refRequired = referencesRequired(model)
  /** 必填底图却没给 —— 生成会被宿主/上游拒，界面上先把原因说清楚。 */
  const missingRequired = refRequired && props.references.length < (model?.references?.min ?? 1)
  const atLimit = props.references.length >= refLimit
  /**
   * 参考图的体积预算（data URL 字符数）。
   *
   * 参考图是随请求体 base64 发的，宿主 `/generate` 的请求体上限 32 MB —— 超了
   * 只会回一句「请求体不是合法 JSON，或超过了大小上限」，把用户引到错误的方向。
   * 所以在客户端就按总量卡住，并把用量显示出来（用户能自己判断该删哪张）。
   */
  const usedChars = props.references.reduce((sum, item) => sum + item.dataUrl.length, 0)
  const budgetLeft = Math.max(0, MAX_REFERENCES_TOTAL_CHARS - usedChars)
  const overBudget = budgetLeft <= 0

  /**
   * 「现在不能生成」——主按钮与 Ctrl/⌘+Enter **共用这一份判断**。
   *
   * 为什么要抽成一份（2026-11-29 修的正是这个）：快捷键原来只拦了 `notConfigured`，
   * 于是空提示词、生成中、该模型必填的底图没给，三条都能靠快捷键绕过去 ——
   * 按钮是灰的、回车却能发，用户看到的就是「按了没反应」或「明明缺图还提交了」。
   * 两处各写一遍条件，改一处忘另一处，迟早再漂。
   */
  const generateBlocked =
    props.notConfigured || props.running || props.prompt.trim() === '' || missingRequired

  /**
   * 预算闸要用的两个 ref。
   *
   * `usedChars` 每次渲染都在变，而粘贴监听只挂一次（依赖里刻意不含它）——闭包里
   * 读到的是挂载那一刻的值。重挂载后 `references` 从 panelStore 恢复，这里若仍按
   * 旧值算，闸就形同虚设（按「一点没用」放行，一批多张能越过 20 MB 上限）。
   * `reserved` 记「本批已经开始 prepare、但还没进 references」的估算量，避免同一批
   * 里 N 张各自都看到同一份剩余额度。
   */
  const usedCharsRef = useRef(usedChars)
  usedCharsRef.current = usedChars
  const reservedRef = useRef(0)

  /**
   * 参考图槽的状态文案（**短版**，直接显示在 label 右侧）。
   *
   * ## 为什么要分短版 / 长版（2026-11-21 修 UI-04）
   *
   * 左栏是 `clamp(400px,24vw,520px)` 定宽 —— 真机 1281 宽下只有 **400px**。原来这条文案是
   * 「可多张 · 图生图（1/16）· 3.1 MB/20.0 MB ·（该模型声明 20 张，接口全局上限 16 张）· Ctrl+V 粘贴」，
   * 远超一行放得下的宽度，于是 label 被挤成「参考/图」、尾巴被折成「粘/贴」两行
   * （真机截图 REAL-panel-1.png、离屏台 37-image-light-570x380-* 都能复现）。
   *
   * 现在：可见文案压到一行（去掉冗余的「可多张」、把「声明张数 vs 接口上限」的括号解释移到
   * refHintFull 走 title 悬停）—— 信息不丢，行也不折。
   */
  const refHint = (): string => {
    /**
     * 粘贴入口与模型能力**无关**：只要这个框在，剪贴板里有图就能粘进来
     * （见下面的 paste 监听）。所以它挂在每个分支的尾巴上 —— 连「还没配好」
     * 也照样告诉用户入口在哪，而不是等他配完才发现能粘。
     */
    const paste = ' · Ctrl+V'
    if (props.notConfigured) return `配置后可上传${paste}`
    if (model === undefined) return `模型加载中…${paste}`
    if (!model.supportsReferences) return `当前模型不支持${paste}`
    const tally = `${props.references.length}/${refLimit}`
    // 有参考图时把体积用量带上 —— 它是「为什么加不进第 N 张」的真实原因之一。
    // 上限用整 MB（`20 MB`），小数位只留给当前用量，省 2 个字符。
    const size = props.references.length === 0
      ? ''
      : ` · ${formatChars(usedChars)}/${Math.round(MAX_REFERENCES_TOTAL_CHARS / (1024 * 1024))} MB`
    if (refRequired) return `必填 ≥${model.references?.min ?? 1} 张（${tally}）${size}${paste}`
    return `图生图（${tally}）${size}${paste}`
  }

  /**
   * 参考图槽的**完整说明**（悬停 title 用）。
   *
   * 短版为了不折行省掉了两处解释，它们对「为什么加不进第 17 张」很关键，不能丢：
   * 「可多张」，以及「模型声明了 20 张、接口全局上限 16 张」这件事（否则计数器显示 0/16
   * 会被当成「这个模型只有 16 张额度」）。
   */
  const refHintFull = (): string => {
    const paste = ' · Ctrl+V 粘贴（也可以直接把图片拖进来）'
    if (props.notConfigured) return `先完成连接配置就能上传参考图${paste}`
    if (model === undefined) return `模型信息还在加载，稍等片刻${paste}`
    if (!model.supportsReferences) return `当前所选模型不支持参考图${paste}`
    const tally = `${props.references.length} / ${refLimit} 张`
    const clamped = (props.referenceDeclaredMax ?? 0) > refLimit
      ? `；该模型声明 ${props.referenceDeclaredMax} 张，但接口全局上限是 ${refLimit} 张`
      : ''
    const size = props.references.length === 0
      ? ''
      : `；已用 ${formatChars(usedChars)} / ${formatChars(MAX_REFERENCES_TOTAL_CHARS)}（宿主请求体上限 32 MB）`
    const required = refRequired ? `必填，至少 ${model.references?.min ?? 1} 张。` : '可多张，图生图。'
    return `${required}当前已选 ${tally}${clamped}${size}${paste}`
  }

  // 参数行**由所选模型的参数表驱动**：模型声明了什么就显示什么。
  // 拿不到能力表（非 OpenRouter 协议 / 老宿主）时退化成固定的四项。
  //
  // 已下线的字段（`seed` / `output_compression` / `stream`，见 HIDDEN_PARAM_NAMES）
  // 在这里一刀切掉：不渲染、不收集、请求里也不带。历史图的参数行不受影响。
  const fields = props.parameters ?? []
  const dynamic = fields.length > 0
  const shown = (dynamic ? fields : LEGACY_FIELDS).filter((field) => !isHiddenParam(field.name))
  const outputFields = shown.filter((field) => field.group === 'output')
  const advancedFields = shown.filter((field) => field.group === 'advanced')

  /** 该字段当前的取值（核心四项读老槽位，其余读 `extra`）。 */
  const valueOf = (field: ParameterField): string => {
    const slot = CORE_SLOTS[field.name]
    if (slot !== undefined) return props.params[slot]
    return props.extra?.[field.name] ?? field.default
  }

  /** 写回该字段（核心四项写老槽位，其余写 `extra`）。 */
  const setValue = (field: ParameterField, value: string): void => {
    const slot = CORE_SLOTS[field.name]
    if (slot !== undefined) props.onParamChange(slot, value)
    else props.onExtraChange?.(field.name, value)
  }

  /**
   * 该模型**没声明**的核心参数 —— 它们不会出现在参数行里，也不会被发出去。
   *
   * 这一行是「诚实的补充说明」：用户从别的模型切过来时，会发现「分辨率」不见了，
   * 不说一句他会以为是界面坏了，而不是「这个模型本来就不支持」。
   */
  const hiddenCore = dynamic
    ? ([['aspect_ratio', '比例'], ['resolution', '分辨率'], ['n', '张数'], ['quality', '质量']] as const)
        .filter(([name]) => !fields.some((field) => field.name === name))
        .map(([, label]) => label)
    : []

  /**
   * `background: transparent` 要求输出格式是 png / webp（官方口径）。
   *
   * 这是唯一一处**字段之间的约束**：单看两个下拉都合法，合起来是无效组合。
   * 上游不会 400（网关不校验模型级语义），只会把 transparent 悄悄忽略掉 ——
   * 用户以为拿到了透明底图，实际没有。所以必须在这里说。
   */
  const backgroundField = shown.find((field) => field.name === 'background')
  const formatField = shown.find((field) => field.name === 'output_format')
  const formatValue = formatField === undefined ? '' : valueOf(formatField)
  const transparentMismatch = backgroundField !== undefined && formatField !== undefined
    && valueOf(backgroundField) === 'transparent'
    && formatValue !== '' && formatValue !== 'png' && formatValue !== 'webp'

  /**
   * 配置里的输出格式与该模型不符。
   *
   * 只在**没有能力表**的那条路上才可能发生 —— 有参数表时「输出格式」就是参数行里的
   * 一行下拉，候选值来自该模型自己的枚举，用户根本选不出越界值。
   */
  const formatMismatch = !dynamic
    && props.outputFormat !== undefined
    && (model?.options.outputFormat?.length ?? 0) > 0
    && !model!.options.outputFormat.includes(props.outputFormat)

  /**
   * 底部那行参数摘要。
   *
   * 从**实际显示的字段**拼，而不是硬写「张数 · 比例 · 分辨率」——
   * 对一个不声明分辨率的模型（36/59 个），写「分辨率 1K」是在编。
   */
  const summaryParts = shown
    .map((field) => ({ field, value: valueOf(field) }))
    .filter((item) => item.value !== '')
    .map((item) => `${item.field.label} ${item.value}`)
    .slice(0, 5)

  /** 留空语义各不相同的三个字段，placeholder 必须分开写（seed 已下线，不再需要）。 */
  const placeholderOf = (field: ParameterField): string => {
    if (field.name === 'size') return '如 2K 或 2048x2048'
    if (field.name === 'output_compression') return '0–100，留空 = 上游默认'
    return '留空 = 不发送'
  }

  /** 按字段规格渲染一个控件。 */
  const renderField = (field: ParameterField): React.JSX.Element => {
    const value = valueOf(field)
    if (field.control === 'select' || field.control === 'count') {
      return (
        <SelectField
          key={field.name}
          label={field.label}
          hint={field.hint}
          value={value}
          values={field.values ?? []}
          onChange={(next) => { setValue(field, next) }}
        />
      )
    }
    if (field.control === 'toggle') {
      return (
        <ToggleField
          key={field.name}
          label={field.label}
          hint={field.hint}
          value={value === 'true'}
          onChange={(next) => { setValue(field, next ? 'true' : 'false') }}
        />
      )
    }
    return (
      <NumberField
        key={field.name}
        label={field.label}
        hint={field.hint}
        value={value}
        {...field.min === undefined ? {} : { min: field.min }}
        {...field.max === undefined ? {} : { max: field.max }}
        numeric={field.valueType === 'integer'}
        placeholder={placeholderOf(field)}
        onChange={(next) => { setValue(field, next) }}
      />
    )
  }

  const pickFile = async (file: File | undefined): Promise<void> => {
    if (file === undefined) return
    if (!file.type.startsWith('image/')) {
      props.onNotice?.(`「${file.name}」不是图片文件`, 'err')
      return
    }
    if (props.references.length >= refLimit) {
      props.onNotice?.(`参考图最多 ${refLimit} 张`, 'err')
      return
    }
    if (budgetLeft <= 0) {
      props.onNotice?.(`参考图总预算已满（${formatChars(MAX_REFERENCES_TOTAL_CHARS)}），先移除一张再加`, 'err')
      return
    }
    // 参考图会随请求体 base64 发上去，原图太大会撞宿主的 32 MB 请求体上限 ——
    // 先按「剩余预算」下采样。`prepareReference()` 失败时原样返回，绝不丢用户的图。
    const prepared = await prepareReference(file, budgetLeft)
    if (prepared.chars > budgetLeft) {
      props.onNotice?.(
        `「${file.name}」压到最小仍有 ${formatChars(prepared.chars)}，`
        + `加上已有的会超过参考图总预算 ${formatChars(MAX_REFERENCES_TOTAL_CHARS)}`,
        'err',
      )
      return
    }
    props.onAddReference(file.name, prepared.dataUrl, prepared.note === '' ? undefined : prepared.note)
  }

  /**
   * 最新的 pickFile（每次渲染刷新）。
   *
   * 粘贴监听只挂一次（空依赖），但那次的闭包捕获的是**当时的** props.references
   * 与预算 —— 连粘两张时第二张会按旧的上限判断。ref 让监听永远拿到最新那份。
   */
  const pickFileRef = useRef(pickFile)
  pickFileRef.current = pickFile

  /**
   * 粘贴监听只挂一次，回调里读到的 props 会过期，所以把「会变的两样」放进 ref。
   *
   * - `onNotice`：面板传的是内联箭头函数（每次渲染都是新引用）。若写进依赖数组，
   *   生成中每秒的 elapsed 重渲染都会 remove/add 一次 window paste 监听。
   * - `references.length`：同理，加/删一张参考图就重装一次监听，没必要。
   */
  const noticeRef = useRef(props.onNotice)
  noticeRef.current = props.onNotice
  const refCountRef = useRef(props.references.length)
  refCountRef.current = props.references.length

  /**
   * 按剩余预算挑出一次能收下的文件（宁少勿多）。
   *
   * 光截张数不够：预算按 data URL 字符算，4 张 4 MB 的图合计就超过 20 MB 的字符上限，
   * 而 `pickFile` 里每张各自看预算都是通过的（它看到的是上一次渲染的 `props.references`）。
   * 文件选择框与粘贴都一次可能给多张，统一在这里先按实际文件大小过一遍。
   * 单张转成 data URL 后约为原文件大小的 4/3，按它估；估算偏保守（prepareReference
   * 会下采样），只会少收不会超。
   *
   * 预算与张数都从 ref 读最新值（`usedChars` 可能是挂载那一刻的旧值）；
   * 收下的文件立刻计入 `reservedRef`，同一批的后几张不会重复占用同一份额度。
   * 遇到单个超大文件用 continue 跳过而不是 break：挡住后面更小的图没有道理。
   *
   * `size * 4 / 3` 只是**初筛**，不是上界：WebP/AVIF 转 PNG、或小图被放大重编码后，
   * data URL 可能远大于原始字节的 4/3。真正的 20MB 闸门在 `pickFile` 里 ——
   * 每张 `prepareReference()` 完成后用**实际** chars 和当时剩余预算再复核一次。
   */
  const fitToBudget = (files: File[], room: number): File[] => {
    let left = MAX_REFERENCES_TOTAL_CHARS - usedCharsRef.current - reservedRef.current
    const accepted: File[] = []
    for (const file of files) {
      if (accepted.length >= room) break
      const need = Math.ceil((file.size * 4) / 3)
      if (need > left) continue
      left -= need
      reservedRef.current += need
      accepted.push(file)
    }
    return accepted
  }

  const fitToBudgetRef = useRef(fitToBudget)
  fitToBudgetRef.current = fitToBudget

  /**
   * 一批文件的总入口：先按预算截断，再**串行**交给 `pickFile`。
   *
   * 串行是必须的：`pickFile` 里 `prepareReference()` 完成后父组件才把图写进
   * `references`；并行丢进去时每张读到的都是同一份旧预算。await 之间 React 会
   * 重渲染、`pickFileRef.current` 随之刷新，下一张看到的就是最新额度。
   * `reservedRef` 是同一批内的保险，收尾时清零。
   */
  const addFiles = async (files: File[]): Promise<void> => {
    const room = Math.max(0, refLimit - refCountRef.current)
    if (room === 0) {
      noticeRef.current?.(`参考图最多 ${refLimit} 张`, 'err')
      return
    }
    const accepted = fitToBudgetRef.current(files, room)
    if (accepted.length === 0) {
      noticeRef.current?.(`参考图总预算已满（${formatChars(MAX_REFERENCES_TOTAL_CHARS)}），先移除一张再加`, 'err')
      return
    }
    if (accepted.length < files.length) {
      // 部分成功用普通提示色：图确实加进来了，不该用报错的红色吓人。
      noticeRef.current?.(
        `收到 ${files.length} 张，本次只加了 ${accepted.length} 张（受张数上限 ${refLimit} 张或总预算限制）`,
        'ok',
      )
    }
    // 只回滚本批预留：两批粘贴接连发生时，整表清零会把另一批还没用掉的额度也抹掉。
    const before = reservedRef.current
    try {
      for (const file of accepted) {
        // `pickFile` 的读文件 / 重编码步骤可能抛（损坏的图、内存不足）。
        // 单张失败不该连累这一批的其它张，更不能变成未处理的 Promise 拒绝。
        try {
          await pickFileRef.current(file)
        } catch (error) {
          console.warn('[dsh-creative-studio] 读取参考图失败：', error)
          noticeRef.current?.(`「${file.name || '剪贴板图片'}」读不出来，换一张试试`, 'err')
        }
      }
    } finally {
      reservedRef.current = before
    }
  }

  const addFilesRef = useRef(addFiles)
  addFilesRef.current = addFiles

  /**
   * 拖拽落点是哪个区（2026-11-29 P2-7）。
   *
   * 原来这两个区只接粘贴与文件选择框：把一张图片**拖进来**时，浏览器把它当成导航目标，
   * 松手后渲染进程直接被换成那张图片 —— 面板整个不见了，用户只能重开。
   * 所以必须接 dragover / drop，并且**无条件** `preventDefault()`：只有被拦过的
   * dragover 才算合法落点，也只有这样才不会触发那条默认导航。
   *
   * `undefined` = 没在拖；`'prompt'` / `'refs'` = 当前悬停的落点（同一时刻只亮一个）。
   *
   * 做法与反推面板（`ReversePane.tsx` 的 `onDragOver` + `onDrop`）同一套，区别只有两点：
   * 这里一次可以收多张（走 `addFiles`），并且拖进来时有高亮反馈。
   */
  const [dropZone, setDropZone] = useState<'prompt' | 'refs' | undefined>(undefined)

  /** 这次拖拽带的是文件吗？拖选中的文字 / 链接时返回 false，交给浏览器照旧处理。 */
  const dragHasFiles = (event: React.DragEvent): boolean => {
    const types = event.dataTransfer?.types
    return types !== undefined && Array.from(types).includes('Files')
  }

  /**
   * 一次拖放的统一处理：挑图片 → 过前置条件 → 交给 {@link addFiles}
   * （与粘贴、文件选择框**同一条路**，张数与预算的闸都在那边）。
   *
   * 提示分两种口径：整体收不下用 `err`（什么都没加），只跳过几个用 `ok`（图确实进来了）。
   */
  const receiveDrop = (files: FileList | undefined): void => {
    const all = Array.from(files ?? [])
    if (all.length === 0) {
      noticeRef.current?.('这次拖动没带上文件，换一张图片再拖', 'err')
      return
    }
    const images = all.filter((file) => file.type.startsWith('image/'))
    if (images.length === 0) {
      noticeRef.current?.(`只能拖入图片（png / jpg / webp 等），这次是 ${all.length} 个非图片文件`, 'err')
      return
    }
    if (!canReference) {
      noticeRef.current?.(
        props.notConfigured ? '配置生图服务后可拖入参考图'
          : model === undefined ? '正在读取模型能力，稍后再拖'
            : '当前模型不支持参考图',
        'err',
      )
      return
    }
    if (overBudget) {
      noticeRef.current?.(`参考图总预算已满（${formatChars(MAX_REFERENCES_TOTAL_CHARS)}），先移除一张再拖`, 'err')
      return
    }
    if (images.length < all.length) {
      noticeRef.current?.(`拖来 ${all.length} 个文件，其中 ${all.length - images.length} 个不是图片，已跳过`, 'ok')
    }
    void addFilesRef.current(images)
  }

  /**
   * 一个落点的事件组（提示词框 / 参考图区各一套：逻辑相同，只有高亮目标不同）。
   *
   * 高亮走 state 而不是 CSS `:hover`：dragleave 在「从缩略图划到旁边的按钮」时也会触发，
   * 靠 CSS 会一直闪；这里在 dragleave 里先判断指针是否还在本区内，再决定熄不熄。
   */
  const dropHandlers = <T extends HTMLElement,>(zone: 'prompt' | 'refs'): React.DOMAttributes<T> => ({
    onDragEnter: (event) => {
      if (!dragHasFiles(event)) return
      event.preventDefault()
      if (canReference) setDropZone(zone)
    },
    onDragOver: (event) => {
      if (!dragHasFiles(event)) return
      event.preventDefault()
      // 给光标加号（copy）：这是「会加进来」而不是「会替换掉」的语义。
      event.dataTransfer.dropEffect = 'copy'
      if (canReference) setDropZone(zone)
    },
    onDragLeave: (event) => {
      const next = event.relatedTarget
      // 指针还在本区内（只是划过了子元素）就不算离开 —— 否则高亮一闪一闪。
      if (next instanceof Node && event.currentTarget.contains(next)) return
      setDropZone((current) => (current === zone ? undefined : current))
    },
    onDrop: (event) => {
      if (!dragHasFiles(event)) return
      // 无条件拦住：这张图下面可能被拒（超上限 / 非图片），但也绝不能让浏览器把它打开。
      event.preventDefault()
      event.stopPropagation()
      setDropZone(undefined)
      receiveDrop(event.dataTransfer?.files)
    },
  })

  /**
   * 参考图支持 Ctrl+V 粘贴（2026-11-15，对齐反推工作区的选图入口）。
   *
   * 行为规则只有一条是新的：**剪贴板里同时带文字时不拦**。从网页 / Word 复制一段
   * 图文，用户要的是那段文字；preventDefault 会把它吞掉，图也没进参考图槽。
   * 截图（只有 image/png）与「右键复制图片」才是这里要接住的输入。
   *
   * 取图两级兜底：先 items 里的 file，再 files（少数来源只填后者）；两级都空但
   * types 里确实有图时给一句提示 —— 静默返回会被当成「快捷键坏了」。
   */
  useEffect(() => {
    const onPaste = (event: ClipboardEvent): void => {
      const data = event.clipboardData
      if (data === null) return
      // 取图规则抽在 shared/paste.ts：items → files 两级兜底、图文混排让文字优先，
      // 都在那边做，并且有离线断言（scripts/paste-check.mjs）。
      const read = readPasteImages<File>(data)
      if (read.files.length === 0) {
        // 剪贴板里确实有图，但 Chromium 没给出 File（常见于只带 <img> 的网页 HTML）。
        // 静默丢弃会被当成「快捷键坏了」，所以明确说一句。
        if (read.unreadable) {
          noticeRef.current?.('剪贴板里的图读不出来，试试右键「复制图像」，或把图片拖进面板', 'err')
        }
        return
      }
      // 图文混排：文字优先，让浏览器把文字照常落进输入框。
      if (read.hasText) return
      event.preventDefault()
      // 捕获阶段就把图片粘贴吞掉：宿主在 document 上还有一层 paste 处理（聊天输入框），
      // 不 stopPropagation 的话同一张图会先被它拿走、视图被切回会话。
      event.stopPropagation()
      if (!canReference) {
        noticeRef.current?.(
          props.notConfigured ? '配置生图服务后可粘贴参考图'
            : model === undefined ? '正在读取模型能力，稍后粘贴'
              : '当前模型不支持参考图',
          'err',
        )
        return
      }
      if (overBudget) {
        noticeRef.current?.(`参考图总预算已满（${formatChars(MAX_REFERENCES_TOTAL_CHARS)}），先移除一张再粘贴`, 'err')
        return
      }
      // 张数、预算、串行入队都在 addFiles 里统一处理（与文件选择框同一条路）。
      // 用 ref 取最新那版：这个监听的依赖里没有 addFiles，闭包会过期。
      void addFilesRef.current(read.files)
    }
    // 捕获阶段：抢在宿主的聊天输入框处理之前接住图片粘贴。
    window.addEventListener('paste', onPaste, true)
    return () => { window.removeEventListener('paste', onPaste, true) }
  }, [canReference, model, props.notConfigured, refLimit, overBudget])

  /*
   * 兜底拦导航：上面两个区管「拖进来的图片怎么办」，这一层只管「别把界面弄丢」。
   * 图片掉在参数区、生成条或左栏空白处时，浏览器默认会把它当链接打开 ——
   * 渲染进程一换页，面板就没了（用户只能重启 DSH）。所以整栏都拦 dragover，
   * 落点不在两个区时也照收进参考图（拖进面板就是要这张图）。
   */
  return (
    <section
      className={css.composer}
      onDragOver={(event) => {
        // 带文件进来时无条件拦：不 preventDefault 的 dragover 不算合法落点，
        // 松手就会走默认行为（把图片当导航打开）。
        if (dragHasFiles(event)) event.preventDefault()
      }}
      onDrop={(event) => {
        if (dragHasFiles(event)) {
          event.preventDefault()
          // 与两个落点区一致：文件谁接住就归谁，别再冒泡给宿主那层（它也可能有
          // document 级的落盘/挂附件处理，两边都收就会多出一份）。
          event.stopPropagation()
          setDropZone(undefined)
          receiveDrop(event.dataTransfer?.files)
          return
        }
        // 网页里的图 / 链接拖进来时带的是 `text/uri-list` 而不是文件：不拦也会导航过去，
        // 面板同样消失。落在提示词框里是另一回事（那是要把链接插进正文），交给浏览器默认处理。
        const target = event.target
        if (target instanceof Node && promptArea.current?.contains(target) === true) return
        const types = event.dataTransfer?.types
        if (!Array.from(types ?? []).includes('text/uri-list')) return
        event.preventDefault()
        noticeRef.current?.('这是网页里的链接，不是图片文件；先另存成图片再拖进来', 'err')
      }}
    >
      {/*
       * 上：可滚动的内容区（提示词 / 参考图 / 生成 / 参数）。
       * 下：模型行与「连接配置」**固定在左栏底部、不参与滚动**。
       *
       * 2026-11-16 老板截图 ⑥ 的教训：之前模型行是滚动区里的最后一项，只要内容
       * 比可视区高一点点，它就被顶出屏幕（看起来像「功能没了」）。把它挪出滚动容器后，
       * 无论提示词多长、参数多少行，模型选择永远在视野里。
       */}
      <div className={css.composerBody}>
      {/* B 方案：提示词 + 参考图 + 生成条收进同一张白卡，参数区单独一张白卡。 */}
      <div className={css.compose}>
      {/* 提示词块撑满内容区的剩余高度（2026-11-16 老板截图 ②）：下面那块空白原来
          空在参数区与模型行之间，现在全部给提示词框 —— 其余区块（参考图 / 生成 /
          参数）自然整体下移。 */}
      <div className={`${css.field} ${css.fieldPrompt}`}>
        <div className={css.fieldLabel}>
          提示词
          <span className={css.hint}>
            {dropZone === 'prompt' ? '松开即加入参考图' : 'Ctrl/⌘ + Enter 生成'}
          </span>
        </div>
        {/* 拖拽落点之一是提示词框：拖进来的是图片，就顺手收成参考图（见 dropHandlers）。 */}
        <div
          ref={promptArea}
          className={css.promptWrap}
          data-drop={dropZone === 'prompt' ? 'on' : undefined}
          {...dropHandlers<HTMLDivElement>('prompt')}
        >
          <textarea
            className={css.prompt}
            spellCheck={false}
            value={props.prompt}
            readOnly={props.optimizing}
            placeholder="描述你想要的画面，例如：一只戴耳机的柴犬坐在窗边，午后阳光，胶片质感，景深浅…"
            onChange={(event) => { props.onPromptChange(event.target.value) }}
            onKeyDown={(event) => {
              if (!(event.ctrlKey || event.metaKey) || event.key !== 'Enter') return
              // 与主按钮同一个表达式（generateBlocked）：发不出去就什么都不做。
              // 这里**不** preventDefault —— 拦了却没发，用户会以为快捷键坏了。
              if (generateBlocked) return
              event.preventDefault()
              props.onGenerate()
            }}
          />
          <div className={css.promptTools}>
            <button
              className={`${css.btn} ${css.btnSm} ${css.btnGhost}`}
              type="button"
              disabled={props.optimizing || props.prompt.trim() === ''}
              title={
                props.prompt.trim() === ''
                  ? '先写点内容再优化'
                  : '用 prompt-forge 的「文生图优化」模板改写这段提示词（结果直接覆盖，可撤销）'
              }
              onClick={props.onOptimize}
            >
              <SparkIcon size={13} />
              {props.optimizing ? '优化中…' : '优化提示词'}
            </button>
            {props.canUndo && !props.optimizing && (
              <button
                className={`${css.btn} ${css.btnSm} ${css.btnGhost}`}
                type="button"
                title="还原成上一次的草稿（提示词优化前 / 点历史记录覆盖前）"
                onClick={props.onUndo}
              >
                撤销
              </button>
            )}
            <span className={css.counter}>{props.prompt.length} / 4000</span>
          </div>
        </div>
      </div>

      <div className={css.field}>
        <div className={css.fieldLabel}>
          参考图
          <span className={css.hint} title={refHintFull()}>
            {dropZone === 'refs' ? '松开即添加' : refHint()}
          </span>
        </div>
        {/*
          提示词要求的参考图分工（需求 FR-7.3 / FR-9.2）：反推交接过来才有。
          没有这一行时用户只能靠「第几张」数顺序，而顺序贴错就等于把衣服贴到脸上。
        */}
        {slots.length > 0 && (
          <div className={css.refPlan} data-act="ref-plan">
            这条提示词要求 {slots.length} 张参考图：
            {slots.map((slot) => `${slot.index} ${slot.label}`).join(' · ')}
            {slots.some((slot) => slot.needFullBody) ? '（标「人物」的那张要能看清全身）' : ''}
          </div>
        )}
        {/* 拖拽落点之二：整个缩略图网格（含「添加」按钮）都能落图。 */}
        <div
          className={css.refGrid}
          data-drop={dropZone === 'refs' ? 'on' : undefined}
          {...dropHandlers<HTMLDivElement>('refs')}
        >
          {props.references.map((reference, position) => {
            const slot = slots.find((item) => item.index === position + 1)
            return (
              <div className={css.refThumb} key={reference.id} title={slot === undefined ? reference.note ?? reference.name : `${slot.index} ${slot.label}${reference.note === undefined ? '' : ` · ${reference.note}`}`}>
                {/* draggable=false：缩略图默认可拖，拖出去松手会让浏览器**导航到那个
                    data URL**（面板被换成一张图）。这一张不需要拖，直接关掉。 */}
                <img draggable={false} src={reference.dataUrl} alt="" style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }} />
                <button className={css.rm} type="button" aria-label="移除参考图" onClick={() => { props.onRemoveReference(reference.id) }}>
                  <XIcon size={11} />
                </button>
                {slot === undefined
                  ? <span className={css.tag}>{reference.note === undefined ? '底图' : '已缩小'}</span>
                  : <span className={`${css.tag} ${css.tagSlot}`}>{slot.index} {slot.label}</span>}
              </div>
            )
          })}
          <button
            className={css.refAdd}
            type="button"
            disabled={!canReference || atLimit || overBudget}
            title={
              props.notConfigured ? '配置生图服务后可上传参考图'
                : model === undefined ? '正在读取模型能力…'
                  : !model.supportsReferences ? '当前模型不支持参考图'
                    : overBudget ? `参考图总预算已满（${formatChars(MAX_REFERENCES_TOTAL_CHARS)}），先移除一张`
                      : atLimit ? `最多 ${refLimit} 张` : '添加参考图'
            }
            onClick={() => { fileInput.current?.click() }}
          >
            <PlusIcon />
            {/* 交接过来且还没贴满时，直接把「还差几张、各是什么角色」写在按钮上（需求 §6.3）。 */}
            <span>{nextSlotHint(slots, props.references.length) ?? '添加'}</span>
          </button>
          <input
            ref={fileInput}
            type="file"
            accept="image/*"
            multiple
            style={{ display: 'none' }}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? [])
              event.target.value = ''
              // 与粘贴同一条路：按实际文件大小截断 + 串行入队。
              void addFilesRef.current(files)
            }}
          />
        </div>
      </div>

      {/*
       * 生成入口（2026-11-15 老板要求上移）：原来在最底部，参数行一多就得滚到底
       * 才点得到。现在紧跟参考图之后——「提示词 + 参考图 + 生成」是一条动作链，
       * 参数只是修饰。模型行（切模型 / 连接配置）仍留在最底部。
       */}
      <div className={css.generateBar}>
        <div className={css.genRow}>
          {props.running
            ? (
              <button className={`${css.btn} ${css.btnLg}`} type="button" onClick={props.onCancel}>
                <StopIcon />
                取消
              </button>
            )
            : (
              <button
                className={`${css.btn} ${css.btnPrimary} ${css.btnLg}`}
                type="button"
                disabled={generateBlocked}
                onClick={props.onGenerate}
              >
                <SparkIcon />
                生成
              </button>
            )}
          {/* 清空提示词（2026-11-16 老板截图 ①）：从提示词标题旁挪到生成按钮旁边，
              按钮等高并列。它还是只清提示词一格 —— 参考图与参数不动。 */}
          <button
            className={`${css.btn} ${css.btnLg}`}
            type="button"
            disabled={props.optimizing || props.prompt === ''}
            title="清空提示词（只清这一格，参考图与参数不动）"
            onClick={() => {
              props.onPromptChange('')
              // 清空不可撤销（草稿也会跟着空），给一句回执，免得以为没点中。
              props.onNotice?.('提示词已清空', 'ok')
            }}
          >
            清空
          </button>
        </div>
        <div className={css.genMeta}>
          <span>{summaryParts.length === 0 ? '无额外参数' : summaryParts.join(' · ')}</span>
          <span>{props.lastSeconds === undefined ? '尚无记录' : `上次耗时 ${props.lastSeconds}s`}</span>
          <span>失败不计费</span>
        </div>
        {props.notConfigured && (
          <div className={css.genMeta}>
            <CheckIcon size={12} />
            配好生图服务后即可生成
          </div>
        )}
        {missingRequired && (
          <div className={css.genMeta}>
            <WarnIcon size={12} />
            该模型是改图专用：至少要有 {model?.references?.min ?? 1} 张参考图才能生成
          </div>
        )}
      </div>
      </div>

      <div className={`${css.field} ${css.paramcard}`}>
        <div className={css.fieldLabel}>
          参数
          <span className={css.hint}>
            {dynamic ? `${model?.id ?? '所选模型'} · 常用 ${shown.length} 项` : '该协议没有能力表 · 官方全局枚举'}
          </span>
        </div>
        <div className={css.params}>
          {outputFields.map((field) => renderField(field))}
        </div>
        {advancedFields.length > 0 && (
          <div className={css.params}>
            {advancedFields.map((field) => renderField(field))}
          </div>
        )}
        {/* 2026-11-16：原来是 2~3 行说明（参数由模型声明生成 / 不该发的绝不发 / 该模型
            不声明哪几项）。老板截图 ③ 要求节约纵向空间，收成一行 11.5px；全文进 title。 */}
        <div
          className={css.paramsNote}
          title={[
            dynamic
              ? '参数行按所选模型声明的 supported_parameters 生成：它没声明的字段不显示、也绝不发送；取值超出该模型枚举时同样不发。「压缩」「流式预览」已下线，不再发送。'
              : '候选值为官方全局枚举；本协议没有模型能力表，参数能否生效由上游决定。',
            hiddenCore.length > 0 ? `该模型不声明：${hiddenCore.join('、')}。` : '',
          ].join('')}
        >
          <InfoIcon />
          <span className={css.paramsNoteText}>
            {dynamic ? '仅显示模型声明项，其余不发送' : '官方全局枚举 · 生效与否由上游决定'}
            {hiddenCore.length > 0 && ` · 未声明：${hiddenCore.join('、')}`}
          </span>
        </div>
        {transparentMismatch && (
          <div className={css.paramsNoteWarn}>
            <WarnIcon size={12} />
            背景选了 transparent，但输出格式是 {formatValue} —— 官方要求 transparent 搭配 png 或 webp，否则上游会忽略这个背景设置
          </div>
        )}
        {formatMismatch && (
          <div className={css.paramsNoteWarn}>
            <WarnIcon size={12} />
            配置里的输出格式 {props.outputFormat ?? ''} 不在该模型的枚举里，本次不会发送这个字段
          </div>
        )}
      </div>
      </div>

      <div className={css.actions}>
        {/* 模型行：切模型 + 打开连接配置（后者 2026-10-18 从整宽页头挪到这里）。 */}
        <div className={css.modelRow}>
          <button className={css.chip} type="button" onClick={props.onOpenModelPicker} title="切换本次使用的模型">
            <ListIcon />
            <span className={css.chipLead}>模型</span>
            <b>{model?.id ?? '未选择'}</b>
            <ChevronIcon />
          </button>
          <button className={css.btn} type="button" onClick={props.onOpenConfig} title="协议 / Base URL / API Key / 默认模型 / 自动保存目录 / 高级">
            <GearIcon />
            连接配置
          </button>
        </div>
      </div>
    </section>
  )
}
