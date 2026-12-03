/**
 * 反推参数区的**界面派生层**（`ReversePane.tsx` 只负责布局与交互）。
 *
 * ## 为什么单独一层
 *
 * 需求 G1/G6 的判据是「界面里搜不到档位字面量」。重构前 `ReversePane.tsx` 有 1428 行，
 * 其中一半是档位常量、hint、互斥判断、校验函数 —— 与 `rules.ts` / `param-notes.ts` /
 * `persist.ts` 各写一份同义实现，改一处必漏两处。
 *
 * 现在界面需要的每一件东西都从这里拿，而这里只做一件事：**把 `spec.ts` 摊成一行行控件**。
 * 布局（哪一行放哪几组、哪些收进「高级」）也在这里声明，面板只负责渲染。
 *
 * 依赖方向：`reverse-ui.ts` → `spec.ts`（纯数据）。反向不成立 —— spec 不许 import 界面。
 */
import {
  SPEC_GROUPS,
  optionsOf,
  lockStrengthOf,
  type GroupId,
  type ReverseOptions,
  type SpecOption,
} from '../reverse/spec.ts'

/** 一行参数控件。 */
export interface UiGroup {
  group: GroupId
  /** 行标签（「换人」「服装」…）。 */
  title: string
  /** 弹层里的一句话总结。 */
  summary: string
  /** 该组的全部档位（顺序即按钮顺序）。 */
  options: readonly SpecOption[]
  /** 默认档位 id（空串 = 这组没有「默认选中」的概念）。 */
  defaultId: string
  /** 是否收进「高级」折叠行。 */
  advanced: boolean
}

/** 全部参数行（顺序即界面行序，需求 §6.1）。 */
export const UI_GROUPS: readonly UiGroup[] = SPEC_GROUPS.map((group) => ({
  group: group.group,
  title: group.title,
  summary: group.summary,
  options: optionsOf(group.group),
  defaultId: group.defaultId,
  advanced: group.advanced,
}))

/** 首屏就摆出来的行（换人 / 服装 / 姿态 / 重绘 / NSFW / 方言 / 建议）。 */
export const BASIC_GROUPS: readonly UiGroup[] = UI_GROUPS.filter((group) => !group.advanced)

/**
 * 收进「高级」的行。
 *
 * 老板 2026-11-16 拍板：**锁脸强度 + 锁定维度**收起来。理由：这两组不是每次都要动 ——
 * 锁脸默认「强」、锁定默认全锁 6 项（2026-11-18 改）；摆在首屏只是让参数区更高。
 */
export const ADVANCED_GROUPS: readonly UiGroup[] = UI_GROUPS.filter((group) => group.advanced)

/** 按分组取一行。 */
export function uiGroup(group: GroupId): UiGroup | undefined {
  return UI_GROUPS.find((item) => item.group === group)
}

/**
 * 「高级」折叠行上的摘要（收起时也要让人知道里面是什么状态）。
 *
 * 不收起来就看不见参数，收起来又完全看不见——所以折叠行右侧始终显示一句现状：
 * `锁脸 强 · 锁 6 项`。用户不展开也能判断「默认没被动过」还是「我之前改过」。
 *
 * @param options - 当前勾选。
 * @returns 一行摘要（永不为空）。
 */
export function advancedSummary(options: ReverseOptions): string {
  const lockStrength = lockStrengthOf(options)
  const strengthLabel = optionsOf('lockStrength').find((option) => option.id === lockStrength)?.label ?? '中'
  const locks = options.locks ?? []
  const lockText = locks.length === 0 ? '不锁' : `锁 ${locks.length} 项（${locks.join('/')}）`
  return `锁脸 ${strengthLabel} · ${lockText}`
}

/** 某档位的按钮文字（找不到时退回 id，保证不会渲染成空按钮）。 */
export function labelOf(group: GroupId, id: string): string {
  return optionsOf(group).find((option) => option.id === id)?.label ?? id
}

/**
 * 「建议」行折叠时先露几张卡，其余走「＋N」展开。
 *
 * 2026-11-22 修：原先只渲染前 5 张，剩下 7 张只用一个 `<span>`「＋7」当提示 ——
 * 它没有 onClick，等于人像套 12 张里后 7 张在界面上永远选不到。
 */
export const CARD_PREVIEW = 5

/**
 * 「建议」行此刻该露出哪些卡。
 *
 * 折叠 = 前 {@link CARD_PREVIEW} 张 **加**已勾选的卡：勾了却看不见，用户既
 * 确认不了也取消不掉（他勾的卡可能正排在折叠区里）。
 *
 * 抽成纯函数是为了能离线断言（render-check），不必起浏览器点一遍。
 *
 * @param cards - 当前套组的全部卡片（顺序即界面顺序）。
 * @param selected - 已勾选的卡片（按 `name` 比对，跨套组共用同一条选中表）。
 * @param expanded - 是否已点开「＋N」。
 * @param preview - 折叠时先露几张，默认 {@link CARD_PREVIEW}。
 * @returns 按原顺序排好的可见卡片。
 */
export function visibleSuggestedCards<T extends { name: string }>(
  cards: readonly T[],
  selected: readonly { name: string }[],
  expanded: boolean,
  preview: number = CARD_PREVIEW,
): T[] {
  if (expanded) return [...cards]
  const picked = new Set(selected.map((item) => item.name))
  return cards.filter((card, index) => index < preview || picked.has(card.name))
}

/**
 * 两份反推参数是否等价（2026-12-01 P2-R4）。
 *
 * 界面上的参数带是「当前的」，而提示词正文是「上一次反推时用的」；用户改完参数不重跑，
 * 屏幕上就同时挂着两套口径，没有任何标记。旧实现连「方言」标签都按当前 options 渲染，
 * 于是会出现「上面写 Gemini 写法、正文其实是 GPT 生成的」。
 *
 * 只比会进提示词的字段；`locks` 与 `cards` 先排序再比（勾选顺序不该算差异）。
 * @param used - 结果里存的参数快照（旧存档为 undefined = 无法判定，按等价处理）。
 * @param current - 当前面板参数。
 * @returns 是否等价。
 */
export function optionsEquivalent(used: ReverseOptions | undefined, current: ReverseOptions): boolean {
  if (used === undefined) return true
  const norm = (options: ReverseOptions): string => JSON.stringify({
    person: options.person ?? '',
    clothing: options.clothing ?? '',
    pose: options.pose ?? '',
    redraw: options.redraw ?? '',
    lockStrength: options.lockStrength ?? '',
    nsfw: options.nsfw ?? '',
    dialect: options.dialect ?? '',
    clothingText: (options.clothingText ?? '').trim(),
    poseText: (options.poseText ?? '').trim(),
    locks: [...(options.locks ?? [])].sort(),
    cards: (options.cards ?? []).map((card) => card.name).sort(),
  })
  return norm(used) === norm(current)
}
