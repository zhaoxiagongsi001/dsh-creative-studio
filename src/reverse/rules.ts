/**
 * 反推规则层 · L2「变更指令」的渲染器。
 *
 * ## 这层现在只做一件事
 *
 * 把 Δ（`delta.ts`）渲染成给模型看的中文口径句。**档位字面量一律不在这里**
 * —— label / hint / 依赖 / 口径句都在 `spec.ts`，这里只负责：
 *
 * 1. 按 Δ 的标记决定「谁说这一小节」（KEEP 让技能写、REPLACE 只写归属句）；
 * 2. 处理**级联**：锁了「姿态」又要 C2、B2 了身份锁还写着「服装按原图」这类自相矛盾，
 *    全部由标记推导后改写，而不是散落的 if；
 * 3. 拼装顺序（承重，见 `person-replace-spec.md` §9）：
 *    A/B/C/D 骨架 → 锁定 → 建议卡 → 追加要求 → NSFW（先降档） → 方言（后定文体）。
 *
 * 为什么顺序不能反：先定方言再降档会把措辞固定死，NSFW 改写就动不了了；
 * 先锁脸再降档同理。这条注释是从旧实现搬过来的，别删。
 */
import {
  clothingOf,
  dialectOf,
  lockStrengthOf,
  nsfwOf,
  optionsOf,
  personOf,
  poseFollowsReference,
  redrawFragmentOf,
  redrawOf,
  specOption,
  type ReverseOptions,
} from './spec.ts'
import { buildDelta, dimensionOf, type Delta } from './delta.ts'

/* ============================================================ 常量（非档位） */

/**
 * L0 硬规则（三份规范的共同红线，任何档位都必须遵守）。
 *
 * 不在 `spec.ts` 里，因为它不属于任何档位，而是整条链路的底线。
 */
export const HARD_RULES = [
  '1. 人物一律写明「成年」；不给未成年的任何设定，不写「看起来未成年」。',
  '2. 禁止项**不要**写成否定词堆叠：OpenAI 图像 API 没有 negative prompt 字段，',
  '   要写成正向描述 + 一句「画面中不出现……」；Gemini 档允许单列一行「禁止：」。',
  '3. 量化一律降级为定性：不写 hex 色值、不写百分比、不写像素级尺寸；',
  '   写「米白、暖灰、近黑三色」「大面积」「强主光」这种量级词。只保留语义可数项（几件、几个）。',
  '4. 不写真实品牌 Logo、不写可辨认的商标文字。',
  '5. 只描述画面本身，不输出任何解释、判定过程、自我评价或 Markdown 代码围栏。',
].join('\n')

/** 冲突优先级（P135 原文）。 */
const PRIORITY =
  '冲突优先级：① 身份保真（脸） ＞ ② 光效（光源方向 / 光比 / 色温） ＞ ③ 色彩（色调 / 饱和度 / 色系） ＞ ④ 构图（取景 / 位置 / 裁切）。妆感与皮肤质感可让步，脸不让步。'

/** 一致性验收句（P127 原文，写进 6.4）。 */
const ACCEPTANCE =
  '验收：100% 放大后，面部各特征点位置与参考图一致（眼距、鼻宽、唇厚、下颌角、眉形走向），可通过并排比对确认是同一人；不同角度下不出现「看得出是另一个人」的偏差；皮肤保留真实毛孔与纹理，无塑料感与蜡像感。'

/** A1 的 6 段禁止项（P66 原文，与服装档位无关，恒发）。 */
const A1_FORBID =
  '严格禁止：改动脸型与五官比例、替换成第二张脸、按文字描述重新设计面部、过度磨皮抹掉皮肤纹理与辨识特征。'

/* ============================================================ 槽位填充 */

/** 槽位上下文（把「参考图 N」这类编号统一注入，避免各处手写编号）。 */
interface SlotContext {
  face: string
  clothing: string
  pose: string
  clothingText: string
  poseText: string
  extra: string
  /**
   * B1 服装句的收尾：只有身形被替换（A2/A3）时才提「按参考图身形自然合身」。
   *
   * 复刻模式（不换人 + B1）下没有任何参考图，这句提参考图会让模型去找一张不存在的图。
   */
  bodyFit: string
}

/** 参考图 N 的写法（没有该编号时退化成「参考图 1」，保证句子仍可读）。 */
function refName(index: number | undefined): string {
  return `参考图 ${index ?? 1}`
}

