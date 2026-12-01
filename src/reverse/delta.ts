/**
 * ① 变更表 Δ：把「用户勾了什么 + 这次有哪几张图」算成**数据**，不是文案。
 *
 * ## 为什么要有中间产物
 *
 * 重构前没有 Δ：变更逻辑散在 `rules.ts` 的 if/else 里，界面上再手抄一遍。
 * 于是同一件事有两个实现：提示词一句一套说法，界面说明另一套，自检断言第三套。
 *
 * 现在 ① 的唯一产物是 Δ。它是**唯一**回答下面三个问题的地方：
 *
 * 1. 每个维度是 KEEP / REPLACE / FREE（技能在这个维度有没有描写权）；
 * 2. REPLACE 的维度从哪张图取、编号是几（生图槽标签与提示词分工表同源）；
 * 3. 任务模式是复刻还是替换（决定文体与复刻语言能不能用）。
 *
 * 界面说明、提示词正文、自检断言、golden 快照全部从它派生 —— 改语义只改这里。
 *
 * ## 维度 → 参考图来源（需求 §3.5 定稿）
 *
 * | 维度 | 启用条件 | 来源 | 说明 |
 * |---|---|---|---|
 * | 面部 | `person !== 'none'` | 人物图 | 必贴 |
 * | 身形 | `A2` / `A3` | 人物图（同一张） | 人物图需看得全身 |
 * | 姿态 | `A3` | 人物图（同一张） | A3 语义就是「整身放进来」 |
 * | 姿态 | `A2` + `C2` | 姿态图 | 单独一张，只取姿态 |
 * | 服装 | `B2` | 服装图 | 只取衣物 |
 *
 * 编号规则：**面部 → 服装 → 姿态**，只编启用项、连续编号。同一张人物图承担
 * 「脸 / 身形 / 姿态」三项时只占一个编号，不重复贴图。
 */
import { poseFollowsReference, personOf, clothingOf, poseOf, type DimensionId, type Mark, type ReverseOptions, type Source, type TaskMode } from './spec.ts'
import { overridesFor, type OverrideEntry } from './skill-overrides.ts'

/** 参考图角色（顺序即编号顺序，需求 §7.1）。 */
export type ReferenceRole = 'face' | 'clothing' | 'pose'

/**
 * 参考图分工的一条。
 *
 * `label` 是**生图槽上显示的字**（`1 面部` / `1 人物` / `2 服装` / `3 姿态`），
 * 与提示词开头的分工表逐字一致 —— 断言 6 就是比对这两处。
 */
export interface ReferencePlanEntry {
  /** 编号（1 起，连续）。 */
  index: number
  role: ReferenceRole
  /** 槽位标签：`面部` / `人物` / `服装` / `姿态`。 */
  label: string
  /**
   * 这张图要求「完整人物」还是只要局部。
   *
   * true = 需要一张能看清全身的人物图（A2 换身材 / A3 整身换人）。
   * 界面据此提示「这张要全身，否则生图会编」。
   */
  needFullBody: boolean
  /** 该图承担哪些维度（排查与断言用）。 */
  dimensions: DimensionId[]
}

/** 一个维度的裁决。 */
export interface DimensionPlan {
  dimension: DimensionId
  mark: Mark
  source: Source
  /** REPLACE 且来源是生图参考图时，对应参考图编号。 */
  refIndex?: number
  /** 落点：`1.1` | `1.2` | `1.3` | `1.4` | `1.5` | `3` | `6` … */
  slots: string[]
  /** 一句话：为什么这样标记（给断言与排查用）。 */
  why: string
}

/** 任务模式（由参数自动推导，用户不用选）。 */
export type { TaskMode } from './spec.ts'

/** L3 覆盖登记表里的一条（技能被吊销的描写权）。 */
export type { OverrideEntry } from './skill-overrides.ts'

/** 锁定维度的撤下记录。 */
export interface DroppedLock {
  dimension: string
  reason: string
}

/**
 * 变更表 Δ。
 *
 * 字段与需求 §5.2 一致，另加两处**扩展**（需求未列但渲染必需）：
 * `locks`（锁定维度被撤下时的原因要写进第 6 段）与 `referencePlan[].label`
 * （生图槽标签与分工表必须同源，放一起就永远不会漂）。
 */
