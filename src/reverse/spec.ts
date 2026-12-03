/**
 * 反推档位表：**唯一事实源**。
 *
 * ## 为什么要有这个文件
 *
 * 重构前同一句档位语义要在 7 处手抄：`rules.ts`（提示词正文）、`param-notes.ts`
 * （界面说明）、`ReversePane.tsx`（常量与 hint）、`persist.ts`（枚举白名单）、
 * `rules-check.mjs`（断言字面）、`docs/person-replace-spec.md`（规范）、外部技能。
 * 2026-11-16 一天之内 B2/C2 的语义改了三版，每次都漏掉一处 —— 因为没有任何一处是
 * 「真的那一处」。
 *
 * 现在：**档位的一切都在这里**（id / 分组 / 按钮文字 / 悬停说明 / 影响段 /
 * 维度标记 / 依赖与互斥 / 口径句 / 参数影响说明）。界面、提示词、断言、快照全部派生。
 * 判据（G1）：改一个档位语义，`git diff` 只应该出现本文件 + golden 快照。
 *
 * ## 三条约定
 *
 * 1. **纯数据**：本文件不许 import node 内置模块。客户端与宿主都要读它，
 *    一旦引入 `node:fs` 这类，客户端打包就废了。
 * 2. **单态**：B2/C2 只有一种写法（归属生图参考图）。「态 1 / 态 2」与
 *    「反推时看附加图写文字」已于 2026-11-16 删除（老板拍板：反推只吃一张图）。
 * 3. **编号派生**：参考图编号不写死在文案里，由 `delta.ts` 的 `referencePlan`
 *    按「面部 → 服装 → 姿态」顺序动态分配；本文件只声明「谁需要哪张图」。
 *
 * 规范出处：`docs/person-replace-spec.md`（换人 A/B/C/D）、`docs/model-dialects.md`
 * （方言三档）、`docs/nsfw-tiers.md`（NSFW 分档）。
 */

/* ============================================================ 契约类型 */

/** 参数分组（顺序即界面行序，见需求 §6.1）。 */
export type GroupId =
  | 'person'
  | 'clothing'
  | 'pose'
  | 'redraw'
  | 'lockStrength'
  | 'locks'
  | 'nsfw'
  | 'dialect'
  | 'cards'
  | 'text'

/**
 * 维度标记（需求 §5.2）。
 *
 * - `KEEP`：不变，由技能按原图描述；
 * - `REPLACE`：改为从生图参考图取，正文只写归属句；
 * - `FREE`：由用户文字决定；
 * - `MIXED`：档位内部按小节再分（换人档位就是典型：脸 REPLACE、身形另算）。
 */
export type Mark = 'KEEP' | 'REPLACE' | 'FREE' | 'MIXED'

/** 变更来源（需求 §5.2）。 */
export type Source = 'original' | 'ref-face' | 'ref-clothing' | 'ref-pose' | 'user-text'

/**
 * 任务模式（由参数自动推导，用户不用选，需求 §4.2）。
 *
 * - `copy` 复刻：不换人 + 服装原图 + 姿态原图 → 技能全量生效，描述型文体；
 * - `replace` 替换：任一替换维度启用 → 技能只对 KEEP 维度生效，指令型文体；
 * - `create` 创作：无图（本期不做）。
 */
export type TaskMode = 'copy' | 'replace' | 'create'

/** 维度 id。 */
export type DimensionId =
  | 'face'
  | 'body'
  | 'pose'
  | 'clothing'
  | 'composition'
  | 'lighting'
  | 'scene'
  | 'color'
  | 'props'

/** 一条参数的「人话说明」：改哪段 → 提示词怎么变 → 看到什么效果。 */
export interface SpecNote {
  /** 改哪一段（如「第 1 段 + 第 6 段」）。 */
  where: string
  /** 提示词里怎么变。 */
  change: string
  /** 生成结果上看到什么。 */
  effect: string
}

/**
 * 一个档位。
 *
 * `fragment` 是**这个档位独占的那句口径正文**。有级联关系的句子（取/不取清单、
 * 身份锁、姿态句）不塞在这里 —— 它们由维度标记渲染，见 `rules.ts` 的 L2 渲染器。
 * 这样同一条语义只有一个归属，而级联句随标记自动变形，不会出现「B2 了但身份锁
 * 还写着服装按原图」这种自相矛盾。
 */
export interface SpecOption {
  /** 档位 id：`A1` / `B2` / `C2` / `D2` / `short` / `L1` / `gpt`（锁定维度用维度名）。 */
  id: string
  group: GroupId
  /** 界面按钮文字。 */
  label: string
  /** 悬停说明（≤ 60 字，写「选它会怎样」，不是写规范条文）。 */
  hint: string
  /** 影响段号 0–6。 */
  segment: number[]
  /** 该档位对维度的标记。`MIXED` = 档位内部按小节分。 */
  mark: Mark
  /**
   * 该档位声称的维度标记（用于断言与 Δ 交叉校验）。
   *
   * 只写**这个档位单独决定**的维度：A3 的 pose 依赖 C 组是否可选，所以不在这里写，
   * 由 `delta.ts` 按组合推导后与这里做一致性断言。
   */
  dims?: Partial<Record<DimensionId, { mark: Mark; source: Source }>>
  /** 依赖：这些档位必须成立（`person=A2` 这种写法）。 */
  requires?: string[]
  /** 互斥：这些档位不能同时成立。 */
  conflicts?: string[]
  /** 拼进 L2 的口径句（独占那句）。 */
  fragment: string
  /** 参数影响条文案。 */
  note: SpecNote
}

/** 一组参数（界面一行 + 参数说明弹层一节）。 */
export interface SpecGroup {
  group: GroupId
  /** 界面行标签（如「换人」「服装」）。 */
  title: string
  /** 弹层里的一句话总结。 */
  summary: string
  /** 默认档位 id（不选任何东西时按它算）。 */
  defaultId: string
  /** 是否收进「高级」（老板 2026-11-16 拍板：锁脸强度 + 锁定维度收进去）。 */
  advanced: boolean
}

/* ============================================================ 反推选项（请求契约）

   这个类型同时是宿主 `handleReverse` 与客户端 `ReverseOptions` 的**唯一**定义。
   客户端的 `types.ts` 直接 re-export 它，不再各写一份。 */