function slotContextOf(delta: Delta, options: ReverseOptions): SlotContext {
  return {
    face: refName(dimensionOf(delta, 'face')?.refIndex),
    clothing: refName(dimensionOf(delta, 'clothing')?.refIndex),
    pose: refName(dimensionOf(delta, 'pose')?.refIndex),
    clothingText: (options.clothingText ?? '').trim() || '（用户未填写服装描述）',
    poseText: (options.poseText ?? '').trim() || '（用户未填写姿态描述）',
    extra: (options.extra ?? '').trim(),
    bodyFit: dimensionOf(delta, 'body')?.mark === 'REPLACE'
      ? '允许因参考图的身形出现自然的合身度与褶皱差异'
      : '合身度与褶皱按原图自然呈现',
  }
}

/** 把 `${refFace}` 这类槽位替换成实际文案。 */
function fillSlots(template: string, context: SlotContext): string {
  return template
    .replace(/\$\{refFace\}/g, context.face)
    .replace(/\$\{refClothing\}/g, context.clothing)
    .replace(/\$\{refPose\}/g, context.pose)
    .replace(/\$\{clothingText\}/g, context.clothingText)
    .replace(/\$\{poseText\}/g, context.poseText)
    .replace(/\$\{extra\}/g, context.extra)
    .replace(/\$\{bodyFit\}/g, context.bodyFit)
}

/* ============================================================ 取 / 不取清单

   旧实现是两段常量，B2/B3 与 A2+C2 时会出现「不取自参考图 1：① 服装…」却同时要求
   「服装取自参考图 1」这种自相矛盾（2026-11-16 修）。现在按 Δ 的标记生成。 */

/** 取自清单：面部必带 ①–④；身形 REPLACE 加 ⑤；姿态同源人物图加 ⑥。 */
function takeList(delta: Delta): string {
  const face = dimensionOf(delta, 'face')
  if (face === undefined || face.mark !== 'REPLACE') return ''
  const items = [
    '① 面部结构与五官形状',
    '② 脸型、骨相、下颌线',
    '③ 肤色与皮肤质感',
    '④ 发际线与可辨识的痣、疤等特征',
  ]
  const body = dimensionOf(delta, 'body')
  if (body?.mark === 'REPLACE') items.push('⑤ 身材比例与体态')
  const pose = dimensionOf(delta, 'pose')
  if (pose?.mark === 'REPLACE' && pose.source === 'ref-face') items.push('⑥ 整体姿态与肢体关系')
  return `取自${refName(face.refIndex)}：${items.join('；')}。`
}

/** 不取清单：服装若已 REPLACE，第 ① 条必须撤掉（否则和 1.4 段对打）。 */
function notTakeList(delta: Delta): string {
  const face = dimensionOf(delta, 'face')
  if (face === undefined || face.mark !== 'REPLACE') return ''
  const clothing = dimensionOf(delta, 'clothing')
  const rest = '② 背景、道具与环境；③ 光源方向、光比与色温；④ 镜头焦段、机位高度与景别；⑤ 色调与后期风格；⑥ 妆容类型（妆感按原图，五官按参考图）。'
  if (clothing !== undefined && clothing.mark === 'REPLACE') {
    return `不取自${refName(face.refIndex)}：${rest}（**服装已改由 1.4 段决定**，不要写「服装按原图」这类句子）`
  }
  return `不取自${refName(face.refIndex)}：① 服装款式、面料与图案；${rest}`
}

/* ============================================================ 服装句 / 姿态句 */

/** 服装句：由 Δ 的服装标记决定写哪一支。 */
function clothingLine(delta: Delta, context: SlotContext, options: ReverseOptions): string {
  const clothing = dimensionOf(delta, 'clothing')
  if (clothing === undefined) return ''
  if (clothing.mark === 'REPLACE') {
    const option = specOption('clothing', clothingOf(options))
    return fillSlots(option?.fragment ?? '', context)
  }
  if (clothing.mark === 'FREE') {
    const option = specOption('clothing', 'B3')
    const text = (options.clothingText ?? '').trim()
    if (text === '') {
      return '服装：用户选择自填但未提供内容——在 1.4 服装段留出明确占位并标注「需补充款式/颜色/面料/领型/下摆」。'
    }
    return fillSlots(option?.fragment ?? '', context)
  }
  const option = specOption('clothing', 'B1')
  /*
   * B1（服装按原图）是**默认档**，它的 fragment 里带一个 `${bodyFit}` 槽位
   * （spec.ts:365：合身度只在身形 REPLACE 时才允许让步）。
   *
   * 这里曾漏了 `fillSlots` —— 同函数 B2（:152）、B3（:160）两条路径都有，唯独默认档没有，
   * 于是 `${bodyFit}` 以字面量进了提示词、直接发给模型：1296 组组合里 432 组命中，
   * 且因为 golden 快照是「用当前产物重写」，坏串还被固化成了基线（2026-11-21 评审 R-01）。
   * 现在补齐，并在 rules-check 加了「产物不得残留 ${」的否定断言防复发。
   */
  return fillSlots(option?.fragment ?? '', context)
}

