/**
 * system 分层：L0 硬规则 → L1 任务契约 → L2 变更指令 → L3 冲突裁决 →
 * L2b 卡片库 → L4 技能背景 → L5 输出协议。
 *
 * ## 位置即优先级
 *
 * 重构前的拼装顺序是反的：技能 43% + 卡片库 33% 在前，参数口径 18% 在后，
 * 唯一的优先级声明只有 76 字符。模型读到的是「先让你描述清楚」，然后才是
 * 「这几项别写」—— 于是它按技能写，出图回到原图。
 *
 * 现在每一层都有**可见标记**（`【L1 任务契约】` 这种），既给模型看，也给断言看
 * （`rules-check` 断言顺序与预算，`golden-check` 逐字节比对）。
 *
 * ## 预算
 *
 * 每层都有字符预算（需求 FR-5）。超预算**不是警告，是失败** —— 自检直接红，
 * 否则「system 悄悄胖回去」这件事永远不会有人发现（NFR-1）。
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { pluginRoot } from '../plugin-root.ts'
import { protocolInstruction } from './protocol.ts'
import { referencePlanText, dimensionOf, type Delta } from './delta.ts'
import type { DimensionId } from './spec.ts'
import type { SkillBundle } from './skill.ts'
import { HARD_RULES } from './rules.ts'
import type { LayerId, SystemLayer } from './layers-types.ts'

export type { LayerId, SystemLayer }

/** 各层字符预算（需求 FR-5；L2b 由老板 2026-11-16 拍板从 1200 抬到 1600）。 */
export const LAYER_BUDGETS: Record<LayerId, number> = {
  L0: 600,
  L1: 500,
  L2: 3000,
  L3: 400,
  L2b: 1600,
  L4: 2800,
  L5: 800,
}

/** 层标题（拼进 system 的标记 → 断言靠它定位）。 */
export const LAYER_TITLES: Record<LayerId, string> = {
  L0: '硬规则',
  L1: '任务契约',
  L2: '变更指令',
  L3: '冲突裁决',
  L2b: '卡片库',
  L4: '技能背景',
  L5: '输出协议',
}

/** system 里的层顺序（顺序即优先级，断言 1 就查它）。 */
export const LAYER_ORDER: readonly LayerId[] = ['L0', 'L1', 'L2', 'L3', 'L2b', 'L4', 'L5']

/** L4 的固定前置声明（需求 FR-5.4，逐字固定，别改）。 */
export const SKILL_PREAMBLE =
  '以下技能正文仅作写作风格与结构参考；与 L0–L3 冲突时一律以 L0–L3 为准。'

/** 拼一层。 */
function layerOf(id: LayerId, body: string): SystemLayer {
  return {
    id,
    title: LAYER_TITLES[id],
    body,
    chars: body.length,
    budget: LAYER_BUDGETS[id],
  }
}

/** L0：硬规则。 */
export function renderL0(): SystemLayer {
  return layerOf('L0', HARD_RULES)
}

/**
 * L1：任务契约。
 *
 * 这一层是重构新增的**跨阶段事实层**：反推只看到原图，而正文里会出现「参考图 N」。
 * 以前这些事实散在 B2/C2 的正文句里，每加一个替换档位就要重写一遍，还容易自相矛盾。
 */
export function renderL1(delta: Delta): SystemLayer {
  const lines: string[] = []
  lines.push('本次反推的输入只有 1 张图：原图（被反推的素材）。构图、机位、景别、光效、场景、色调、道具一律以原图为准。')

  if (delta.referencePlan.length === 0) {
    lines.push('本次**不需要**贴参考图：正文里不要出现「参考图 N」这类归属句，所有维度按原图如实写。')
  } else {
    const planLines = referencePlanText(delta)
    lines.push(planLines.join('\n'))
    // 需求 FR-7.2：这份分工表必须**原样出现在提示词开头**（用户复制去生图时要看到）。
    // 放在 # 0 段内部而不是协议之外，是为了不破坏「前两行类型/卡片 + # 0–# 6」的输出协议。
    // 行数不写死：只换一项时只有「表头 + 1 行」（A3 就是这样），写「三行」会逼模型自己改格式
    // ——2026-11-16 真机验证里 A3 被改成编号列表，就是这句写死导致的。
    lines.push(`请把上面这份分工表**逐行照抄**到 \`# 0\` 段开头（${planLines.length} 行，编号与角色一字不改），再写 0 段其余内容。`)
    lines.push('原图不要编进分工表：分工表只列「生图时会贴的参考图」，原图信息用文字写死。')
    const replacedNames = delta.dimensions
      .filter((item) => item.mark === 'REPLACE')
      .map((item) => DIMENSION_NAME[item.dimension])
      .filter((name): name is string => name !== undefined)
    if (replacedNames.length > 0) {
      lines.push(`正文不许写具体内容：${replacedNames.join('、')} 由参考图决定，只写「取自参考图 N」的归属句与画面关系（占比 / 走向 / 受光 / 褶皱 / 机位），不写它们的款式、颜色、角度等细节。`)
    }
  }

  lines.push('技能里的读图工具、回显判定理由、保存 txt 等本地流程步骤在本链路不适用。')
  return layerOf('L1', lines.join('\n'))
}