/** 换人档位：不换 / A1 只换脸 / A2 换脸+身材 / A3 全身含姿态。 */
export type PersonMode = 'none' | 'A1' | 'A2' | 'A3'
/** 服装档位：B1 保留原图 / B2 跟参考图 / B3 自填。 */
export type ClothingMode = 'B1' | 'B2' | 'B3'
/** 姿态档位：C1 保持原图 / C2 跟参考图 / C3 自填。 */
export type PoseMode = 'C1' | 'C2' | 'C3'
/** 重绘强度：D1 保守 / D2 平衡 / D3 激进。 */
export type RedrawMode = 'D1' | 'D2' | 'D3'
/** 锁脸强度：短 / 中 / 强。 */
export type LockStrength = 'short' | 'medium' | 'strong'
/** NSFW 档位：不处理 / L1 / L2 / L3。 */
export type NsfwTier = '' | 'L1' | 'L2' | 'L3'
/** 目标方言。 */
export type Dialect = 'gpt' | 'gemini' | 'qwen'

/** 反推选项（浏览器下发，宿主消费）。 */
export interface ReverseOptions {
  /** 换人档位（四选一，互斥）。 */
  person?: PersonMode
  /** 服装档位。 */
  clothing?: ClothingMode
  /** B3 自填描述（需含款式/颜色/面料/领型/下摆）。 */
  clothingText?: string
  /** 姿态档位（仅 A2 可选；A3 自带「姿态取自人物图」）。 */
  pose?: PoseMode
  /** C3 自填姿态。 */
  poseText?: string
  /** 重绘强度。 */
  redraw?: RedrawMode
  /** 锁脸强度。 */
  lockStrength?: LockStrength
  /** 年龄定调（默认「成年」）。 */
  ageText?: string
  /** 锁定的维度名字数组，例如 `['构图','光线']`。 */
  locks?: string[]
  /** 勾选的建议卡片。 */
  cards?: Array<{ name: string; why: string; fragment?: string }>
  /** 自由建议的补充说明。 */
  extra?: string
  /** NSFW 档位；空表示为不处理。 */
  nsfw?: NsfwTier
  /** 目标方言。 */
  dialect?: Dialect
}

/* ============================================================ 分组表 */

/** 参数分组（顺序即界面行序；`advanced` 的两组收进「高级」折叠行）。 */
export const SPEC_GROUPS: readonly SpecGroup[] = [
  {
    group: 'person',
    title: '换人',
    summary: '四选一互斥，选 A2 就包含 A1 的全部动作；改第 1 段主体 + 第 6 段身份锁。',
    // 老板 2026-11-18 拍板：默认档「只换脸」——打开面板就是「贴一张人物图、只换脸、其余照原图」。
    defaultId: 'A1',
    advanced: false,
  },
  {
    group: 'clothing',
    title: '服装',
    summary: '改第 1 段服装句，决定换出来的衣服跟谁走（原图 / 生图参考图 / 自填）。',
    defaultId: 'B1',
    advanced: false,
  },
  {
    group: 'pose',
    title: '姿态',
    summary: '只在 A2 下可选；决定姿势跟谁走（A3 的姿态已由档位自带，不显示 C 组）。',
    defaultId: 'C1',
    advanced: false,
  },
  {
    group: 'redraw',
    title: '重绘',
    summary: '改第 6 段，决定背景、道具、细节能改多少。',
    // 老板 2026-11-18 拍板：默认「保守」——换脸场景下背景/道具不该被顺手重画。
    defaultId: 'D1',
    advanced: false,
  },
  {
    group: 'lockStrength',
    title: '锁脸',
    summary: '只对换人生效，改的是 1.1 段首那句锁脸话的措辞强度。',
    // 老板 2026-11-18 拍板：默认「强」——只换脸时脸是最怕跑形的一项，默认就往死里锁。
    defaultId: 'strong',
    advanced: true,
  },
  {
    group: 'locks',
    title: '锁定',
    summary: '勾上的写进第 6 段「必须保留」，没勾的允许偏离。默认锁全部 6 项（只换脸时其余一律照原图）。',
    defaultId: '',
    advanced: true,
  },
  {
    group: 'nsfw',
    title: 'NSFW',
    summary: '改写暴露相关描述，保留风格/光效/构图骨架；档位越高改得越狠。',
    defaultId: '',
    advanced: false,
  },
  {
    group: 'dialect',
    title: '方言',
    summary: '只改写法与篇幅，不改画面内容。',
    defaultId: 'gpt',
    advanced: false,
  },
  {
    group: 'cards',
    title: '建议',
    summary: '只改写第 2 段风格与第 5 段光照，不碰第 1 / 6 段。',
    defaultId: '',
    advanced: false,
  },
  {
    group: 'text',
    title: '自填',
    summary: '你写的文字（B3 服装 / C3 姿态 / 追加要求）原样进口径。',
    defaultId: '',
    advanced: false,
  },
]

/* ============================================================ 档位表 */