/**
 * 姿态句。
 *
 * @returns 空串 = 这一档不写姿态句（不换人 / A1，姿态由 A 组口径覆盖）。
 */
function poseLine(delta: Delta, context: SlotContext, options: ReverseOptions): string {
  const person = personOf(options)
  if (person === 'none' || person === 'A1') return ''
  const pose = dimensionOf(delta, 'pose')
  if (pose === undefined) return ''
  if (pose.mark === 'FREE') {
    const option = specOption('pose', 'C3')
    const text = (options.poseText ?? '').trim()
    if (text === '') return '姿态：（用户未填写，按原图姿态）。'
    return fillSlots(option?.fragment ?? '', context)
  }
  if (pose.mark === 'REPLACE') {
    // A3 的姿态由档位自带（与面部同一张人物图），措辞要说明「同源」，不用 C 组的措辞。
    if (person === 'A3') {
      return `姿态：整体姿态、身体重心、四肢角度与手部动作取自${context.face}（人物图，与面部同源）——姿态句只写这句归属，保留原图机位高度与视线方向；**不要写原图姿态的重心、角度、手部动作细节**，也不要写「姿态按原图」这类句子。`
    }
    // A2 + C2：措辞取自 spec 的 C2 档位句（编号由 Δ 注入）。
    const option = specOption('pose', 'C2')
    return fillSlots(option?.fragment ?? '', context)
  }
  // KEEP
  if (person === 'A2') {
    return '姿态：姿态、重心与四肢角度完全按原图；仅身材取自参考图，不改变肢体关系。'
  }
  return ''
}

/* ============================================================ 6 段身份锁 + 让步表

   级联是必须的：A1/A2 的身份锁原文写着「服装款式保持原图不变」，A3 写着「姿态取自
   参考图 1」。B2/B3 或姿态跟参考图时，这些句子会和新口径正面冲突，模型只能二选一
   ——等于随机丢掉一个约束。 */

function identityConstraints(delta: Delta, context: SlotContext, options: ReverseOptions): string[] {
  const tier = personOf(options)
  const clothing = dimensionOf(delta, 'clothing')
  const clothingReplaced = clothing !== undefined && clothing.mark !== 'KEEP'
  const pose = dimensionOf(delta, 'pose')
  const poseReplaced = pose !== undefined && pose.mark === 'REPLACE'
  const poseFromUser = pose !== undefined && pose.mark === 'FREE'

  /** 姿态那一句（KEEP 与 REPLACE 措辞不同，REPLACE 要指明编号或「1.2 段文字」）。 */
  const poseClause = poseReplaced
    ? pose?.source === 'ref-face'
      ? `姿态与肢体关系取自${context.face}`
      : `姿态与肢体关系按 1.2 段的文字归属（取自${context.pose}）`
    : poseFromUser
      ? '姿态与肢体关系按 1.2 段的用户描述'
      : ''

  if (tier === 'A1') {
    const keep = clothingReplaced
      ? `必须保留：① 面部 100% 取自${context.face}，不得二次创作五官；② 原图的构图、机位、景别、光源方向与色温；③ 原图的背景与道具（**服装不在此列**，按 1.4 段执行，不要写「服装按原图」）。`
      : `必须保留：① 面部 100% 取自${context.face}，不得二次创作五官；② 原图的构图、机位、景别、光源方向与色温；③ 原图的服装款式、背景与道具。`
    return [keep, A1_FORBID]
  }

  if (tier === 'A2') {
    const head = poseClause === '' ? '' : `${poseClause}；`
    const keep = clothingReplaced
      ? `必须保留：${head}身形比例取自${context.face}；服装按 1.4 段口径（**不要写「服装款式与图案保持原图不变」**）。`
      : `必须保留：${head}身形比例取自${context.face}，服装款式与图案保持原图不变。`
    const yieldLine = clothingReplaced
      ? '冲突让步：服装合身度可让步（允许按参考图身材出现自然松紧与褶皱）；服装款式按 1.4 段落实（不写「服装款式不让步」）。'
      : '冲突让步：服装合身度可让步（允许按参考图身材出现自然松紧与褶皱），服装款式与图案不让步。'
    return [keep, yieldLine]
  }

  // A3
  const keep = `必须保留：${poseClause}；画幅比例、机位高度、光源方向保持原图。`
  const yieldLine = poseReplaced
    ? `冲突让步：构图位置可让步（允许人物在画幅内移动、允许裁掉部分肢体末端），姿态按${pose?.source === 'ref-face' ? '参考图' : '1.2 段文字'}不让步；光效可让步（允许为照亮姿态小幅调整灯位与光比），面部结构不让步。`
    : '冲突让步：构图位置可让步（允许人物在画幅内移动、允许裁掉部分肢体末端），姿态不让步；光效可让步（允许为照亮姿态小幅调整灯位与光比），面部结构不让步。'
  return [keep, yieldLine]
}

