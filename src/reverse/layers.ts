/**
 * system 分层：L0 硬规则 → L1 任务契约 → L2 变更指令 → L3 冲突裁决 →
 * L4 技能背景 → L5 输出协议（2026-12-19 重构）。
 *
 * 位置即优先级。新模型下：
 *   · L1 分人物 / 非人物两版；人物有参考图计划时把分工表逐行写进来，并要求照抄到 # 0 开头；
 *   · L2 由 rules.ts 按「部位 × 来源」渲染；
 *   · L3 只列按来源生效的吊销条目（skill-overrides.ts）；
 *   · L4 技能正文只作写作风格；L5 固定 GPT Image 输出协议（不再有方言参数）。
 *
 * 预算仍是硬约束：超预算不是警告，而是自检失败。总长上限 9500 不变。
 */
import { protocolInstruction } from './protocol.ts'
import { PART_IDS, type ReverseOptions } from './params.ts'
import { planReferences, referencePlanLines, type ReferencePlanEntry } from './plan.ts'
import type { SkillBundle } from './skill.ts'
import { HARD_RULES } from './rules.ts'
import type { LayerId, SystemLayer } from './layers-types.ts'
import type { Delta } from './delta.ts'

export type { LayerId, SystemLayer }

/**
 * 各层字符预算（§5.1 建议值；实现后按实测回填）。
 *
 * 2026-12-19 新模型实测（夹具技能、阈值内）：L1 最高 475（有分工表 + 照抄要求），
 * L2 最高 1814（四部位全参考图），L3 最高 **413**（四部位全参考图：8 条吊销）。
 * L3 原建议 400 容不下四部位全开 → 按实测回填 420；L1 仍留 900 的余量给不同计划。
 */
export const LAYER_BUDGETS: Record<LayerId, number> = {
  L0: 600,
  L1: 900,
  L2: 3000,
  L3: 420,
  L4: 2800,
  L5: 800,
}

/** 层标题（拼进 system 的标记 → 断言靠它定位）。 */
export const LAYER_TITLES: Record<LayerId, string> = {
  L0: '硬规则',
  L1: '任务契约',
  L2: '变更指令',
  L3: '冲突裁决',
  L4: '技能背景',
  L5: '输出协议',
}

/** system 里的层顺序（顺序即优先级）。 */
export const LAYER_ORDER: readonly LayerId[] = ['L0', 'L1', 'L2', 'L3', 'L4', 'L5']

/** L4 的固定前置声明（逐字固定，别改）。 */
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

/** L0：硬规则（HARD_RULES 已删掉 Gemini 半句）。 */
export function renderL0(): SystemLayer {
  return layerOf('L0', HARD_RULES)
}

/** 这次哪些参考图负责哪些部位（用于 L1 的「正文不许写具体内容」行）。 */
function refOwnerGroups(plan: readonly ReferencePlanEntry[]): string[] {
  const groups: string[] = []
  for (const entry of plan) {
    const names = entry.parts.map((id) => PART_IDS.includes(id) ? PART_NAMES[id] : id)
    if (names.length > 0) groups.push(`${names.join('、')}由参考图 ${entry.index} 决定`)
  }
  return groups
}

const PART_NAMES: Record<(typeof PART_IDS)[number], string> = {
  face: '脸',
  body: '身材',
  clothing: '服装',
  pose: '姿势',
}

/**
 * L1：任务契约（人物 / 非人物两版）。
 *
 * 非人物不出现参考图分工表，也不要求照抄；人物没有参考图时明确写「不需要贴参考图」。
 */