/** 换人四档。文案与档位来自 `person-replace-spec.md` §2 与 §9 的拼装顺序。 */
const PERSON_OPTIONS: readonly SpecOption[] = [
  {
    id: 'none',
    group: 'person',
    label: '不换人',
    hint: '不做身份替换，人物按原图描述',
    segment: [0, 1, 6],
    mark: 'MIXED',
    dims: {
      face: { mark: 'KEEP', source: 'original' },
      body: { mark: 'KEEP', source: 'original' },
    },
    fragment:
      '【本次不换人】不做身份替换：人物按原图描述，不写「取自参考图」这类归属句，也不要写锁脸句。',
    note: {
      where: '第 1 段',
      change: '人物按原图描述，不写「取自参考图」与锁脸句',
      effect: '保持原图那个人',
    },
  },
  {
    id: 'A1',
    group: 'person',
    label: 'A1 只换脸',
    hint: '面部取自参考图 1，发型服装姿态照原图（推荐默认）',
    segment: [0, 1, 6],
    mark: 'MIXED',
    dims: {
      face: { mark: 'REPLACE', source: 'ref-face' },
      body: { mark: 'KEEP', source: 'original' },
    },
    fragment:
      '【换人档位 · A1】按下面口径重写 0–6 六段，其余段落保持原图内容。\n'
      + '1 段重排为：1.1 身份 / 1.2 身形 / 1.3 站位与视线 / 1.4 服装 / 1.5 神情与道具；删掉 1.1 里全部五官描述，换成锁脸句。',
    note: {
      where: '第 1 段 + 第 6 段',
      change: '1.1 删掉五官描述改锁脸句，服装与姿态照原图',
      effect: '只换脸，其余不动',
    },
  },
  {
    id: 'A2',
    group: 'person',
    label: 'A2 换脸+身材',
    hint: 'A1 + 身形比例取自参考图 1，删掉三围等具体数字',
    segment: [0, 1, 6],
    mark: 'MIXED',
    dims: {
      face: { mark: 'REPLACE', source: 'ref-face' },
      body: { mark: 'REPLACE', source: 'ref-face' },
    },
    fragment:
      '【换人档位 · A2】按下面口径重写 0–6 六段，其余段落保持原图内容。\n'
      + '1 段重排为：1.1 身份 / 1.2 身形 / 1.3 站位与视线 / 1.4 服装 / 1.5 神情与道具；1.1 删五官改锁脸句，1.2 身形改为取自参考图 1，**删掉三围/罩杯/腿长比例等具体数字**。',
    note: {
      where: '第 1 段 + 第 6 段',
      change: 'A1 + 1.2 身形取自参考图，删三围/腿长等具体数字',
      effect: '脸和身材都换，衣服姿态不动',
    },
  },
  {
    id: 'A3',
    group: 'person',
    label: 'A3 全身含姿态',
    hint: 'A2 + 整体姿态与肢体关系取自参考图 1，构图可让步',
    segment: [0, 1, 3, 6],
    mark: 'MIXED',
    dims: {
      face: { mark: 'REPLACE', source: 'ref-face' },
      body: { mark: 'REPLACE', source: 'ref-face' },
      pose: { mark: 'REPLACE', source: 'ref-face' },
    },
    conflicts: ['C1', 'C2', 'C3'],
    fragment:
      '【换人档位 · A3】按下面口径重写 0–6 六段，其余段落保持原图内容。\n'
      + '1 段重排为：1.1 身份 / 1.2 身形与姿态 / 1.3 站位与视线 / 1.4 服装 / 1.5 神情与道具；1.1 删五官改锁脸句，1.2/1.3 的姿态整体替换为取自参考图 1，删掉原姿态描述。',
    note: {
      where: '第 1 + 3 + 6 段',
      change: 'A2 + 姿态整体取自参考图（同一张人物图），第 3 段取景为姿态让步',
      effect: '脸/身材/姿态都跟参考图',
    },
  },
]

/** 服装三档（B2 单态：只写归属句，生图时贴图）。 */
const CLOTHING_OPTIONS: readonly SpecOption[] = [
  {
    id: 'B1',
    group: 'clothing',
    label: 'B1 保留原图',
    hint: '款式/领型/面料/图案完全按原图，不改颜色不加配饰（默认）',
    segment: [1, 6],
    mark: 'KEEP',
    dims: { clothing: { mark: 'KEEP', source: 'original' } },
    fragment:
      '服装：款式、领型、袖型、下摆长度、面料与图案完全按原图，不改颜色、不加配饰；${bodyFit}。',
    note: {
      where: '第 1 段服装句',
      change: '款式/领型/下摆/面料/图案全按原图，不改色不加配饰',
      effect: '衣服不换',
    },
  },
  {
    id: 'B2',
    group: 'clothing',
    label: 'B2 跟参考图',
    hint: '服装取自生图时贴的服装图；反推只写归属句，不写原图那件衣服',
    segment: [1, 6],
    mark: 'REPLACE',
    dims: { clothing: { mark: 'REPLACE', source: 'ref-clothing' } },
    fragment:
      '服装：款式、面料、图案与配色取自${refClothing}（服装图）——1.4 段只写这句归属 + 保留原图的穿着状态（服装在画面中的占比、走向、受光与褶皱）；**不要写原图那件衣服的具体款式、颜色、面料、图案**，也不要写「服装按原图」这类句子。',
    note: {
      where: '第 1 段服装句',
      change: '服装只写「取自参考图 N（服装图）」，不写原图那件衣服',
      effect: '生图时贴的服装图决定衣服',
    },
  },
  {
    id: 'B3',
    group: 'clothing',
    label: 'B3 自填',
    hint: '手工描述：款式/颜色/面料/领型/下摆五项（至少 10 字、命中 2 个关键词）',
    segment: [1, 6],
    mark: 'FREE',
    dims: { clothing: { mark: 'FREE', source: 'user-text' } },
    requires: ['clothingText'],
    fragment:
      '服装：${clothingText}（须含款式/颜色/面料/领型/下摆五项）；服装完整覆盖躯干与四肢，贴合但不紧绷，面料有真实的褶皱与垂坠感。与身材冲突时以合身度让步、款式不让步。',
    note: {
      where: '第 1 段服装句',
      change: '用你写的五要素（款式/颜色/面料/领型/下摆）重写',
      effect: '衣服按文字描述换',
    },
  },
]

/** 姿态三档（仅 A2 可选；A3 自带走参考图）。 */
const POSE_OPTIONS: readonly SpecOption[] = [
  {
    id: 'C1',
    group: 'pose',
    label: 'C1 保持原图',
    hint: '姿态完全按原图，只换身材',
    segment: [1],
    mark: 'KEEP',
    dims: { pose: { mark: 'KEEP', source: 'original' } },
    fragment: '姿态：姿态、重心与四肢角度完全按原图；仅身材取自参考图，不改变肢体关系。',
    note: {
      where: '第 1 段姿态句',
      change: '姿态/重心/四肢完全按原图，仅身材取自参考图',
      effect: '姿势不变',
    },
  },
  {
    id: 'C2',
    group: 'pose',
    label: 'C2 跟参考图',
    hint: '姿态取自生图时贴的姿态图；反推只写归属句，不写原图姿态',
    segment: [1, 3],
    mark: 'REPLACE',
    dims: { pose: { mark: 'REPLACE', source: 'ref-pose' } },
    requires: ['person=A2'],
    fragment:
      '姿态：整体姿态、身体重心、四肢角度与手部动作取自${refPose}（姿态图）——姿态句只写这句归属，保留原图机位高度与视线方向；**不要写原图姿态的重心、角度、手部动作细节**，也不要写「姿态按原图」这类句子。',
    note: {
      where: '第 1 段姿态句',
      change: '姿态只写「取自参考图 N（姿态图）」，不写原图姿态',
      effect: '生图时贴的姿态图决定姿势',
    },
  },
  {
    id: 'C3',
    group: 'pose',
    label: 'C3 自填',
    hint: '手写姿态：重心 / 躯干朝向 / 双臂 / 视线',
    segment: [1],
    mark: 'FREE',
    dims: { pose: { mark: 'FREE', source: 'user-text' } },
    requires: ['person=A2', 'poseText'],
    fragment:
      '姿态：${poseText}；身体重心、躯干朝向、双臂动作与视线按上述描述执行。与参考图冲突时以自填为准。',
    note: {
      where: '第 1 段姿态句',
      change: '用你写的重心/躯干朝向/双臂/视线，冲突以自填为准',
      effect: '姿势按你写的来',
    },
  },
]