/* ============================================================ 各组小块 */

/** A3 的 3 段让步句（取景为姿态让步）。 */
function a3ShotLine(delta: Delta, context: SlotContext, options: ReverseOptions): string {
  if (options.person !== 'A3') return ''
  const pose = dimensionOf(delta, 'pose')
  const target = pose?.source === 'ref-face' ? context.face : '1.2 段文字'
  return `3 段末必须追加：取景以「完整呈现${target}的姿态」为准：画幅比例、机位高度与景别保持原图，允许人物在画幅内小幅位移与取景范围微调，不得为了凑构图而改变姿态。`
}

/** 锁定块：保留的写进第 6 段，撤下的说明原因（需求 FR-2.3）。 */
function locksBlock(delta: Delta): string {
  const { kept, dropped } = delta.locks
  if (kept.length === 0 && dropped.length === 0) return ''
  const lines: string[] = []
  if (kept.length > 0) {
    lines.push(`【锁定】以下维度必须原样保留，并在 6-约束条件里列为「必须保留」：${kept.join('、')}。`)
  }
  if (dropped.length > 0) {
    // 需求 FR-2.3：撤下的锁定项要**在 6 段注明原因**，否则用户会以为「我明明勾了怎么没生效」。
    lines.push(
      `【锁定 · 自动撤下】${dropped.map((item) => `${item.dimension}（${item.reason}）`).join('；')}`
      + '。请在 6-约束条件里提一句「这几项由档位决定，未锁原图」，不要静默丢掉。',
    )
  }
  return lines.join('\n')
}

/** 建议卡块：只改 2 / 5 段。 */
function cardsBlock(options: ReverseOptions): string {
  const cards = options.cards ?? []
  if (cards.length === 0) return ''
  const head = specOption('cards', '*')?.fragment ?? '【创意方向】'
  const lines = [head]
  for (const card of cards) lines.push(`· ${card.name}：${card.fragment ?? card.why}`)
  return lines.join('\n')
}

/** 追加要求块。 */
function extraBlock(context: SlotContext, options: ReverseOptions): string {
  if ((options.extra ?? '').trim() === '') return ''
  const option = specOption('text', 'extra')
  return fillSlots(option?.fragment ?? '【额外要求】${extra}', context)
}

/** NSFW 块（先降档）。 */
function nsfwBlock(options: ReverseOptions): string {
  const tier = nsfwOf(options)
  if (tier === '') return ''
  return specOption('nsfw', tier)?.fragment ?? ''
}

/** 方言块（后定文体）。 */
function dialectBlock(options: ReverseOptions): string {
  const dialect = dialectOf(options)
  const option = specOption('dialect', dialect) ?? specOption('dialect', 'gpt')
  return option?.fragment ?? ''
}

/* ============================================================ L2 渲染入口 */

/**
 * 渲染 L2「变更指令」（不含分层标记，`layers.ts` 负责加标记与预算）。
 *
 * 顺序承重：见文件头。
 *
 * @param delta - 变更表。
 * @param options - 原始勾选项（渲染依赖用户文字与档位 id）。
 */
