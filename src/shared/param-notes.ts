/**
 * 反推参数说明：界面「参数影响」常驻条与「全部档位说明」弹层共用的一份文案。
 *
 * ## 2026-11-16 重构：从「手抄一份」改成「从 spec 派生」
 *
 * 这个文件以前是「七处同源」里的一处：每个档位的说明（改哪段 / 怎么变 / 什么效果）
 * 手抄一遍 `rules.ts` 的语义，靠人肉对齐。现在它不写任何档位 —— 只做三件界面上的事：
 *
 * 1. **换名字**：spec 里的分组叫 `lockStrength` / `text`，界面上的分组叫「锁脸」/「追加要求」；
 * 2. **拆结构**：把 `SpecOption.note` 摊成弹层要的 `{where, change, effect}`；
 * 3. **判现状**：`activeNotes()` 决定「当前偏离默认的那几项」该显示哪几条。
 *
 * 语义只要改 `src/reverse/spec.ts`，说明自动跟着变；`rules-check` 断言「每个界面档位
 * 都有说明、说明里的段号落在 0–6、change/effect 不超过 40 字」。
 *
 * 文案口径（老板 2026-11-16 截图 ②）：每条回答三件事 ——
 * **改哪段 → 提示词怎么变 → 看到什么效果**，一行能读完。
 * 句子里的「第 N 段」对应输出协议里的 `# N`。
 */
import {
  SPEC_GROUPS,
  optionsOf,
  defaultOf,
  dialectOf,
  lockStrengthOf,
  nsfwOf,
  personOf,
  clothingOf,
  poseOf,
  redrawOf,
  specOption,
  type GroupId,
  type ReverseOptions,
} from '../reverse/spec.ts'

/** 参数分组（与参数带的行 + 建议/追加对应；`lock` 是界面叫法，spec 里叫 `lockStrength`）。 */
export type ParamNoteGroupId =
  | 'person'
  | 'lock'
  | 'clothing'
  | 'pose'
  | 'redraw'
  | 'locks'
  | 'nsfw'
  | 'dialect'
  | 'cards'
  | 'extra'

/** 一条档位说明。 */
export interface ParamNoteEntry {
  group: ParamNoteGroupId
  /** 档位 id：A2 / B1 / C3 / D2 / short / L1 / gpt / 锁定维度名 …。 */
  id: string
  /** 界面上这个档位叫什么。 */
  label: string
  /** 改提示词哪一段。 */
  where: string
  /** 提示词里怎么变（人话）。 */
  change: string
  /** 生成结果上看到什么效果。 */
  effect: string
}

/** 一组档位。 */
export interface ParamNoteGroup {
  group: ParamNoteGroupId
  title: string
  /** 这组参数在干嘛，一句话。 */
  summary: string
  entries: readonly ParamNoteEntry[]
}

/** spec 分组 → 界面分组（只有这两处名字不同）；锁定 / 自填两组的 id 也要转一下。 */
const GROUP_ALIAS: Record<GroupId, ParamNoteGroupId> = {
  person: 'person',
  clothing: 'clothing',
  pose: 'pose',
  redraw: 'redraw',
  lockStrength: 'lock',
  locks: 'locks',
  nsfw: 'nsfw',
  dialect: 'dialect',
  cards: 'cards',
  text: 'extra',
}

/** 界面上的分组标题（比 spec 的短标题多一点上下文）。 */
const GROUP_TITLE: Record<ParamNoteGroupId, string> = {
  person: '换人（A 组）',
  lock: '锁脸强度',
  clothing: '服装（B 组）',
  pose: '姿态（C 组）',
  redraw: '重绘强度（D 组）',
  locks: '锁定维度',
  nsfw: 'NSFW 分档',
  dialect: '方言',
  cards: '建议卡',
  extra: '追加要求',
}

/** 自填组在界面上只有一个「追加要求」格子，所以 id 统一成 `*`。 */
function paramIdOf(group: GroupId, id: string): string {
  return group === 'text' ? '*' : id
}

/** 全部档位说明（弹层按这个顺序渲染；顺序即 spec 的分组顺序）。 */
export const PARAM_NOTE_GROUPS: readonly ParamNoteGroup[] = SPEC_GROUPS.map((specGroup) => {
  const group = GROUP_ALIAS[specGroup.group]
  return {
    group,
    title: GROUP_TITLE[group],
    summary: specGroup.summary,
    entries: optionsOf(specGroup.group).map((option) => ({
      group,
      id: paramIdOf(specGroup.group, option.id),
      label: option.label,
      where: option.note.where,
      change: option.note.change,
      effect: option.note.effect,
    })),
  }
})

/** 全部条目拍平（自检用）。 */
export const ALL_PARAM_NOTES: readonly ParamNoteEntry[] = PARAM_NOTE_GROUPS.flatMap((group) => group.entries)

const ENTRY_INDEX = new Map<string, ParamNoteEntry>(
  ALL_PARAM_NOTES.map((entry) => [`${entry.group}:${entry.id}`, entry]),
)

/** 按分组 + id 取一条说明；没有就返回 undefined（界面不该有此情况，自检会拦）。 */
export function noteEntry(group: ParamNoteGroupId, id: string): ParamNoteEntry | undefined {
  return ENTRY_INDEX.get(`${group}:${id}`)
}

/** 常驻条展示用的一行。 */
export interface ActiveNote {
  /** 稳定 key（React 列表 / 自检都靠它）。 */
  key: string
  label: string
  where: string
  change: string
  effect: string
}