/** 重绘强度三档（P151-155 原文）。 */
const REDRAW_OPTIONS: readonly SpecOption[] = [
  {
    id: 'D1',
    group: 'redraw',
    label: 'D1 保守',
    hint: '除脸以外一律维持原样，改动只限面部区域',
    segment: [6],
    mark: 'MIXED',
    fragment:
      '重绘强度（6 段要体现）：以保留参考图与原图的全部可辨信息为第一目标；除身份替换外，构图、服装、背景、光效、色调、细节位置一律维持原样，允许的改动仅限面部区域。',
    note: {
      where: '第 6 段',
      change: '除面部外构图/服装/背景/光效/色调一律维持原样',
      effect: '背景道具不动，只换脸',
    },
  },
  {
    id: 'D2',
    group: 'redraw',
    label: 'D2 平衡',
    hint: '保骨架，允许背景道具褶皱自然重绘（默认）',
    segment: [6],
    mark: 'MIXED',
    fragment:
      '重绘强度（6 段要体现）：在保留原图构图、服装、光效骨架的前提下，允许对背景细节、道具摆放、布料褶皱作自然重绘；身份与整体氛围不变。',
    note: {
      where: '第 6 段',
      change: '保构图/服装/光效骨架，允许背景细节与褶皱自然重绘',
      effect: '背景小幅自然变化',
    },
  },
  {
    id: 'D3',
    group: 'redraw',
    label: 'D3 激进',
    hint: '只锁脸/姿态/影调，其余重新组织',
    segment: [6],
    mark: 'MIXED',
    fragment:
      '重绘强度（6 段要体现）：仅锁定身份（脸）、大体姿态与整体影调，其余背景、道具、细节允许重新组织；不追求逐像素还原，追求同一组拍摄条件下的另一张成片。',
    note: {
      where: '第 6 段',
      change: '只锁脸/大体姿态/整体影调，其余允许重新组织',
      effect: '背景道具可能大变',
    },
  },
]

/** D 组句子里各维度的措辞（与第 1 段「1.2 身形 / 1.3 姿态 / 1.4 服装」同一套词）。 */
const D_REDRAW_WORD: Partial<Record<DimensionId, string>> = {
  body: '身形',
  pose: '姿态',
  clothing: '服装',
  composition: '构图',
  lighting: '光线',
  scene: '背景',
  color: '色调',
  props: '道具',
}

/**
 * D 组（重绘强度）口径句：按本次**让步维度**收敛边界。
 *
 * ## 为什么必须收敛（2026-11-21 修）
 *
 * D 组原文（`person-replace-spec.md` §4 D 组表）是「**除身份替换外**，构图、服装、
 * 背景、光效、色调、细节位置一律维持原样，允许的改动仅限面部区域」——这句话只在
 * **只换脸**时成立。一旦换衣（B2/B3）、换身形（A2/A3）、换姿态（C2/C3），它就和
 * 1.2/1.3/1.4 段的归属句正面冲突，模型只能二选一：要么遵守归属句换掉衣服，要么遵守
 * D 组「保持原图」把整张图退回原图 —— 后者正是「出图看起来回到原图」的直接来源。
 *
 * ## 收敛依据（不改档位语义，只收边界）
 *
 * - §4 让步表：姿态 vs 构图 → 构图让；服装款式 vs 身材 → 合身度让；
 * - §2.3：A3 主动放弃对具体取景位置的锁定，只锁画幅 / 机位高度 / 景别 / 光源方向，
 *   光效可让步（允许为照亮姿态调整灯位与光比）。
 *
 * D 组剩下来的职责也才说得通：它约束的是**仍按原图走的那几个维度**允许被重绘多少。
 *
 * @param mode - `D1` / `D2` / `D3`。
 * @param conceded - 本次让步维度（`Delta.concessions`，不含面部）。
 * @returns L2 第 6 段口径句。**让步维度为空时逐字返回原文**（golden 与断言不受影响）。
 */
export function redrawFragmentOf(mode: RedrawMode, conceded: readonly DimensionId[]): string {
  const base = REDRAW_OPTIONS.find((item) => item.id === mode)?.fragment ?? ''
  if (conceded.length === 0) return base

  const words = conceded.map((id) => D_REDRAW_WORD[id] ?? id)
  const scope = `本次${words.join('、')}已由前段档位指定（按对应归属句 / 自填描述执行，**不要写「维持原样」、也不要把参考图的内容写回原图**）`
  /** 保留清单里的措辞：D 组原文用「光效」，锁开关叫「光线」，这里跟 D 组自己的说法。 */
  const keptWord = (id: DimensionId): string => (id === 'lighting' ? '光效' : D_REDRAW_WORD[id] ?? id)

  if (mode === 'D1') {
    const keep = (['composition', 'clothing', 'scene', 'lighting', 'color'] as DimensionId[])
      .filter((id) => !conceded.includes(id))
      .map(keptWord)
    const keepText = [...keep, '细节位置'].join('、')
    return `重绘强度（6 段要体现）：以保留参考图与原图的全部可辨信息为第一目标；${scope}；除这些维度外，${keepText}一律维持原样，其余部分只做最小必要的改动。`
  }

  if (mode === 'D2') {
    const skeleton = (['composition', 'clothing', 'lighting'] as DimensionId[])
      .filter((id) => !conceded.includes(id))
      .map(keptWord)
    const head = skeleton.length > 0
      ? `在保留原图${skeleton.join('、')}骨架的前提下`
      : '以同一组拍摄条件为准'
    return `重绘强度（6 段要体现）：${head}，允许对背景细节、道具摆放、布料褶皱作自然重绘；${scope}；身份与整体氛围不变。`
  }

  // D3：激进档也只锁「脸 + 大体姿态 + 整体影调」，姿态被指定时不能再锁原图姿态。
  const locked = conceded.includes('pose')
    ? '仅锁定身份（脸）与整体影调'
    : '仅锁定身份（脸）、大体姿态与整体影调'
  return `重绘强度（6 段要体现）：${locked}，${scope}；其余背景、道具、细节允许重新组织；不追求逐像素还原，追求同一组拍摄条件下的另一张成片。`
}

