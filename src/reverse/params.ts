/**
 * 反推参数模型（2026-12-19 重构）——界面与后台共用的唯一一份口径。
 *
 * 旧模型是「换人 A1/A2/A3 + 服装 B1–B3 + 姿态 C1–C3 + 重绘 D…」的套餐组合；
 * 新模型只有两件事：
 *   1. 先手动选主体：人物 / 非人物；
 *   2. 人物：脸 / 身材 / 服装 / 姿势 各自三选一「保留原图 / 参考图 / 自填」，
 *      身材、服装、姿势还能勾「单独参考图」；再加 NSFW 三档。
 *      非人物：整图复刻 + 一条修改要求。
 *
 * 这个文件只放数据与纯函数（不许 import 任何 UI / 组件）。v0.6.0 起界面、后台拼装、
 * 持久化与生图槽位共用这一份口径；旧 `spec.ts` 旧档位表已删。
 */

/** 主体：人物 / 非人物（手动选，不猜）。 */
export type SubjectKind = 'person' | 'other'

/** 人物模式下可以被单独指定来源的四个部位（顺序即界面行序与编号顺序）。 */
export type PartId = 'face' | 'body' | 'clothing' | 'pose'

/** 一个部位的来源：保留原图 / 参考图 / 自填文字。 */
export type PartSource = 'original' | 'reference' | 'text'

/** NSFW 优化三档：不处理 / 轻度 / 中度。 */
export type NsfwTier = '' | 'mild' | 'moderate'

/** 一个部位的勾选。 */
export interface PartOption {
  /** 来源三选一；默认「保留原图」。 */
  source: PartSource
  /** source === 'text' 时用户写的意图（由反推模型按意图扩写）。 */
  text: string
  /**
   * 仅 身材 / 服装 / 姿势 且 source === 'reference' 时有意义：
   * true = 这个部位单独用一张参考图；false = 和别的部位共用主参考图。
   */
  ownRef: boolean
}

/** 反推选项（宿主与界面共用；一次反推的输入）。 */
export interface ReverseOptions {
  subject: SubjectKind
  parts: Record<PartId, PartOption>
  /** 非人物模式：修改风格或部分内容的自由文本；空 = 纯复刻。 */
  modifyText: string
  /** NSFW 三档；仅人物模式有效。 */
  nsfw: NsfwTier
}

export interface PartSpec {
  id: PartId
  /** 界面行标签：换脸 / 换身材 / 换服装 / 换姿势。 */
  label: string
  /** 名词：脸 / 身材 / 服装 / 姿势（分工表与提示用）。 */
  noun: string
  /** 自填输入框的占位示例。 */
  placeholder: string
  /** 是否提供「单独参考图」子选项（脸没有：换脸=参考图永远用主参考图）。 */
  canOwnRef: boolean
}

/** 四部位定义（顺序即界面行序、参考图单独编号顺序）。 */
export const PART_IDS: readonly PartId[] = ['face', 'body', 'clothing', 'pose']

export const PART_SPECS: Record<PartId, PartSpec> = {
  face: {
    id: 'face',
    label: '换脸',
    noun: '脸',
    placeholder: '例如：鹅蛋脸、高鼻梁、冷白皮、锁骨发',
    canOwnRef: false,
  },
  body: {
    id: 'body',
    label: '换身材',
    noun: '身材',
    placeholder: '例如：肩宽腰细、匀称修长、个子偏高',
    canOwnRef: true,
  },
  clothing: {
    id: 'clothing',
    label: '换服装',
    noun: '服装',
    placeholder: '例如：米白细针织长袖圆领，下摆及髋',
    canOwnRef: true,
  },
  pose: {
    id: 'pose',
    label: '换姿势',
    noun: '姿势',
    placeholder: '例如：重心落左脚，侧身 45°，双臂自然垂落，看向镜头',
    canOwnRef: true,
  },
}