export interface Delta {
  mode: TaskMode
  dimensions: DimensionPlan[]
  referencePlan: ReferencePlanEntry[]
  /**
   * 让步维度：本次**不由原图决定**、且不占参考图编号的维度。
   *
   * 两个消费者，语义是同一个：
   * 1. `locks` 撤下判定（该维度已让步 → 不能同时锁原图）；
   * 2. D 组（重绘强度）口径句的边界收敛（`spec.ts` 的 `redrawFragmentOf`）。
   *
   * 元素 = Δ 里 mark !== 'KEEP' 的维度（面部除外：它是替换目标，不算让步），
   * 另加 A3 的「构图 / 光线」两项（规范 §2.3 主动放弃取景位置锁定、6.3 光效可让步）。
   */
  concessions: DimensionId[]
  /** 技能被吊销的描写权（L3 层逐条写进 system）。 */
  overrides: OverrideEntry[]
  /** 锁定维度：保留的与被撤下的。 */
  locks: { kept: string[]; dropped: DroppedLock[] }
}

/** 按维度 id 取一条（找不到返回 undefined）。 */
export function dimensionOf(delta: Delta, dimension: DimensionId): DimensionPlan | undefined {
  return delta.dimensions.find((item) => item.dimension === dimension)
}

/** 取某个 REPLACE 维度的参考图编号（非 REPLACE 返回 undefined）。 */
export function refIndexOf(delta: Delta, dimension: DimensionId): number | undefined {
  return dimensionOf(delta, dimension)?.refIndex
}

/** 参考图分工人话表（提示词开头与界面提示共用）。 */
export function referencePlanText(delta: Delta): string[] {
  if (delta.referencePlan.length === 0) return []
  const lines: string[] = [`本次生图会提供 ${delta.referencePlan.length} 张参考图：`]
  for (const entry of delta.referencePlan) {
    lines.push(`· 参考图 ${entry.index} = ${roleDescription(entry)}`)
  }
  return lines
}

/**
 * 一张参考图在分工表里的说明（「只取什么、不取什么」）。
 *
 * 2026-12-01 P1-3：**按这张图这次真正负责的维度来说**，不再按「是不是人物图 + 要不要换身材」
 * 硬编码。旧实现给 A2 的人物图写成「脸 / 身形 / **姿态**都从这张取」，而 `buildDelta` 给 A2
 * 登记的维度只有 face/body —— 于是分工表与 L2 的「姿态…完全按原图」正面矛盾，
 * 坏串还固化进了 golden 05/06/07。
 * @param entry - 分工表里的一项（`dimensions` 就是这张图要提供的维度）。
 * @returns 人话描述。
 */
function roleDescription(entry: ReferencePlanEntry): string {
  if (entry.role === 'face') {
    const dims = entry.dimensions
    // A1（以及任何只取面部的场景）：单维度，保持原来那句最短的说法。
    if (dims.length === 1 && dims[0] === 'face') {
      return '面部图（只取脸、脸型、肤色；不取图中其他内容）'
    }
    const parts: string[] = []
    if (dims.includes('face')) parts.push('脸')
    if (dims.includes('body')) parts.push('身形')
    if (dims.includes('pose')) parts.push('姿态')
    /*
     * A3（三维全取）保持原来那句逐字不变 —— 它本来就是对的，改文案只会白改一组快照。
     * 只有「缺姿态」的 A2 需要新说法。
     */
    if (parts.length === 3) {
      return '人物图（脸 / 身形 / 姿态都从这张取；这张要能看清全身，否则生图会编）'
    }
    const what = parts.length > 0 ? parts.join(' / ') : '人物'
    const cover = entry.needFullBody ? '全身' : '身形'
    return `人物图（${what}从这张取；这张要能看清${cover}，否则生图会编）`
  }
  if (entry.role === 'clothing') return '服装图（只取衣服的款式/颜色/面料/图案；不取图中人物与场景）'
  return '姿态图（只取身体重心、躯干朝向、四肢角度与手部动作；不取图中人物与场景）'
}

/** 生图槽标签（`1 面部` 这种），与上面的分工表逐字对应。 */
export function referenceLabels(delta: Delta): string[] {
  return delta.referencePlan.map((entry) => `${entry.index} ${entry.label}`)
}

/** 「生图需贴 2 张参考图：1 面部 · 2 服装」这一行（参数区底部小字用）。 */
export function referenceHintText(delta: Delta): string {
  if (delta.referencePlan.length === 0) return ''
  const list = delta.referencePlan.map((entry) => `${entry.index} ${entry.label}`).join(' · ')
  return `生图需贴 ${delta.referencePlan.length} 张参考图：${list}`
}

/**
 * 锁定维度（界面中文名）→ Δ 维度 id。
 *
 * 撤下判定按这张表查 `concessions`，不再按组合写 if —— 旧实现只认「服装 B2/B3」
 * 与「姿态 A3/C2」两种组合，于是 `A2 + C3`（姿态由用户文字决定）仍然锁着原图姿态、
 * A3 仍然锁构图与光线，提示词里「锁定原图姿态 / 构图」与「换姿态 / 构图让步」并存。
 */