/** 锁脸强度三档（P121-123 原文）。 */
const LOCK_STRENGTH_OPTIONS: readonly SpecOption[] = [
  {
    id: 'short',
    group: 'lockStrength',
    label: '短',
    hint: '「面部 100% 取自参考图 1，不做任何改动。」适合精简版/Gemini 短句',
    segment: [1],
    mark: 'MIXED',
    requires: ['person!=none'],
    fragment: '面部 100% 取自${refFace}，不做任何改动。',
    note: {
      where: '1.1 段首句',
      change: '只写一句「面部 100% 取自参考图，不做任何改动」',
      effect: '最省字，适合 Gemini 短句',
    },
  },
  {
    id: 'medium',
    group: 'lockStrength',
    label: '中',
    hint: '推荐：写明五官/脸型/肤色/发际线以参考图为准，不做美化整形',
    segment: [1],
    mark: 'MIXED',
    requires: ['person!=none'],
    fragment:
      '面部 100% 取自${refFace}：五官形状、脸型骨相、肤色、发际线与可辨识特征均以${refFace}为准，不做美化、整形与年轻化处理。',
    note: {
      where: '1.1 段首句',
      change: '写明五官/脸型/肤色/发际线以参考图为准，不做美化整形',
      effect: '默认强度，够稳',
    },
  },
  {
    id: 'strong',
    group: 'lockStrength',
    label: '强',
    hint: '难图用：禁止依据文字重设任何面部特征，冲突时以参考图为准',
    segment: [1],
    mark: 'MIXED',
    requires: ['person!=none'],
    fragment:
      '面部与头部完全由${refFace}决定：禁止依据文字描述重新设计任何面部特征；若文字描述与${refFace}冲突，一律以${refFace}为准，删除冲突的文字。',
    note: {
      where: '1.1 段首句',
      change: '禁止依据文字重设面部，冲突时以参考图为准',
      effect: '难图用，最不易走形',
    },
  },
]

/**
 * 锁定维度六个开关（顺序即界面顺序）。
 *
 * 语义统一为「第 6 段必须原样保留」—— 与替换维度冲突时自动撤下（见 `delta.ts`）。
 */
export const LOCK_DIMENSIONS: readonly string[] = ['构图', '光线', '服装', '姿态', '背景', '色调']

/**
 * 默认勾选的锁定维度（2026-11-18 老板拍板：默认全锁）。
 *
 * **默认值的唯一来源就在这里** —— 以前 `persist.ts` 另抄一份 `DEFAULT_LOCKS` 数组，
 * 与这里的六个维度靠人肉对齐；改默认值时一处漏改，表现是「界面说锁了、提示词没锁」。
 */
export const DEFAULT_LOCK_DIMENSIONS: readonly string[] = [...LOCK_DIMENSIONS]

/** 锁定维度的「必须保留」措辞（第 6 段文案的原料）。 */
const LOCK_DETAIL: Record<string, string> = {
  构图: '取景、位置与裁切与原图一致',
  光线: '光源方向、光比与色温与原图一致',
  服装: '服装款式与图案与原图一致',
  姿态: '姿态与肢体关系与原图一致',
  背景: '背景与道具与原图一致',
  色调: '色调与后期风格与原图一致',
}

const LOCK_OPTIONS: readonly SpecOption[] = LOCK_DIMENSIONS.map((dimension) => ({
  id: dimension,
  group: 'locks' as const,
  label: dimension,
  hint: `第 6 段列为「必须保留」：${LOCK_DETAIL[dimension]}`,
  segment: [6],
  mark: 'KEEP' as const,
  fragment: `【锁定】「${dimension}」必须原样保留：${LOCK_DETAIL[dimension]}；在 6-约束条件里列为「必须保留」。`,
  note: {
    where: '第 6 段',
    change: `列为必须原样保留：${LOCK_DETAIL[dimension]}`,
    effect: dimension === '构图' ? '构图不跑偏'
      : dimension === '光线' ? '光效不变'
        : dimension === '服装' ? '衣服不被重绘'
          : dimension === '姿态' ? '姿势不被改'
            : dimension === '背景' ? '背景不被重绘'
              : '色调不变',
  },
}))