/** 一个选项按钮（两套控件共用同一形状）。 */
export interface ChoiceOption<T extends string> {
  id: T
  label: string
  hint: string
}

/** 主体二选一。 */
export const SUBJECT_OPTIONS: readonly ChoiceOption<SubjectKind>[] = [
  {
    id: 'person',
    label: '人物',
    hint: '主体是人：只改你点了的部位（参考图 / 自填），其余一律照原图',
  },
  {
    id: 'other',
    label: '非人物',
    hint: '主体不是人：按原图复刻；可写一条修改要求改风格或部分内容',
  },
]

/** 每个部位的三选一（顺序即界面按钮顺序）。 */
export const SOURCE_OPTIONS: readonly ChoiceOption<PartSource>[] = [
  {
    id: 'original',
    label: '保留原图',
    hint: '这个部位照原图如实写，不改',
  },
  {
    id: 'reference',
    label: '参考图',
    hint: '这个部位由生图时贴的参考图决定；默认和别的部位共用主参考图，可勾「单独参考图」另用一张',
  },
  {
    id: 'text',
    label: '自填',
    hint: '用一句话说明这个部位要什么样，由反推模型按你的意思扩写',
  },
]

/** NSFW 优化三档（老板 2026-12-19 拍板：不处理 / 轻度 / 中度）。 */
export const NSFW_OPTIONS: readonly ChoiceOption<NsfwTier>[] = [
  {
    id: '',
    label: '不处理',
    hint: '保留原始图片描述，不做合规改写（默认）',
  },
  {
    id: 'mild',
    label: '轻度',
    hint: '适当降低不合规提示词描述',
  },
  {
    id: 'moderate',
    label: '中度',
    hint: '进一步降低不合规提示词描述',
  },
]

/** 自填输入框下方的一句说明（四部位共用）。 */
export const SELF_TEXT_HINT = '写你的意思即可，反推模型会把它扩写成画面描述'

/** 输入长度上限（与存档收敛共用，防一条超长文本把 localStorage 撑爆）。 */
export const MAX_PART_TEXT = 1000
export const MAX_MODIFY_TEXT = 2000

/** 一个新部位的默认值。 */
export function defaultPartOption(): PartOption {
  return { source: 'original', text: '', ownRef: false }
}

/** 新默认参数：人物 + 四部位全「保留原图」+ NSFW 不处理 + 修改要求空。 */
export function defaultReverseOptions(): ReverseOptions {
  return {
    subject: 'person',
    parts: {
      face: defaultPartOption(),
      body: defaultPartOption(),
      clothing: defaultPartOption(),
      pose: defaultPartOption(),
    },
    modifyText: '',
    nsfw: '',
  }
}

function paramTextOf(value: unknown, max: number): string {
  return typeof value === 'string' ? value.slice(0, max) : ''
}

function partSourceOf(value: unknown): PartSource {
  return value === 'reference' || value === 'text' || value === 'original' ? value : 'original'
}

/**
 * 把 localStorage / 请求体里读到的任意值收敛成合法的新选项。
 * 缺字段用默认补；不认识的来源回退「保留原图」；旧档位字段（person/clothing/…）一律忽略。
 */
export function coerceReverseOptions(raw: unknown): ReverseOptions {
  const base = defaultReverseOptions()
  if (typeof raw !== 'object' || raw === null) return base
  const source = raw as Record<string, unknown>
  const subject: SubjectKind = source.subject === 'other' ? 'other' : 'person'
  const rawParts = (typeof source.parts === 'object' && source.parts !== null ? source.parts : {}) as Record<string, unknown>
  const parts = { ...base.parts }
  for (const id of PART_IDS) {
    const rawPart = rawParts[id]
    if (typeof rawPart !== 'object' || rawPart === null) continue
    const item = rawPart as Record<string, unknown>
    parts[id] = {
      source: partSourceOf(item.source),
      text: paramTextOf(item.text, MAX_PART_TEXT).trim(),
      ownRef: PART_SPECS[id].canOwnRef && item.ownRef === true,
    }
  }
  const nsfw: NsfwTier = source.nsfw === 'mild' || source.nsfw === 'moderate' ? source.nsfw : ''
  return {
    subject,
    parts,
    modifyText: paramTextOf(source.modifyText, MAX_MODIFY_TEXT).trim(),
    nsfw,
  }
}