export function renderL2(delta: Delta, options: ReverseOptions): string {
  const context = slotContextOf(delta, options)
  const person = personOf(options)
  const lines: string[] = []

  /* ---- 任务模式声明（复刻 / 替换） ---- */
  lines.push(delta.mode === 'copy'
    ? '【任务模式 · 复刻】本次是按原图描述：所有维度按原图如实写，不要出现「参考图 N」这类归属句。'
    : '【任务模式 · 替换】本次是替换：被替换的维度只写归属句（谁从哪张图取），其余维度按原图如实写。')

  /* ---- A 组 + 服装 + 姿态 + 身份锁 + 重绘 ---- */
  const personOption = specOption('person', person)
  if (personOption !== undefined) {
    lines.push(fillSlots(personOption.fragment, context))
  }

  if (person !== 'none') {
    const lockOption = specOption('lockStrength', lockStrengthOf(options))
    const strengthLabel = lockOption?.label ?? '中'
    lines.push(`1.1 段首句必须写（强度：${strengthLabel}）：${fillSlots(lockOption?.fragment ?? '', context)}`)
    const age = (options.ageText ?? '').trim() || '成年'
    lines.push(`年龄口径：${age}；只写量级词，不写具体生日或年龄数字细节。`)

    const take = takeList(delta)
    if (take !== '') lines.push(take)
    const notTake = notTakeList(delta)
    if (notTake !== '') lines.push(notTake)

    if (person === 'A2' || person === 'A3') {
      lines.push('6 段里删掉「不得偏离东亚面孔 / 眼过大 / 下巴过尖」这类**描述脸**的禁止项，改一句「不得改变参考图的面部结构」。')
    }
    const shot = a3ShotLine(delta, context, options)
    if (shot !== '') lines.push(shot)
  }

  const pose = poseLine(delta, context, options)
  if (pose !== '') lines.push(pose)

  const clothing = clothingLine(delta, context, options)
  if (clothing !== '') lines.push(clothing)

  if (person !== 'none') {
    lines.push('6 段必须追加（3–4 条身份锁 + 让步表）：')
    for (const line of identityConstraints(delta, context, options)) lines.push(`· ${line}`)
    lines.push(`· ${PRIORITY}`)
    lines.push(`· 6.4 写一致性验收：${ACCEPTANCE}`)
  }

  // D 组只在「仍按原图走」的维度上声明强度：换衣 / 换身形 / 换姿态（含 A3 的构图、
  // 光线让步）由 `Delta.concessions` 决定边界，见 `spec.ts` 的 `redrawFragmentOf`。
  const redraw = specOption('redraw', redrawOf(options))
  if (redraw !== undefined) lines.push(redrawFragmentOf(redrawOf(options), delta.concessions))

  /* ---- 锁定（含自动撤下说明） ---- */
  const locks = locksBlock(delta)
  if (locks !== '') lines.push(locks)

  /* ---- 建议卡 ---- */
  const cards = cardsBlock(options)
  if (cards !== '') lines.push(cards)

  /* ---- 追加要求 ---- */
  const extra = extraBlock(context, options)
  if (extra !== '') lines.push(extra)

  /* ---- NSFW 在方言之前（先降档、再定文体） ---- */
  const nsfw = nsfwBlock(options)
  if (nsfw !== '') lines.push(nsfw)

  /* ---- 方言收尾 ---- */
  lines.push(dialectBlock(options))

  return lines.filter((line) => line.trim() !== '').join('\n')
}

/**
 * 兼容导出：L2 正文（旧 `instructionsOf`）。
 *
 * 自检与旧调用方仍按「勾了什么 → 口径里必须有哪句话」来断言，所以保留这个名字，
 * 内部改为走 Δ → L2。
 */
export function instructionsOf(options: ReverseOptions): string {
  return renderL2(buildDeltaCached(options), options)
}

/* ============================================================ 兼容导出

   index.ts 与自检脚本按老名字 import，这里统一转发，避免一次改太多调用点。 */

/** 小缓存：同一组 options 在断言里会被反复渲染（12 组 × 几十条断言）。 */
const deltaCache = new Map<string, Delta>()

/** 带缓存的 Δ（key 用 options 的稳定 JSON）。 */
export function buildDeltaCached(options: ReverseOptions): Delta {
  const key = JSON.stringify(options)
  const hit = deltaCache.get(key)
  if (hit !== undefined) return hit
  const delta = buildDelta(options)
  if (deltaCache.size > 200) deltaCache.clear()
  deltaCache.set(key, delta)
  return delta
}

export { poseFollowsReference, optionsOf }