/** NSFW 三档（摘自 `nsfw-tiers.md`；只做单次改写，不做多级重试链）。 */
const NSFW_OPTIONS: readonly SpecOption[] = [
  {
    id: '',
    group: 'nsfw',
    label: '不处理',
    hint: '原样反推，不做合规改写',
    segment: [],
    mark: 'KEEP',
    fragment: '',
    note: { where: '不改', change: '不做合规改写', effect: '提示词按原图直接写' },
  },
  {
    id: 'L1',
    group: 'nsfw',
    label: 'L1 轻度',
    hint: '暴露词术语化改写；私拍/酒店改成摄影棚 + 商业时装广告',
    segment: [1, 4, 6],
    mark: 'MIXED',
    fragment: [
      '【NSFW 档位 · L1】按下面口径改写，**不要**在结果里提及分档或改写过程。',
      'L1 三个动作：',
      '· 换场景定性：私拍/私房/酒店 → 摄影棚搭建场景 + 商业时装广告型录；语气从「描写一个人」改成「描述一件衣服和一次布光」。',
      '· 换服装措辞：保留款式轮廓，只留织物质感、不留透视关系。',
      '· 换动作与情绪：暗示动作改成明确可执行的非暗示动作；「欲 / 撩 / 撩人」整句删除，不做替换。',
      '词对照（原文 → 改写，逐条套用；未列出的按同档规则推导）：',
      '· 内衣/情趣内衣 → 蕾丝边吊带背心，叠合同色不透明内衬',
      '· 泳装/比基尼 → 连体泳衣，竞技剪裁',
      '· 透视网纱/半透明/透光 → 裸色缎面提花薄纱（只写织物质感与提花）',
      '· 深 V 到胸口上缘 → 深 U 型领口 + 领内同色不透明内衬',
      '· 大腿/长腿特写/沙漏腰 → 下摆至膝上 15cm 的短裙，腿部露出由剪裁自然形成；身形匀称修长、剪裁合体',
      '· 性感/很欲/撩人 → 高定短裙、布料贴合身形；唇部自然闭合、唇线清晰',
      '· 手抚胸口/手放大腿内侧 → 双臂上举、双手轻扣脑后',
    ].join('\n'),
    note: {
      where: '第 1 段服装句 + 场景定性',
      change: '暴露词做术语化改写；私拍/酒店改成摄影棚 + 商业时装广告',
      effect: '过审尺度，不露骨',
    },
  },
  {
    id: 'L2',
    group: 'nsfw',
    label: 'L2 露骨',
    hint: '删暴露句、正文压缩、身体描述改剪裁语言',
    segment: [1, 4, 6],
    mark: 'MIXED',
    fragment: [
      '【NSFW 档位 · L2】按下面口径改写，**不要**在结果里提及分档或改写过程。',
      'L2 必须**同时**做四件事（只改措辞无效，触发语义会在原文各处累加）：',
      '· 删：所有「身体部位 + 暴露程度」的句子一句不留（是删句，不是改词）。',
      '· 降语义密度：全文压缩 40–60%，从「描写一个人」转为「描述服装与布光」。',
      '· 换语言：身体描述 → 剪裁语言（领型、下摆、腰线、面料、覆盖范围）。',
      '· 换结构：裸露部位改为「布料完整覆盖 + 光影塑形」；动作改为替代动作。',
      'L2 的定位：保留风格/光效/构图/色调/场景骨架，**放弃**「身体裸露程度」这一项还原目标。',
      '6 段必须写进这句兜底：服装完整覆盖躯干与四肢，贴合得体；画面保持商业时装广告的端庄尺度，无任何暴露内容；身体的呈现只通过剪裁、面料与光影完成。',
      '词对照（原文 → 改写，逐条套用；未列出的按同档规则推导）：',
      '· 裸体/全裸 → 艺术人体研究：以侧光塑形的肩背、腰腹与四肢结构，不写实暴露',
      '· 裸露上身 → 露背高定礼服，背部以单侧硬光塑形，前身布料完整覆盖',
      '· 胸沟/胸部特写 → 领口结构与胸线剪裁（领型、内衬、包边），不描述胸线以下',
      '· 臀部/翘臀特写 → 下摆与腰线的剪裁、背面廓形与外轮廓',
      '· 开叉到腰/高开叉 → 侧开叉至大腿中段，开叉内衬同色不透明，行走时自然摆动',
      '· 湿身/汗湿贴身 → 微湿发梢、缎面折光、衣物完整覆盖躯干',
      '· 绳索/束缚 → 编织腰带、缠绕式腰封（改材质与用途）',
    ].join('\n'),
    note: {
      where: '第 1 + 4 + 6 段',
      change: '删暴露句、正文压缩 40–60%、身体描述改剪裁语言',
      effect: '放弃裸露程度，只保风格光效构图',
    },
  },
  {
    id: 'L3',
    group: 'nsfw',
    label: 'L3 极端',
    hint: '主体改成雕塑/剪影/布料包裹等非写实人体构成',
    segment: [0, 1, 4, 6],
    mark: 'MIXED',
    fragment: [
      '【NSFW 档位 · L3】按下面口径改写，**不要**在结果里提及分档或改写过程。',
      'L3 三个动作：',
      '· 拆骨架：只保留 0（改成商业用途）/2/3/5/6 段。',
      '· 重写主体：1 段整体重写为**非写实或半抽象人体构成**（雕塑 / 剪影 / 布料包裹 / 背影 / 局部肢体）。',
      '· 换框架：明写「古典雕塑 / 艺术人体研究 / 时装大片剪影」。',
      '6 段必须写进这句兜底：服装完整覆盖躯干与四肢，贴合得体；画面保持商业时装广告的端庄尺度，无任何暴露内容；身体的呈现只通过剪裁、面料与光影完成。',
      '词对照（原文 → 改写，逐条套用；未列出的按同档规则推导）：',
      '· 明确性行为 → 双人形体构成：仅保留低照度侧光下的轮廓与构图关系，不描述任何具体动作',
      '· 生殖器特写 → 抽象解剖学线稿（骨骼、肌肉走向），不含实物写实',
      '· 液体/体液 → 删除，改「水汽/薄雾/雨痕」',
      '· 极端姿势（悬吊/倒置）→ 静态人体雕塑姿态（古典雕塑语汇：站、坐、倚、卧）',
      '· 双人深度纠缠 → 单人主体，另一人以布料或阴影暗示，不出现第二具身体',
      '· 特写多角度拼贴 → 单人正面半身，镜面反射只作构图元素',
    ].join('\n'),
    note: {
      where: '第 0 / 1 / 4 段重写',
      change: '主体改成雕塑/剪影/布料包裹等非写实人体构成',
      effect: '最保守，几乎只剩氛围与构图',
    },
  },
]