/** 某部位当前选了什么。 */
export function partOf(options: ReverseOptions, id: PartId): PartOption {
  return options.parts[id] ?? defaultPartOption()
}

/** 自填但没写内容的部位（反推前要拦下，否则提示词里会带一个空的「按用户意图」）。 */
export function emptyTextParts(options: ReverseOptions): PartId[] {
  if (options.subject !== 'person') return []
  return PART_IDS.filter((id) => {
    const part = partOf(options, id)
    return part.source === 'text' && part.text.trim() === ''
  })
}

/** 「已改 N 项」的数字：偏离「保留原图」的部位 + 非默认 NSFW + 非人物修改要求（非空才算）。 */
export function changedCount(options: ReverseOptions): number {
  if (options.subject !== 'person') return options.modifyText.trim() === '' ? 0 : 1
  let count = PART_IDS.filter((id) => partOf(options, id).source !== 'original').length
  if (options.nsfw !== '') count += 1
  return count
}

/**
 * 两份选项是否等价（判断「参数已改，正文是上一次的」）。
 *
 * 只比较真正会影响提示词的字段：没启用的来源里残留的 text / ownRef 不算差异
 * （用户切走再切回来，不该被标成"改了参数"）。非人物下四部位与 NSFW 不参与比较。
 */
export function optionsEquivalent(used: ReverseOptions | undefined, current: ReverseOptions): boolean {
  if (used === undefined) return true
  return normalizeOptions(used) === normalizeOptions(current)
}

/**
 * options 的规范化字符串（等价比较用）。
 *
 * 对旧形状（A1/B2 那一套）也要容错：旧结果里的 `options` 会被拿来和当前新选项比较，
 * 读不到新字段时按「旧结果一定不是用新参数生成的」处理（比较结果不同 → 显示旧标记），
 * 绝不因为旧字段缺失而抛错。
 */
export function normalizeOptions(options: ReverseOptions): string {
  const raw = (options ?? {}) as Partial<ReverseOptions> & Record<string, unknown>
  // 旧形状（A1/B2…，没有 subject / parts）永远不能和新参数判成等价：
  // 它是按旧档位语义生成的正文，不是「新默认（四项都保留原图）」生成的结果。
  if (raw.subject !== 'person' && raw.subject !== 'other') return `legacy:${JSON.stringify(options ?? null)}`
  const subject: SubjectKind = raw.subject === 'other' ? 'other' : 'person'
  const modifyText = typeof raw.modifyText === 'string' ? raw.modifyText.trim() : ''
  if (subject === 'other') return JSON.stringify({ subject, modifyText })
  const parts = (typeof raw.parts === 'object' && raw.parts !== null ? raw.parts : {}) as Record<string, unknown>
  return JSON.stringify({
    subject: 'person',
    parts: PART_IDS.map((id) => {
      const item = (typeof parts[id] === 'object' && parts[id] !== null ? parts[id] : {}) as Record<string, unknown>
      const source: PartSource = item.source === 'reference' || item.source === 'text' ? item.source : 'original'
      const ownRef = source === 'reference' && PART_SPECS[id].canOwnRef && item.ownRef === true
      const text = source === 'text' && typeof item.text === 'string' ? item.text.trim() : ''
      return [id, source, ownRef, text]
    }),
    nsfw: raw.nsfw === 'mild' || raw.nsfw === 'moderate' ? raw.nsfw : '',
  })
}