/** 当前选择（与 `ReverseOptions` 结构兼容，但不 import 服务端模块）。 */
export interface NoteSelection {
  person?: ReverseOptions['person']
  lockStrength?: ReverseOptions['lockStrength']
  clothing?: ReverseOptions['clothing']
  pose?: ReverseOptions['pose']
  redraw?: ReverseOptions['redraw']
  nsfw?: ReverseOptions['nsfw']
  dialect?: ReverseOptions['dialect']
  /** 已勾选的锁定维度。 */
  locks?: readonly string[]
  /** 已勾选的建议卡名字。 */
  cardNames?: readonly string[]
  extra?: string
}

/** 全默认时的合成说明：常驻条不能空着，否则「参数影响」栏会像没做。 */
const DEFAULT_NOTE: ActiveNote = {
  key: 'default',
  label: '全默认',
  where: '全部段',
  change: '只换脸（A1）、服装按原图、重绘保守、六项全锁',
  effect: '提示词基本照原图描述，只把脸归给参考图',
}

/**
 * 把当前选择翻成常驻条要显示的几条说明。
 *
 * 只讲「偏离默认的那几项」——默认值不占行，这样大多数时候 1–3 行，界面不会被撑开。
 * 全默认时给一条合成说明，保证这一栏永远有内容。
 *
 * @param selection - 当前勾选。
 * @param lockDimensions - 六个锁定维度（顺序即界面顺序）。
 * @param defaultLocks - 默认勾选的维度。
 * @param extraNotes - 额外插在最前面的条目（如「生图要贴几张参考图」，见需求 FR-12.2）。
 */
export function activeNotes(
  selection: NoteSelection,
  lockDimensions: readonly string[],
  defaultLocks: readonly string[],
  extraNotes: readonly ActiveNote[] = [],
): ActiveNote[] {
  const notes: ActiveNote[] = []
  const push = (group: ParamNoteGroupId, id: string, label?: string): void => {
    const entry = noteEntry(group, id)
    if (entry === undefined) return
    notes.push({
      key: `${group}:${id}`,
      label: label ?? entry.label,
      where: entry.where,
      change: entry.change,
      effect: entry.effect,
    })
  }

  /**
   * 常驻条判据统一成「偏离默认才占一行」。
   *
   * 2026-11-18 改默认（只换脸 / 锁脸强 / 锁 6 项 / 重绘保守）之后，这里必须跟着
   * 和 `spec.ts` 的 `defaultOf()` 比 —— 以前比的是写死的 'none' / 'B1' / 'D2' / 'medium'，
   * 默认值一改，首屏就会把「默认档」误报成「用户改过」，或者反过来把改动藏起来。
   */
  const person = personOf(selection)
  if (person !== defaultOf('person')) push('person', person)

  if (person !== 'none') {
    // 锁脸强度是换人的附属信息，默认档不单占一行（弹层里仍可查）；
    // 只有改成非默认的强度才单独提醒。
    const strength = lockStrengthOf(selection)
    if (strength !== defaultOf('lockStrength')) {
      const label = specOption('lockStrength', strength)?.label ?? strength
      push('lock', strength, `锁脸 ${label}`)
    }
  }

  const clothing = clothingOf(selection)
  if (clothing !== defaultOf('clothing')) push('clothing', clothing)

  /**
   * 姿态只有「A2 生效」这一种情况需要提示：A3 的姿态由档位自带（`A3` 那条说明已含），
   * C2 在 A3 下不显示（需求 FR-2.2）。旧实现还分「给没给姿态图」两态，已随附加图删除。
   */
  const pose = poseOf(selection)
  if (person === 'A2' && pose !== defaultOf('pose')) push('pose', pose)

  const redraw = redrawOf(selection)
  if (redraw !== defaultOf('redraw')) push('redraw', redraw)

  // 锁定：只提示「相对默认的变化」——默认就没锁的维度不算「被放开」，
  // 否则首屏会永远多出一条「未锁」，看着像漏配。
  const locks = selection.locks ?? [...defaultLocks]
  const missing = defaultLocks.filter((dimension) => !locks.includes(dimension))
  const added = locks.filter((dimension) => !defaultLocks.includes(dimension) && lockDimensions.includes(dimension))
  if (missing.length > 0 || added.length > 0) {
    const parts: string[] = []
    if (missing.length > 0) parts.push(`未锁 ${missing.join('/')}`)
    if (added.length > 0) parts.push(`加锁 ${added.join('/')}`)
    notes.push({
      key: 'locks:diff',
      label: parts.join(' · '),
      where: '第 6 段',
      change: missing.length > 0 ? '不再要求这几项原样保留' : '追加要求这几项原样保留',
      effect: missing.length > 0 ? '允许它们偏离原图' : '这几项不许改',
    })
  }

  const nsfw = nsfwOf(selection)
  if (nsfw !== defaultOf('nsfw')) push('nsfw', nsfw)

  const dialect = dialectOf(selection)
  if (dialect !== defaultOf('dialect')) push('dialect', dialect)

  const cards = selection.cardNames ?? []
  if (cards.length > 0) push('cards', '*', `建议卡 ${cards.length} 张`)

  if (typeof selection.extra === 'string' && selection.extra.trim() !== '') push('extra', '*')

  const all = [...extraNotes, ...notes]
  return all.length === 0 ? [...extraNotes, DEFAULT_NOTE] : all
}