const LOCK_DIMENSION: Readonly<Record<string, DimensionId>> = {
  构图: 'composition',
  光线: 'lighting',
  服装: 'clothing',
  姿态: 'pose',
  背景: 'scene',
  色调: 'color',
}

/**
 * 算 Δ。
 *
 * 纯函数：同样的 options 永远得到同样的 Δ（golden 快照与断言都依赖这一点）。
 *
 * @param options - 界面勾选项。
 */
export function buildDelta(options: ReverseOptions): Delta {
  const person = personOf(options)
  const clothing = clothingOf(options)
  const poseMode = poseOf(options)
  const poseFollows = poseFollowsReference(options)
  const bodyReplaced = person === 'A2' || person === 'A3'

  /* ---- 参考图编号：面部 → 服装 → 姿态，只编启用项 ---- */
  const referencePlan: ReferencePlanEntry[] = []
  const pushRef = (role: ReferenceRole, label: string, needFullBody: boolean, dimensions: DimensionId[]): number => {
    const index = referencePlan.length + 1
    referencePlan.push({ index, role, label, needFullBody, dimensions })
    return index
  }

  const faceIndex = person === 'none'
    ? undefined
    : pushRef(
      'face',
      bodyReplaced ? '人物' : '面部',
      bodyReplaced,
      person === 'A3' ? ['face', 'body', 'pose'] : bodyReplaced ? ['face', 'body'] : ['face'],
    )
  const clothingIndex = clothing === 'B2' ? pushRef('clothing', '服装', false, ['clothing']) : undefined
  const poseIndex = person === 'A2' && poseMode === 'C2' ? pushRef('pose', '姿态', false, ['pose']) : undefined

  /* ---- 逐维度裁决 ---- */
  const dimensions: DimensionPlan[] = []

  // 面部
  dimensions.push(person === 'none'
    ? { dimension: 'face', mark: 'KEEP', source: 'original', slots: ['1.1'], why: '不换人：面部按原图描述' }
    : {
      dimension: 'face',
      mark: 'REPLACE',
      source: 'ref-face',
      ...(faceIndex === undefined ? {} : { refIndex: faceIndex }),
      slots: ['1.1'],
      why: `${person}：面部 100% 取自参考图 ${faceIndex}，正文不写五官`,
    })

  // 身形
  if (person === 'none' || person === 'A1') {
    dimensions.push({
      dimension: 'body',
      mark: 'KEEP',
      source: 'original',
      slots: ['1.2'],
      why: person === 'A1' ? 'A1 只换脸：身形按原图' : '不换人：身形按原图',
    })
  } else {
    dimensions.push({
      dimension: 'body',
      mark: 'REPLACE',
      source: 'ref-face',
      ...(faceIndex === undefined ? {} : { refIndex: faceIndex }),
      slots: ['1.2'],
      why: `${person}：身形比例取自参考图 ${faceIndex}（与面部同一张人物图）`,
    })
  }

  // 姿态
  if (person === 'A3') {
    dimensions.push({
      dimension: 'pose',
      mark: 'REPLACE',
      source: 'ref-face',
      ...(faceIndex === undefined ? {} : { refIndex: faceIndex }),
      slots: ['1.2', '1.3', '3'],
      why: `A3 自带姿态：整体姿态与肢体关系取自参考图 ${faceIndex}（同一张人物图）`,
    })
  } else if (person === 'A2' && poseMode === 'C2') {
    dimensions.push({
      dimension: 'pose',
      mark: 'REPLACE',
      source: 'ref-pose',
      ...(poseIndex === undefined ? {} : { refIndex: poseIndex }),
      slots: ['1.2', '1.3', '3'],
      why: `A2 + C2：姿态取自参考图 ${poseIndex}（姿态图）`,
    })
  } else if (person === 'A2' && poseMode === 'C3') {
    dimensions.push({
      dimension: 'pose',
      mark: 'FREE',
      source: 'user-text',
      slots: ['1.2', '1.3'],
      why: 'A2 + C3：姿态由用户文字决定',
    })
  } else {
    dimensions.push({
      dimension: 'pose',
      mark: 'KEEP',
      source: 'original',
      slots: ['1.3'],
      why: person === 'A2' ? 'A2 + C1：肢体关系按原图，只换身材' : '姿态按原图',
    })
  }

  // 服装
  if (clothing === 'B2') {
    dimensions.push({
      dimension: 'clothing',
      mark: 'REPLACE',
      source: 'ref-clothing',
      ...(clothingIndex === undefined ? {} : { refIndex: clothingIndex }),
      slots: ['1.4'],
      why: `B2：服装取自参考图 ${clothingIndex}（服装图），正文只写归属句`,
    })
  } else if (clothing === 'B3') {
    dimensions.push({
      dimension: 'clothing',
      mark: 'FREE',
      source: 'user-text',
      slots: ['1.4'],
      why: 'B3：服装由用户文字决定',
    })
  } else {
    dimensions.push({ dimension: 'clothing', mark: 'KEEP', source: 'original', slots: ['1.4'], why: 'B1：服装按原图描述' })
  }

  // 画面骨架（永远是 KEEP：换人只动人物，不动构图/光效/场景/色调/道具）
  dimensions.push(
    { dimension: 'composition', mark: 'KEEP', source: 'original', slots: ['3'], why: '构图与机位按原图' },
    { dimension: 'lighting', mark: 'KEEP', source: 'original', slots: ['5'], why: '光源方向与色温按原图' },
    { dimension: 'scene', mark: 'KEEP', source: 'original', slots: ['4'], why: '场景与环境按原图' },
    { dimension: 'color', mark: 'KEEP', source: 'original', slots: ['5'], why: '色调与后期按原图' },
    { dimension: 'props', mark: 'KEEP', source: 'original', slots: ['1.5', '4'], why: '道具与神情按原图' },
  )

  /* ---- 让步维度：本次不由原图决定的维度（锁撤下与 D 组收敛共用一张表） ----
   *
   * 取 Δ 里 mark !== 'KEEP' 的维度，面部除外（它是替换目标，不是让步）；再加 A3 的
   * 构图 / 光线：规范 `person-replace-spec.md` §2.3「3-Shot 主动放弃对具体取景位置的
   * 锁定，只锁画幅 / 机位高度 / 景别与光源方向」、§2.3 的 6 段让步句「光效可让步
   * （允许为照亮姿态小幅调整灯位与光比）」+ §4 让步表「姿态 vs 构图 → 构图让」。 */
  const concessions: DimensionId[] = dimensions
    .filter((item) => item.dimension !== 'face' && item.mark !== 'KEEP')
    .map((item) => item.dimension)
  if (person === 'A3') {
    concessions.push('composition', 'lighting')
  }

  /* ---- 锁定维度：与替换 / 让步维度冲突的自动撤下（需求 FR-2.3） ---- */
  const requested = options.locks ?? []
  const kept: string[] = []
  const dropped: DroppedLock[] = []

  /** 某锁定项被撤下的原因（undefined = 保留）。表驱动：看该维度是否已让步。 */
  const lockDropReason = (lock: string): string | undefined => {
    const id = LOCK_DIMENSION[lock]
    if (id === undefined || !concessions.includes(id)) return undefined
    if (id === 'clothing') return '服装改由 1.4 段决定（B2/B3），不能同时锁原图服装'
    if (id === 'pose') {
      if (person === 'A3') return 'A3 的姿态由档位自带（取自人物图），不能同时锁原图姿态'
      const plan = dimensionOfOf(dimensions, 'pose')
      return plan?.mark === 'REPLACE'
        ? `C2 的姿态取自参考图 ${plan.refIndex ?? '?'}（姿态图），不能同时锁原图姿态`
        : 'C3 的姿态由 1.3 段用户文字决定，不能同时锁原图姿态'
    }
    if (id === 'composition') return 'A3 构图为姿态让步（只锁画幅 / 机位 / 景别），不能同时锁原图构图'
    if (id === 'lighting') return 'A3 光效可让步（允许调灯位与光比），光源方向另行保留，不能整项锁原图光线'
    const plan = dimensionOfOf(dimensions, id)
    return `该维度已由档位接管（${plan?.why ?? '见 Δ'}），不能同时锁原图`
  }

  for (const dimension of requested) {
    const reason = lockDropReason(dimension)
    if (reason !== undefined) {
      dropped.push({ dimension, reason })
      continue
    }
    kept.push(dimension)
  }

  /* ---- 任务模式 ---- */
  const mode: TaskMode = person === 'none' && clothing === 'B1' && !poseFollows ? 'copy' : 'replace'

  /* ---- L3 覆盖：哪些技能描写权被吊销（登记表在 skill-overrides.ts） ---- */
  const overrides = overridesFor(mode, dimensions)

  return { mode, dimensions, referencePlan, concessions, overrides, locks: { kept, dropped } }
}

/** 内部小工具：按维度 id 找（避免重复 find 写法）。 */
function dimensionOfOf(dimensions: DimensionPlan[], dimension: DimensionId): DimensionPlan | undefined {
  return dimensions.find((item) => item.dimension === dimension)
}