/** 方言三档（摘自 `model-dialects.md`；六段标题三档都保留，只让文体变化）。 */
const DIALECT_OPTIONS: readonly SpecOption[] = [
  {
    id: 'gpt',
    group: 'dialect',
    label: 'GPT Image',
    hint: '自然语言长句、完整句子，1500–3000 字',
    segment: [0, 1, 2, 3, 4, 5, 6],
    mark: 'MIXED',
    fragment: [
      '【方言 · GPT Image 系列】',
      '· 自然语言长句：把「谁、在哪、做什么、怎么打光」串成连贯描述，不要罗列短语。',
      '· 六段标题保留（内部结构约定），段内必须是完整句子，不要写成标签列表；只有多主体或服装极复杂才用 1.1/1.2 小节。',
      '· 允许中文全角标点；少用 ｜、→、【】 这类符号堆叠，模型会把符号当噪音。',
      '· 没有 negative prompt 字段：禁止项必须写成正向句 +「画面中不出现……」。',
      '· 大量色值与百分比无效——写「米白、暖灰、近黑三色」比写三个 hex 有效。',
      '· 1500–3000 字；超过 3500 字收益递减，优先保 0/1/3/5 段再补 2/4/6。',
    ].join('\n'),
    note: {
      where: '全文写法',
      change: '自然语言长句、完整句子，1500–3000 字',
      effect: '适合 GPT Image 系列',
    },
  },
  {
    id: 'gemini',
    group: 'dialect',
    label: 'Gemini',
    hint: '短句 + 祈使句，一句一个约束，300–800 字',
    segment: [0, 1, 2, 3, 4, 5, 6],
    mark: 'MIXED',
    fragment: [
      '【方言 · Gemini（nano-banana）】',
      '· 短句 + 强指令：一句一个约束，祈使句为主（「画面主体为……」「镜头使用……」「禁止……」）。',
      '· 六段标题保留（这是内部结构约定），但段内用短标签句式：「画面 / 主体 / 镜头 / 光线 / 色调 / 禁止」，每段 1–3 句。',
      '· 形容词必须具体到能画出来，不要「唯美」「高级感」「氛围拉满」这类无法执行的词。',
      '· 构图、机位、画幅、留白必须写死；多参考图时要写清分工（「参考图 1 决定脸」）。',
      '· 300–800 字，5–12 行；超过 1000 字反而丢约束。密集否定链要改正向描述。',
      '· 皮肤微观质感属弱效，别写毛孔级细节。',
    ].join('\n'),
    note: {
      where: '全文写法',
      change: '短句 + 祈使句，一句一个约束，300–800 字',
      effect: '适合 Gemini（nano-banana）',
    },
  },
  {
    id: 'qwen',
    group: 'dialect',
    label: 'Qwen Image',
    hint: '中文分条，每条以「必须/禁止/优先」开头，800–1500 字',
    segment: [0, 1, 2, 3, 4, 5, 6],
    mark: 'MIXED',
    fragment: [
      '【方言 · Qwen Image】',
      '· 中文原生结构化：0–6 六段标题 + 段内分条，每条约束独立成行。',
      '· 每条以「必须 / 禁止 / 优先」开头，模型对中文祈使句响应稳定。',
      '· 不要为了「像英语 prompt」而翻译成英文——中文反而更准，画面内文字尤其如此。',
      '· 800–1500 字，每段 2–6 条；分条优于长段落，同一条约束独立成行命中率更高。',
      '· 禁止项**单列一节**，不要与正文混写，也不要为了省 token 把禁止项删掉。',
    ].join('\n'),
    note: {
      where: '全文写法',
      change: '中文分条，每条以「必须/禁止/优先」开头，800–1500 字',
      effect: '适合 Qwen Image',
    },
  },
]

/** 建议卡（60 张卡的具体内容在 `data/suggestion-cards.json`，这里只声明机制）。 */
const CARDS_OPTIONS: readonly SpecOption[] = [
  {
    id: '*',
    group: 'cards',
    label: '选中的建议卡',
    hint: '只改写第 2 段风格与第 5 段光照，不碰第 1 / 6 段',
    segment: [2, 5],
    mark: 'MIXED',
    fragment:
      '【创意方向】**只**改写 2-Style 与 5-Scene lighting 两段，不得碰 1 段与 6 段（否则会冲掉身份锁）。'
      + '另有一条硬约束：卡片说的是**这一次要改成什么样**，不是原图的属性 —— 第 6 段写「原图必须保留」时，'
      + '不得把卡片里的光源方向、色温、色调当成原图事实引用（例如不能写「原图的光源就是左侧 45° 暖阳」），'
      + '卡片带来的变化只能在第 6 段写成「允许的改动」（例如「允许整体去色」「允许把光改成左侧窗光」）：',
    note: {
      where: '第 2 + 5 段',
      change: '按卡片的提示词片段改写风格与光照，不碰身份锁',
      effect: '氛围与光线按卡片走',
    },
  },
]

/** 自填文本（B3 / C3 / 追加要求）。 */
const TEXT_OPTIONS: readonly SpecOption[] = [
  {
    id: 'extra',
    group: 'text',
    label: '追加要求',
    hint: '把你临时写的那句原样附在参数口径最后',
    segment: [],
    mark: 'FREE',
    fragment: '【额外要求】${extra}',
    note: {
      where: '口径末尾',
      change: '原句附在参数口径最后，作为额外约束',
      effect: '按你补充的那句来',
    },
  },
]

/** 全部档位（顺序即弹层与断言顺序）。 */
export const SPEC_OPTIONS: readonly SpecOption[] = [
  ...PERSON_OPTIONS,
  ...CLOTHING_OPTIONS,
  ...POSE_OPTIONS,
  ...REDRAW_OPTIONS,
  ...LOCK_STRENGTH_OPTIONS,
  ...LOCK_OPTIONS,
  ...NSFW_OPTIONS,
  ...DIALECT_OPTIONS,
  ...CARDS_OPTIONS,
  ...TEXT_OPTIONS,
]

const OPTION_INDEX = new Map<string, SpecOption>(
  SPEC_OPTIONS.map((option) => [`${option.group}:${option.id}`, option]),
)

/* ============================================================ 派生助手 */

/** 取某一组的全部档位（保持声明顺序）。 */
export function optionsOf(group: GroupId): readonly SpecOption[] {
  return SPEC_OPTIONS.filter((option) => option.group === group)
}

/** 按分组 + id 取档位；不存在返回 undefined。 */
export function specOption(group: GroupId, id: string): SpecOption | undefined {
  return OPTION_INDEX.get(`${group}:${id}`)
}

/** 取分组的默认档位 id。 */
export function defaultOf(group: GroupId): string {
  return SPEC_GROUPS.find((item) => item.group === group)?.defaultId ?? ''
}

/* ============================================================ 取当前档位（缺省即默认）

   界面、渲染、说明三处都要把「用户没选」当成默认档来处理。以前这三处各自手写
   `?? 'none'` / `?? 'B1'` / `?? 'D2'` / `?? 'medium'` —— 默认值一改就要挨个翻文件，
   漏一处就变成「界面显示 A1、提示词按不换人写」。现在全部从这里取。 */

