/**
 * 变更表 Δ（2026-12-19 重构）：勾选项 → 数据（不是文案）。
 *
 * 旧 Δ 是「维度 KEEP / REPLACE / FREE + A/B/C/D 档位」的级联；新模型只有主体与四部位来源：
 *   · 人物：四部位各是 original / reference / text；reference 的部位由参考图计划拿到编号；
 *   · 非人物：没有四部位，只有 modifyText 是否为空；
 *   · overrides（L3 吊销）、mode（copy / replace）由同一份选项派生。
 *
 * 参考图编号、分工表行、界面提示、生图槽位都从 `plan.ts` 的同一份计划来；
 * 这里只把「部位 → 编号」和 override 结果装进一个结构，供 compose / 测试 / 响应使用。
 */
import { PART_IDS, partOf, type PartId, type PartSource, type ReverseOptions, type SubjectKind } from './params.ts'
import {
  planReferences,
  referencePlanLines,
  referenceSlotLabel,
  referenceIndexOf,
  type ReferencePlanEntry,
} from './plan.ts'
import { overridesFor, type OverrideEntry } from './skill-overrides.ts'

/** 一个部位的来源裁决（人物模式下 4 条；非人物为空数组）。 */
export interface PartPlan {
  part: PartId
  source: PartSource
  /** 来源是参考图时：用第几张参考图（由 plan.ts 计算）。 */
  refIndex?: number
  /** 来源是自填时：用户填的原文。 */
  text?: string
}

/** 变更表 Δ（新模型）。 */
export interface Delta {
  /** copy = 没改任何部位（人物四项原图 / 非人物无修改要求）；replace = 至少一项要改。 */
  mode: 'copy' | 'replace'
  subject: SubjectKind
  /** 人物四部位的来源；非人物为空数组（非人物没有逐部位口径）。 */
  parts: PartPlan[]
  /** 参考图计划（与界面提示 / 分工表 / 槽位同源）。非人物为空。 */
  referencePlan: ReferencePlanEntry[]
  /** 技能被吊销的描写权（L3 用）。 */
  overrides: OverrideEntry[]
}

/** 算 Δ（纯函数）。 */
export function buildDelta(options: ReverseOptions): Delta {
  const subject = options.subject
  if (subject === 'other') {
    const modify = options.modifyText.trim()
    return {
      mode: modify === '' ? 'copy' : 'replace',
      subject,
      parts: [],
      referencePlan: [],
      overrides: overridesFor(options),
    }
  }
  const plan = planReferences(options)
  const parts: PartPlan[] = PART_IDS.map((part) => {
    const option = partOf(options, part)
    if (option.source === 'reference') {
      return { part, source: 'reference', refIndex: referenceIndexOf(plan, part) }
    }
    if (option.source === 'text') return { part, source: 'text', text: option.text.trim() }
    return { part, source: 'original' }
  })
  return {
    mode: parts.some((item) => item.source !== 'original') ? 'replace' : 'copy',
    subject,
    parts,
    referencePlan: plan,
    overrides: overridesFor(options),
  }
}

/** 按部位取一条（非人物没有 → undefined）。 */
export function partPlanOf(delta: Delta, part: PartId): PartPlan | undefined {
  return delta.parts.find((item) => item.part === part)
}

/** 分工表行（照抄进 # 0 开头；没有参考图时为空数组）。与预设样例逐字一致。 */
export function referencePlanText(delta: Delta): string[] {
  return referencePlanLines(delta.referencePlan)
}

/** 分工表里每张图的槽位标签（`1 主参考图（脸·服装）`）。 */
export function referenceLabels(delta: Delta): string[] {
  return delta.referencePlan.map((entry) => `${entry.index} ${referenceSlotLabel(entry)}`)
}

/** 参数带底部那行提示由 plan.ts 的 `referenceHintText(plan)` 直接算（同一份，不在这里再包一层）。 */

/** 「取 / 不取清单」按哪些参考图（有点像旧的 detail）—— 断言 / 排查用，不直接进 system。 */
export function takeSummary(delta: Delta): string[] {
  return delta.referencePlan.map((entry) => `${entry.index} ${referenceSlotLabel(entry)}`)
}
