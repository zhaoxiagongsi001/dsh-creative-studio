/**
 * 参考图计划（2026-12-19 重构）——界面提示 / 最终提示词分工表 / 生图槽位的唯一来源。
 *
 * 规则（老板拍板）：
 *   · 人物模式下，脸 / 身材 / 服装 / 姿势 只要选了「参考图」，默认都共用同一张「主参考图」；
 *   · 身材 / 服装 / 姿势 勾了「单独参考图」的，各占一张专属参考图；
 *   · 脸没有单独参考图：换脸 = 参考图 永远用主参考图；
 *   · 只对本次真正需要贴的图连续编号：没人用主参考图时它不占位，单独图从 1 起编。
 *
 * 反推阶段模型只看到原图；这里算出的「参考图 N」是给生图阶段贴图用的，
 * 生图面板的槽位标签与它同源。
 */
import { PART_IDS, PART_SPECS, partOf, type PartId, type ReverseOptions } from './params.ts'

/** 一条参考图计划：第 index 张参考图，由哪些部位使用。 */
export interface ReferencePlanEntry {
  /** 参考图编号（1 起，只对真正需要的图连续编）。 */
  index: number
  /** shared = 共用的主参考图；own = 某部位专用的单独参考图。 */
  kind: 'shared' | 'own'
  /** kind === 'own' 时：这是哪个部位的专属图。 */
  part?: PartId
  /** 哪些部位从这个编号的参考图取内容（顺序即 脸→身材→服装→姿势）。 */
  parts: PartId[]
}

/**
 * 由选项算出参考图计划（纯函数）。
 *
 * @param options - 当前参数。
 * @returns 参考图计划；非人物或没有任何「参考图」来源时为空数组。
 */
export function planReferences(options: ReverseOptions): ReferencePlanEntry[] {
  if (options.subject !== 'person') return []
  const entries: ReferencePlanEntry[] = []

  // 主参考图：脸一定共用；身材 / 服装 / 姿势 没勾「单独参考图」的也共用。
  const sharedParts: PartId[] = []
  for (const id of PART_IDS) {
    const part = partOf(options, id)
    if (part.source !== 'reference') continue
    if (!PART_SPECS[id].canOwnRef || part.ownRef !== true) sharedParts.push(id)
  }
  if (sharedParts.length > 0) entries.push({ index: 1, kind: 'shared', parts: sharedParts })

  // 单独参考图：按固定顺序 身材 → 服装 → 姿势 连续编号。脸没有单独图。
  for (const id of PART_IDS) {
    if (!PART_SPECS[id].canOwnRef) continue
    const part = partOf(options, id)
    if (part.source === 'reference' && part.ownRef === true) {
      entries.push({ index: entries.length + 1, kind: 'own', part: id, parts: [id] })
    }
  }
  return entries
}

/** 一张参考图在分工表/槽位里的名字：主参考图 / 身材参考图 / 服装参考图 / 姿势参考图。 */
export function referenceEntryLabel(entry: ReferencePlanEntry): string {
  if (entry.kind === 'shared') return '主参考图'
  return `${PART_SPECS[entry.part ?? 'body'].noun}参考图`
}

/** 某部位实际用的是第几张参考图；不是参考图来源（或非人物）时 undefined。 */
export function referenceIndexOf(plan: readonly ReferencePlanEntry[], part: PartId): number | undefined {
  return plan.find((entry) => entry.parts.includes(part))?.index
}

/**
 * 让模型逐行照抄到 `# 0` 开头的参考图分工表（后台拼 L1 用；界面不展示这几行）。
 * 例：本次生图会提供 2 张参考图：
 *     · 参考图 1 = 主参考图（脸、身材取自它；不取图中其他内容）
 *     · 参考图 2 = 服装参考图（服装取自它；不取图中其他内容）
 */
export function referencePlanLines(plan: readonly ReferencePlanEntry[]): string[] {
  if (plan.length === 0) return []
  const lines: string[] = [`本次生图会提供 ${plan.length} 张参考图：`]
  for (const entry of plan) {
    const parts = entry.parts.map((id) => PART_SPECS[id].noun).join('、')
    lines.push(`· 参考图 ${entry.index} = ${referenceEntryLabel(entry)}（${parts}取自它；不取图中其他内容）`)
  }
  return lines
}

/** 生图槽位标签：`主参考图（脸·身材）`、`服装参考图`（不带编号）。 */
export function referenceSlotLabel(entry: ReferencePlanEntry): string {
  const label = referenceEntryLabel(entry)
  if (entry.kind === 'own') return label
  const parts = entry.parts.map((id) => PART_SPECS[id].noun).join('·')
  return `${label}（${parts}）`
}

/**
 * 把参考图计划转成界面/草稿层的槽位标签（shared / own + 标签 + 部位）。
 * 与 `referenceSlotLabel` 同源；生图槽位标签、最终提示词分工表不会漂。
 */
export function referenceSlotsOf(plan: readonly ReferencePlanEntry[]): Array<{
  index: number
  role: 'shared' | 'own'
  label: string
  parts: PartId[]
}> {
  return plan.map((entry) => ({
    index: entry.index,
    role: entry.kind,
    label: referenceSlotLabel(entry),
    parts: [...entry.parts],
  }))
}

/**
 * 参数带底部那行小字：「生图需贴 2 张参考图：1 主参考图（脸·身材） · 2 服装参考图」。
 * 计划为空时返回「不需要贴参考图」——让用户看到「现在不贴图」也是明确状态。
 */
export function referenceHintText(plan: readonly ReferencePlanEntry[]): string {
  if (plan.length === 0) return '不需要贴参考图'
  const list = plan.map((entry) => `${entry.index} ${referenceSlotLabel(entry)}`).join(' · ')
  return `生图需贴 ${plan.length} 张参考图：${list}`
}