/** 维度中文名（L1 正文用）。 */
const DIMENSION_NAME: Partial<Record<string, string>> = {
  face: '面部',
  body: '身形',
  pose: '姿态',
  clothing: '服装',
  composition: '构图',
  lighting: '光线',
  scene: '场景',
  color: '色调',
  props: '道具',
}

/**
 * L2：变更指令。
 *
 * 正文由 `rules.ts` 的渲染器生成（Δ → 中文口径句），这一层只负责标记与预算。
 */
export function renderL2Layer(body: string): SystemLayer {
  return layerOf('L2', body)
}

/** L3：冲突裁决（技能被吊销的描写权，登记表在 `skill-overrides.ts`）。 */
export function renderL3(delta: Delta): SystemLayer {
  const lines: string[] = ['下面这些技能写法本轮**一律不执行**，冲突时以 L0–L3 为准：']
  for (const item of delta.overrides) {
    lines.push(`· ${item.skillEntry}`)
  }
  return layerOf('L3', lines.join('\n'))
}

/**
 * L2b：卡片库（60 张卡的 id + 名称，**去掉 why**）。
 *
 * why 是给人看的推荐理由，模型挑 id 只需要「id ↔ 名字」。去掉 why 从 4500 字符
 * 压到 1600 以内，是 system 瘦身最大的一刀（需求 FR-5）。
 */
export async function renderL2b(): Promise<SystemLayer> {
  const raw = await readTextOrEmpty(path.join(pluginRoot(), 'data', 'suggestion-cards.json'))
  if (raw === '') return layerOf('L2b', '（卡片库不可用：只输出「卡片：无」）')
  let groups: Array<{ type: string; label: string; cards: Array<{ id: string; name: string }> }>
  try {
    groups = JSON.parse(raw)
  } catch {
    return layerOf('L2b', '（卡片库解析失败：只输出「卡片：无」）')
  }
  if (!Array.isArray(groups)) return layerOf('L2b', '（卡片库格式不对：只输出「卡片：无」）')

  const lines: string[] = ['可用卡片 id（挑推荐时只能从这里选，2–4 个）：']
  for (const group of groups) {
    if (!Array.isArray(group.cards) || group.cards.length === 0) continue
    const cards = group.cards.map((card) => `${card.id} ${card.name}`).join('；')
    lines.push(`〔${group.label}〕${cards}`)
  }
  return layerOf('L2b', lines.join('\n'))
}

/** L4：技能背景（前置固定声明 + 裁剪后的技能正文）。 */
export function renderL4(skill: SkillBundle): SystemLayer {
  const body = skill.text === ''
    ? `${SKILL_PREAMBLE}\n\n（技能未加载：本次没有写作背景参考，按 L0–L3 与输出协议直接写。）`
    : `${SKILL_PREAMBLE}\n\n${skill.text}`
  return layerOf('L4', body)
}

/** L5：输出协议（收尾，模型对最近一条指令遵守率最高）。 */
export function renderL5(dialect: string): SystemLayer {
  return layerOf('L5', protocolInstruction(dialect))
}

/** 读文件，失败返回空串。 */
async function readTextOrEmpty(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return ''
  }
}

/** 一层的渲染结果里带标记的正文（拼 system 用）。 */
export function markedBody(layer: SystemLayer): string {
  return `【${layer.id} ${layer.title}】\n${layer.body}`
}

/** 把各层按顺序拼成 system 正文。 */
export function assembleLayers(layers: readonly SystemLayer[]): string {
  return layers.map((layer) => markedBody(layer)).join('\n\n')
}

/** 预算检查结果。 */
export interface BudgetViolation {
  id: LayerId
  chars: number
  budget: number
  over: number
}

/**
 * 检查各层预算。
 *
 * @param layers - 已渲染的层。
 * @returns 超预算的层（空数组 = 全绿）。
 */
export function budgetViolations(layers: readonly SystemLayer[]): BudgetViolation[] {
  const violations: BudgetViolation[] = []
  for (const layer of layers) {
    const budget = LAYER_BUDGETS[layer.id]
    if (layer.chars > budget) {
      violations.push({ id: layer.id, chars: layer.chars, budget, over: layer.chars - budget })
    }
  }
  return violations
}

/** 整份 system 的总字符上限（需求 FR-5.1）。 */
export const SYSTEM_CHAR_LIMIT = 9500

/**
 * 参考图分工表是否与 Δ 完全一致（断言 5 的实现）。
 *
 * 抽成函数而不是写在自检里：界面提示、提示词、断言读的是同一段派生逻辑。
 */
export function referenceTableMatches(delta: Delta, text: string): boolean {
  const expected = referencePlanText(delta)
  return expected.every((line) => text.includes(line))
}

/** 某个维度是否 REPLACE（断言 3 用它挑 REPLACE 小节）。 */
export function isReplaced(delta: Delta, dimension: DimensionId): boolean {
  return dimensionOf(delta, dimension)?.mark === 'REPLACE'
}