export function renderL1(options: ReverseOptions): SystemLayer {
  const lines: string[] = []
  const plan = planReferences(options)

  if (options.subject === 'other') {
    const modify = options.modifyText.trim()
    lines.push('本次反推的输入只有 1 张图：原图（被反推的素材）。任务是「画面复刻（非人物）」：主体不是人物，按原图如实描述全部六段；不做人物替换，不写「参考图 N」这类归属句，不需要贴参考图。')
    lines.push(modify === ''
      ? '本次没有修改要求：六段全部按原图如实写。'
      : '只把用户写到的修改落到对应段落；没提到的方面一律照原图，其余六段照原图如实写。')
    lines.push('技能里的读图工具、回显判定理由、保存 txt 等本地流程步骤在本链路不适用。')
    return layerOf('L1', lines.join('\n'))
  }

  lines.push('本次反推的输入只有 1 张图：原图（被反推的素材）。任务是「人物改图」：主体是人物，只按 L2 的逐部位来源表写；构图、机位、景别、光效、场景、色调、道具一律以原图为准。')

  if (plan.length === 0) {
    lines.push('本次**不需要**贴参考图：正文里不要出现「参考图 N」这类归属句；标为「自填」的部位按用户意图扩写，其余部位照原图如实写。')
  } else {
    const planLines = referencePlanLines(plan)
    lines.push(...planLines)
    // 括号句只给反推模型看，不在要求照抄的 planLines 里（最终提示词 # 0 不会带它）。
    lines.push(plan.length === 1
      ? '（本次反推你现在看不到这张参考图，不要猜它的内容。）'
      : '（本次反推你现在看不到这些参考图，不要猜它们的内容。）')
    lines.push(`请把上面这份分工表**逐行照抄**到 \`# 0\` 段开头（共 ${planLines.length} 行：第 1 行照抄「${planLines[0]}」，后面每条「· 参考图 i = …」也逐条照抄；编号与角色一字不改），再写 0 段其余内容。`)
    lines.push('原图不要编进分工表：分工表只列「生图时会贴的参考图」，原图信息用文字写死。')
    lines.push(`正文不许写具体内容：${refOwnerGroups(plan).join('；')}，只写「取自参考图 N」的归属句与画面关系（占比 / 走向 / 受光 / 褶皱 / 机位），不写它们的具体长相、款式、颜色、角度等细节。`)
  }
  // 自填部位同样要遵守 L2 的扩写口径与 L3 的吊销，这里不重复正文。
  lines.push('技能里的读图工具、回显判定理由、保存 txt 等本地流程步骤在本链路不适用。')
  return layerOf('L1', lines.join('\n'))
}

/** L2：变更指令（正文由 rules.ts 按来源表生成，这里只加层标记与预算）。 */
export function renderL2Layer(body: string): SystemLayer {
  return layerOf('L2', body)
}

/** L3：冲突裁决（技能被吊销的描写权，登记表在 skill-overrides.ts）。 */
export function renderL3(delta: Delta): SystemLayer {
  const lines: string[] = ['下面这些技能写法本轮**一律不执行**，冲突时以 L0–L3 为准：']
  for (const item of delta.overrides) lines.push(`· ${item.skillEntry}`)
  return layerOf('L3', lines.join('\n'))
}

/** L4：技能背景（前置固定声明 + 裁剪后的技能正文）。 */
export function renderL4(skill: SkillBundle): SystemLayer {
  const body = skill.text === ''
    ? `${SKILL_PREAMBLE}\n\n（技能未加载：本次没有写作背景参考，按 L0–L3 与输出协议直接写。）`
    : `${SKILL_PREAMBLE}\n\n${skill.text}`
  return layerOf('L4', body)
}

/** L5：输出协议（固定 GPT Image 写法；不再接受方言参数）。 */
export function renderL5(): SystemLayer {
  return layerOf('L5', protocolInstruction())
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

/** 检查各层预算。 */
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

/** 整份 system 的总字符上限。 */
export const SYSTEM_CHAR_LIMIT = 9500

/**
 * 参考图分工表是否与计划逐行一致（编号 / 角色 / 部位一字不改）。
 * @param plan - `planReferences(options)` 的结果。
 * @param text - 要检查的正文（system 或模型输出的 # 0 开头）。
 */
export function referenceTableMatches(plan: readonly ReferencePlanEntry[], text: string): boolean {
  const expected = referencePlanLines(plan)
  return expected.every((line) => text.includes(line))
}
