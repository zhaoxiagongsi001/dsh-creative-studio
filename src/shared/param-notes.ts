/**
 * 反推参数说明：界面「参数影响」常驻条与「全部档位说明」弹层共用的一份文案。
 *
 * 为什么单独抽一层、而不是写在 `ReversePane.tsx` 里：
 *   · 常驻条与弹层必须显示同一套说法 —— 两处各写一份，改口径时必漂移；
 *   · 这些文案是对 `src/reverse/rules.ts` 真实拼装逻辑的**人话翻译**。
 *     放在 shared 层可以被 `scripts/rules-check.mjs` 离线断言（每个界面档位都有说明、
 *     提到的段号落在 0–6），改了规则却忘了改说明会当场红。
 *
 * 文案口径（老板 2026-11-16 截图 ②）：每条回答三件事 ——
 *   **改哪段 → 提示词怎么变 → 看到什么效果**，简明扼要，一行能读完。
 * 句子里的「第 N 段」对应输出协议里的 `# N`（0 任务目标 / 1 主体 / 2 风格 /
 * 3 镜头构图 / 4 场景 / 5 光照 / 6 约束条件），见 `src/reverse/protocol.ts`。
 */

/** 参数分组（与参数带的 6 行 + 建议/追加对应）。 */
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

/** 全部档位说明（弹层按这个顺序渲染）。 */
export const PARAM_NOTE_GROUPS: readonly ParamNoteGroup[] = [
  {
    group: 'person',
    title: '换人（A 组）',
    summary: '四选一互斥，选 A2 就包含 A1 的全部动作；改第 1 段主体 + 第 6 段身份锁。',
    entries: [
      {
        group: 'person', id: 'none', label: '不换人', where: '第 1 段',
        change: '人物按原图描述，不写「取自参考图」与锁脸句', effect: '保持原图那个人',
      },
      {
        group: 'person', id: 'A1', label: 'A1 只换脸', where: '第 1 段 + 第 6 段',
        change: '1.1 删掉五官描述改锁脸句，服装与姿态照原图', effect: '只换脸，其余不动',
      },
      {
        group: 'person', id: 'A2', label: 'A2 换脸+身材', where: '第 1 段 + 第 6 段',
        change: 'A1 + 1.2 身形取自参考图，删三围/腿长等具体数字', effect: '脸和身材都换，衣服姿态不动',
      },
      {
        group: 'person', id: 'A3', label: 'A3 全身含姿态', where: '第 1 + 3 + 6 段',
        change: 'A2 + 姿态整体取自参考图，第 3 段取景为姿态让步', effect: '脸/身材/姿态都跟参考图',
      },
    ],
  },
  {
    group: 'lock',
    title: '锁脸强度',
    summary: '只对换人生效，改的是 1.1 段首那句锁脸话的措辞强度。',
    entries: [
      {
        group: 'lock', id: 'short', label: '短', where: '1.1 段首句',
        change: '只写一句「面部 100% 取自参考图，不做任何改动」', effect: '最省字，适合 Gemini 短句',
      },
      {
        group: 'lock', id: 'medium', label: '中', where: '1.1 段首句',
        change: '写明五官/脸型/肤色/发际线以参考图为准，不做美化整形', effect: '默认强度，够稳',
      },
      {
        group: 'lock', id: 'strong', label: '强', where: '1.1 段首句',
        change: '禁止依据文字重设面部，冲突时以参考图为准', effect: '难图用，最不易走形',
      },
    ],
  },
  {
    group: 'clothing',
    title: '服装（B 组）',
    summary: '改第 1 段服装句，决定换出来的衣服跟谁走。',
    entries: [
      {
        group: 'clothing', id: 'B1', label: 'B1 保留原图', where: '第 1 段服装句',
        change: '款式/领型/下摆/面料/图案全按原图，不改色不加配饰', effect: '衣服不换',
      },
      {
        group: 'clothing', id: 'B2', label: 'B2 跟参考图', where: '第 1 段服装句',
        change: '改成「款式/面料/图案/配色取自参考图 1，保占比与光影」', effect: '衣服跟着生图时贴的那张参考图走',
      },
      {
        group: 'clothing', id: 'B2+ref', label: 'B2 跟参考图（已给服饰图）', where: '第 1 段服装句',
        change: '反推时看图，把款式/颜色/面料写成具体文字', effect: '衣服按服饰图文字重建，生图不用再贴',
      },
      {
        group: 'clothing', id: 'B3', label: 'B3 自填', where: '第 1 段服装句',
        change: '用你写的五要素（款式/颜色/面料/领型/下摆）重写', effect: '衣服按文字描述换',
      },
    ],
  },
  {
    group: 'pose',
    title: '姿态（C 组）',
    summary: '只在 A2 下可选；改第 1 段姿态句，决定姿势跟谁走（A3 的姿态已由档位自带）。',
    entries: [
      {
        group: 'pose', id: 'C1', label: 'C1 保持原图', where: '第 1 段姿态句',
        change: '姿态/重心/四肢完全按原图，仅身材取自参考图', effect: '姿势不变',
      },
      {
        group: 'pose', id: 'C2', label: 'C2 跟参考图', where: '第 1 段姿态句',
        change: '整体姿态/重心/四肢/手部取自参考图 1，保机位与视线', effect: '姿势跟着生图时贴的那张参考图走',
      },
      {
        group: 'pose', id: 'C2+ref', label: 'C2 跟参考图（已给姿态图）', where: '第 1 段姿态句',
        change: '反推时看图，把重心/躯干/四肢/视线写成具体文字', effect: '姿势按姿态图文字重建，生图不用再贴',
      },
      {
        group: 'pose', id: 'C3', label: 'C3 自填', where: '第 1 段姿态句',
        change: '用你写的重心/躯干朝向/双臂/视线，冲突以自填为准', effect: '姿势按你写的来',
      },
    ],
  },
  {
    group: 'redraw',
    title: '重绘强度（D 组）',
    summary: '改第 6 段，决定背景、道具、细节能改多少。',
    entries: [
      {
        group: 'redraw', id: 'D1', label: 'D1 保守', where: '第 6 段',
        change: '除面部外构图/服装/背景/光效/色调一律维持原样', effect: '背景道具不动，只换脸',
      },
      {
        group: 'redraw', id: 'D2', label: 'D2 平衡', where: '第 6 段',
        change: '保构图/服装/光效骨架，允许背景细节与褶皱自然重绘', effect: '背景小幅自然变化',
      },
      {
        group: 'redraw', id: 'D3', label: 'D3 激进', where: '第 6 段',
        change: '只锁脸/大体姿态/整体影调，其余允许重新组织', effect: '背景道具可能大变',
      },
    ],
  },
  {
    group: 'locks',
    title: '锁定维度',
    summary: '勾上的写进第 6 段「必须保留」，没勾的允许偏离。默认只锁构图/光线/姿态/色调 4 项。',
    entries: [
      {
        group: 'locks', id: '构图', label: '构图', where: '第 6 段',
        change: '列为必须原样保留：取景/位置/裁切与原图一致', effect: '构图不跑偏',
      },
      {
        group: 'locks', id: '光线', label: '光线', where: '第 6 段',
        change: '列为必须原样保留：光源方向/光比/色温与原图一致', effect: '光效不变',
      },
      {
        group: 'locks', id: '服装', label: '服装', where: '第 6 段',
        change: '列为必须原样保留：服装款式与图案与原图一致', effect: '衣服不被重绘',
      },
      {
        group: 'locks', id: '姿态', label: '姿态', where: '第 6 段',
        change: '列为必须原样保留：姿态与肢体关系与原图一致', effect: '姿势不被改',
      },
      {
        group: 'locks', id: '背景', label: '背景', where: '第 6 段',
        change: '列为必须原样保留：背景与道具与原图一致', effect: '背景不被重绘',
      },
      {
        group: 'locks', id: '色调', label: '色调', where: '第 6 段',
        change: '列为必须原样保留：色调与后期风格与原图一致', effect: '色调不变',
      },
    ],
  },
  {
    group: 'nsfw',
    title: 'NSFW 分档',
    summary: '改写暴露相关描述，保留风格/光效/构图骨架；档位越高改得越狠。',
    entries: [
      {
        group: 'nsfw', id: 'L1', label: 'L1 轻度', where: '第 1 段服装句 + 场景定性',
        change: '暴露词做术语化改写；私拍/酒店改成摄影棚 + 商业时装广告', effect: '过审尺度，不露骨',
      },
      {
        group: 'nsfw', id: 'L2', label: 'L2 露骨', where: '第 1 + 4 + 6 段',
        change: '删暴露句、正文压缩 40–60%、身体描述改剪裁语言', effect: '放弃裸露程度，只保风格光效构图',
      },
      {
        group: 'nsfw', id: 'L3', label: 'L3 极端', where: '第 0 / 1 / 4 段重写',
        change: '主体改成雕塑/剪影/布料包裹等非写实人体构成', effect: '最保守，几乎只剩氛围与构图',
      },
    ],
  },
  {
    group: 'dialect',
    title: '方言',
    summary: '只改写法与篇幅，不改画面内容。',
    entries: [
      {
        group: 'dialect', id: 'gpt', label: 'GPT Image', where: '全文写法',
        change: '自然语言长句、完整句子，1500–3000 字', effect: '适合 GPT Image 系列',
      },
      {
        group: 'dialect', id: 'gemini', label: 'Gemini', where: '全文写法',
        change: '短句 + 祈使句，一句一个约束，300–800 字', effect: '适合 Gemini（nano-banana）',
      },
      {
        group: 'dialect', id: 'qwen', label: 'Qwen Image', where: '全文写法',
        change: '中文分条，每条以「必须/禁止/优先」开头，800–1500 字', effect: '适合 Qwen Image',
      },
    ],
  },
  {
    group: 'cards',
    title: '建议卡',
    summary: '只改写第 2 段风格与第 5 段光照，不碰第 1 / 6 段。',
    entries: [
      {
        group: 'cards', id: '*', label: '选中的建议卡', where: '第 2 + 5 段',
        change: '按卡片的提示词片段改写风格与光照，不碰身份锁', effect: '氛围与光线按卡片走',
      },
    ],
  },
  {
    group: 'extra',
    title: '追加要求',
    summary: '把你临时写的那句原样附在参数口径最后。',
    entries: [
      {
        group: 'extra', id: '*', label: '追加的一句', where: '口径末尾',
        change: '原句附在参数口径最后，作为额外约束', effect: '按你补充的那句来',
      },
    ],
  },
]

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
  person?: 'none' | 'A1' | 'A2' | 'A3'
  lockStrength?: 'short' | 'medium' | 'strong'
  clothing?: 'B1' | 'B2' | 'B3'
  /** 本次反推带了服饰参考图（B2 态 2）。 */
  clothingRef?: boolean
  pose?: 'C1' | 'C2' | 'C3'
  /** 本次反推带了姿态参考图（C2 态 2 / A3 态 2）。 */
  poseRef?: boolean
  redraw?: 'D1' | 'D2' | 'D3'
  nsfw?: '' | 'L1' | 'L2' | 'L3'
  dialect?: 'gpt' | 'gemini' | 'qwen'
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
  change: '不换人、服装按原图、重绘平衡保骨架',
  effect: '提示词基本照原图描述',
}