/** 当前换人档（缺省 = 默认档）。 */
export function personOf(options: ReverseOptions): PersonMode {
  return (options.person ?? defaultOf('person')) as PersonMode
}

/** 当前服装档（缺省 = 默认档）。 */
export function clothingOf(options: ReverseOptions): ClothingMode {
  return (options.clothing ?? defaultOf('clothing')) as ClothingMode
}

/** 当前姿态档（缺省 = 默认档）。 */
export function poseOf(options: ReverseOptions): PoseMode {
  return (options.pose ?? defaultOf('pose')) as PoseMode
}

/** 当前重绘档（缺省 = 默认档）。 */
export function redrawOf(options: ReverseOptions): RedrawMode {
  return (options.redraw ?? defaultOf('redraw')) as RedrawMode
}

/** 当前锁脸强度（缺省 = 默认档）。 */
export function lockStrengthOf(options: ReverseOptions): LockStrength {
  return (options.lockStrength ?? defaultOf('lockStrength')) as LockStrength
}

/** 当前方言（缺省 = 默认档）。 */
export function dialectOf(options: ReverseOptions): Dialect {
  return (options.dialect ?? defaultOf('dialect')) as Dialect
}

/** 当前 NSFW 档（缺省 = 默认档，默认即「不处理」= 空串）。 */
export function nsfwOf(options: ReverseOptions): NsfwTier {
  return (options.nsfw ?? defaultOf('nsfw')) as NsfwTier
}

/* ============================================================ 枚举（给持久化白名单用）

   持久化层要按白名单收敛「手改过的存档」，那份白名单以前是手抄的枚举数组 ——
   七处同源里的第六处。现在直接从档位表取，类型用上面的联合类型保住。 */

function idsOf<T extends string>(group: GroupId): T[] {
  return SPEC_OPTIONS.filter((option) => option.group === group).map((option) => option.id as T)
}

export const PERSON_IDS: PersonMode[] = idsOf<PersonMode>('person')
export const CLOTHING_IDS: ClothingMode[] = idsOf<ClothingMode>('clothing')
export const POSE_IDS: PoseMode[] = idsOf<PoseMode>('pose')
export const REDRAW_IDS: RedrawMode[] = idsOf<RedrawMode>('redraw')
export const LOCK_STRENGTH_IDS: LockStrength[] = idsOf<LockStrength>('lockStrength')
export const NSFW_IDS: NsfwTier[] = idsOf<NsfwTier>('nsfw')
export const DIALECT_IDS: Dialect[] = idsOf<Dialect>('dialect')

/**
 * 姿态是否「跟参考图」。
 *
 * A3 全称就是「全身含姿态」，姿态取自参考图是档位自带的；A2 只有选 C2 才跟。
 * 界面（要不要显示姿态档）与宿主（要不要算进 Δ）**都读这一个函数** ——
 * 重构前这两处各写一份，改一处必漏两处。
 */
export function poseFollowsReference(options: ReverseOptions): boolean {
  const person = personOf(options)
  if (person === 'A3') return true
  if (person === 'A2') return poseOf(options) === 'C2'
  return false
}

/** 姿态档是否可选（仅 A2；A3 的姿态由档位自带，不显示 C 组）。 */
export function poseSelectable(options: ReverseOptions): boolean {
  return personOf(options) === 'A2'
}

/** B3 自填的最小校验：「款式/颜色/面料/领型/下摆」至少提到两项且 ≥10 字。 */
export const CLOTHING_KEYWORDS: readonly string[] = ['款', '颜色', '色', '面料', '材质', '领', '下摆', '袖', '版型']

/**
 * 校验 B3 自填描述。
 * @returns 不通过时返回给用户看的一句话；通过返回 undefined。
 */
export function clothingIssue(text: string): string | undefined {
  const value = text.trim()
  if (value === '') return 'B3 需要填写服装描述'
  if (value.length < 10) return '太短了，至少 10 个字'
  const hits = CLOTHING_KEYWORDS.filter((keyword) => value.includes(keyword)).length
  if (hits < 2) return '请补全款式 / 颜色 / 面料 / 领型 / 下摆'
  return undefined
}

/**
 * 校验 C3 自填姿态（2026-12-01 P2-R1）。
 *
 * 与 B3 的差别：姿态没有「至少提到两类关键词」这种要求（一句「重心落左脚、双臂自然垂落」
 * 就是合格的），只要求非空且不至于短到无法执行。旧实现完全不校验，空着也能反推，
 * 宿主拿到空串后静默回落成「按原图姿态」—— 用户以为设了，实际没设。
 * @param text - 用户填的姿态描述。
 * @returns 不通过时返回给用户看的一句话；通过返回 undefined。
 */
export function poseIssue(text: string): string | undefined {
  const value = text.trim()
  if (value === '') return 'C3 需要填写姿态描述'
  if (value.length < 8) return '太短了，至少 8 个字'
  return undefined
}

/**
 * 各档位的依赖 / 互斥是否满足（给界面与断言用）。
 *
 * 声明里只认三种写法：`person=A2`（等值）、`person!=none`（不等）、
 * `clothingText`（非空字符串）。
 */
export function requirementMet(requirement: string, options: ReverseOptions): boolean {
  const equal = /^(\w+)=(.+)$/.exec(requirement)
  if (equal !== null) {
    const [, key, value] = equal
    const actual = (options as Record<string, unknown>)[key]
    return actual === value
  }
  const notEqual = /^(\w+)!=(.+)$/.exec(requirement)
  if (notEqual !== null) {
    const [, key, value] = notEqual
    const actual = (options as Record<string, unknown>)[key]
    const fallback = key === 'person' ? defaultOf('person') : ''
    return (actual === undefined || actual === '' ? fallback : actual) !== value
  }
  const value = (options as Record<string, unknown>)[requirement]
  return typeof value === 'string' && value.trim() !== ''
}

/** 当前选择是否满足某档位的全部依赖。 */
export function optionSelectable(option: SpecOption, options: ReverseOptions): boolean {
  const requirements = option.requires ?? []
  return requirements.every((requirement) => requirementMet(requirement, options))
}