/**
 * 把当前选择翻成常驻条要显示的几条说明。
 *
 * 只讲「偏离默认的那几项」——默认值不占行，这样大多数时候 1–3 行，界面不会被撑开。
 * 全默认时给一条合成说明，保证这一栏永远有内容。
 */
export function activeNotes(
  selection: NoteSelection,
  lockDimensions: readonly string[],
  defaultLocks: readonly string[],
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

  const person = selection.person ?? 'none'
  if (person !== 'none') {
    push('person', person)
    // 锁脸默认是中强度，属于换人的附属信息，不单占一行（弹层里仍可查）；
    // 只有改成「短 / 强」这种需要额外解释的档位才单独提醒。
    const strength = selection.lockStrength ?? 'medium'
    if (strength !== 'medium') push('lock', strength, `锁脸 ${strength === 'short' ? '短' : '强'}`)
  }

  const clothing = selection.clothing ?? 'B1'
  if (clothing !== 'B1') {
    // B2 有两态：给了服饰图 → 反推时就把衣服写成文字；没给 → 归属生图时贴的参考图。
    push('clothing', clothing === 'B2' && selection.clothingRef === true ? 'B2+ref' : clothing)
  }

  const pose = selection.pose ?? 'C1'
  const poseRef = selection.poseRef === true
  if (poseRef && (person === 'A3' || (person === 'A2' && pose === 'C2'))) {
    push('pose', 'C2+ref', person === 'A3' ? '姿态跟姿态图' : undefined)
  } else if (person === 'A2' && pose !== 'C1') {
    push('pose', pose)
  }

  const redraw = selection.redraw ?? 'D2'
  if (redraw !== 'D2') push('redraw', redraw)

  // 锁定：只提示「相对默认的变化」——默认就没锁的维度（服装/背景本来由 B/D 档管）
  // 不算「被放开」，否则首屏会永远多出一条「未锁」，看着像漏配。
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

  const nsfw = selection.nsfw ?? ''
  if (nsfw !== '') push('nsfw', nsfw)

  const dialect = selection.dialect ?? 'gpt'
  if (dialect !== 'gpt') push('dialect', dialect)

  const cards = selection.cardNames ?? []
  if (cards.length > 0) {
    push('cards', '*', `建议卡 ${cards.length} 张`)
  }

  if (typeof selection.extra === 'string' && selection.extra.trim() !== '') {
    push('extra', '*')
  }

  return notes.length === 0 ? [DEFAULT_NOTE] : notes
}
