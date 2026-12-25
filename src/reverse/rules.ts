/**
 * 反推规则层 · L2「变更指令」的渲染器（2026-12-19 重构）。
 *
 * 新模型没有 A/B/C/D 套餐：只有「主体」+ 人物四部位各自的来源（原图 / 参考图 / 自填）
 * + NSFW 三档 / 非人物一条修改要求。这里把那几个选项直接渲染成给反推模型的中文口径：
 *
 *   · 人物：逐部位来源表（4 行）+ 12 条「部位 × 来源」口径中取 4 条
 *           + 按参考图计划逐张列「取自 / 不取自」
 *           + 脸=参考图 时发身份锁（必须保留 / 严格禁止 / 优先级 / 验收）
 *           + 按哪些部位不是原图推导让步表
 *           + 固定 GPT Image 文体；
 *   · 非人物：纯复刻 / 一句修改要求，永不出现参考图分工；
 *   · 人物 NSFW 三档：不处理不出块；轻度 / 中度沿用旧 L1 / L2 的改写口径（只换档名）。
 *
 * 口径里的「参考图 N」全部由 `plan.ts` 的 `referencePlan` 注入，不在这里手写编号。
 * 预算由 `layers.ts` 检查；这个文件不处理标记 / 层标题。
 */
import {
  PART_IDS,
  PART_SPECS,
  partOf,
  type PartId,
  type PartSource,
  type ReverseOptions,
} from './params.ts'
import { planReferences, referenceEntryLabel, referenceIndexOf, type ReferencePlanEntry } from './plan.ts'

/* ============================================================ 常量（非档位） */

/** L0 硬规则：沿用旧版，仅删掉第 2 条里「Gemini 档允许…」半句（方言已删）。 */
export const HARD_RULES = [
  '1. 人物一律写明「成年」；不给未成年的任何设定，不写「看起来未成年」。',
  '2. 禁止项**不要**写成否定词堆叠：OpenAI 图像 API 没有 negative prompt 字段，',
  '   要写成正向描述 + 一句「画面中不出现……」。',
  '3. 量化一律降级为定性：不写 hex 色值、不写百分比、不写像素级尺寸；',
  '   写「米白、暖灰、近黑三色」「大面积」「强主光」这种量级词。只保留语义可数项（几件、几个）。',
  '4. 不写真实品牌 Logo、不写可辨认的商标文字。',
  '5. 只描述画面本身，不输出任何解释、判定过程、自我评价或 Markdown 代码围栏。',
].join('\n')

/** 冲突优先级（沿用旧版原文，强度固定为「强」，不再有短/中/强可选）。 */
export const PRIORITY =
  '冲突优先级：① 身份保真（脸） ＞ ② 光效（光源方向 / 光比 / 色温） ＞ ③ 色彩（色调 / 饱和度 / 色系） ＞ ④ 构图（取景 / 位置 / 裁切）。妆感与皮肤质感可让步，脸不让步。'

/** 一致性验收句（沿用旧版原文，写进 6.4）。 */
export const ACCEPTANCE =
  '100% 放大后，面部各特征点位置与参考图一致（眼距、鼻宽、唇厚、下颌角、眉形走向），可通过并排比对确认是同一人；不同角度下不出现「看得出是另一个人」的偏差；皮肤保留真实毛孔与纹理，无塑料感与蜡像感。'

/** 脸=参考图 时的 6 段禁止项（沿用旧版原文）。 */
export const A1_FORBID =
  '严格禁止：改动脸型与五官比例、替换成第二张脸、按文字描述重新设计面部、过度磨皮抹掉皮肤纹理与辨识特征。'

/** 自填部位共用的自由扩写口径（老板选 B：按用户的话扩写，不逐字照抄，也不私自加设定）。 */
const SELF_RULE = '以用户文字为准，只补画面衔接与可执行细节，不加用户没说的关键设定'

/** 固定文体块（旧 gpt 方言 6 条，改名【文体 · GPT Image 系列】，不再有方言选项）。 */
export const GPT_STYLE_BLOCK = [
  '【文体 · GPT Image 系列】',
  '· 自然语言长句：把「谁、在哪、做什么、怎么打光」串成连贯描述，不要罗列短语。',
  '· 六段标题保留（内部结构约定），段内必须是完整句子，不要写成标签列表；只有多主体或服装极复杂才用 1.1/1.2 小节。',
  '· 允许中文全角标点；少用 ｜、→、【】 这类符号堆叠，模型会把符号当噪音。',
  '· 没有 negative prompt 字段：禁止项必须写成正向句 +「画面中不出现……」。',
  '· 大量色值与百分比无效——写「米白、暖灰、近黑三色」比写三个 hex 有效。',
  '· 1500–3000 字；超过 3500 字收益递减，优先保 0/1/3/5 段再补 2/4/6。',
].join('\n')

/**
 * NSFW 轻度 / 中度（只换了档名，逐条沿用旧 L1 / L2 已验证的改写口径）。
 * 旧 L3「极端」已按老板 2026-12-19 拍板删除。
 */
export const NSFW_LIGHT_BLOCK = [
  '【NSFW · 轻度】按下面口径改写，**不要**在结果里提及分档或改写过程。',
  '轻度三个动作：',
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
].join('\n')

export const NSFW_MODERATE_BLOCK = [
  '【NSFW · 中度】按下面口径改写，**不要**在结果里提及分档或改写过程。',
  '中度必须**同时**做四件事（只改措辞无效，触发语义会在原文各处累加）：',
  '· 删：所有「身体部位 + 暴露程度」的句子一句不留（是删句，不是改词）。',
  '· 降语义密度：全文压缩 40–60%，从「描写一个人」转为「描述服装与布光」。',
  '· 换语言：身体描述 → 剪裁语言（领型、下摆、腰线、面料、覆盖范围）。',
  '· 换结构：裸露部位改为「布料完整覆盖 + 光影塑形」；动作改为替代动作。',
  '中度的定位：保留风格/光效/构图/色调/场景骨架，**放弃**「身体裸露程度」这一项还原目标。',
  '6 段必须写进这句兜底：服装完整覆盖躯干与四肢，贴合得体；画面保持商业时装广告的端庄尺度，无任何暴露内容；身体的呈现只通过剪裁、面料与光影完成。',
  '词对照（原文 → 改写，逐条套用；未列出的按同档规则推导）：',
  '· 裸体/全裸 → 艺术人体研究：以侧光塑形的肩背、腰腹与四肢结构，不写实暴露',
  '· 裸露上身 → 露背高定礼服，背部以单侧硬光塑形，前身布料完整覆盖',
  '· 胸沟/胸部特写 → 领口结构与胸线剪裁（领型、内衬、包边），不描述胸线以下',
  '· 臀部/翘臀特写 → 下摆与腰线的剪裁、背面廓形与外轮廓',
  '· 开叉到腰/高开叉 → 侧开叉至大腿中段，开叉内衬同色不透明，行走时自然摆动',
  '· 湿身/汗湿贴身 → 微湿发梢、缎面折光、衣物完整覆盖躯干',
  '· 绳索/束缚 → 编织腰带、缠绕式腰封（改材质与用途）',
].join('\n')

/* ============================================================ 小工具 */

/** 给一句话补句号（用户已经写了句末标点就不重复加）。 */
function sentence(text: string): string {
  const trimmed = text.trim()
  return /[。！？!?…]$/u.test(trimmed) ? trimmed : `${trimmed}。`
}

function isPerson(options: ReverseOptions): boolean {
  return options.subject === 'person'
}

function refName(index: number | undefined): string {
  return `参考图 ${index ?? 1}`
}

/** 逐部位来源表里的一格：原图 / 参考图 N / 自填。 */
function sourceMark(part: PartId, options: ReverseOptions, plan: readonly ReferencePlanEntry[]): string {
  const option = partOf(options, part)
  if (option.source === 'reference') return refName(referenceIndexOf(plan, part))
  if (option.source === 'text') return '自填'
  return '原图'
}

/** 口径行的括号前缀：取自参考图 N / 原图 / 自填。 */
function sourceLabel(part: PartId, source: PartSource, index: number | undefined): string {
  if (source === 'reference') return `取自${refName(index)}`
  if (source === 'text') return '自填'
  return '原图'
}

/** 12 条「部位 × 来源」口径模板（按来源取原文；编号由参考图计划注入）。 */
function partInstruction(part: PartId, options: ReverseOptions, plan: readonly ReferencePlanEntry[]): string {
  const option = partOf(options, part)
  const ref = refName(option.source === 'reference' ? referenceIndexOf(plan, part) : undefined)
  const text = option.text.trim()
  const suffix = `「${text}」——${SELF_RULE}`
  switch (part) {
    case 'face':
      if (option.source === 'reference') {
        return `1.1 段首句必须写锁脸句：「面部与头部完全由${ref} 决定：禁止依据文字描述重新设计任何面部特征；若文字描述与${ref} 冲突，一律以${ref} 为准，删除冲突的文字。」1.1 段删掉全部五官具体描述，只保留这句归属与画面关系（脸在原图中的位置、受光与在画面中的占比）；不写脸型、五官、肤色、发际线长什么样。`
      }
      if (option.source === 'text') {
        return `按用户意图扩写：${suffix}；写进 1.1 段作为该部位描述；不写参考图归属句、不发锁脸句。`
      }
      return '1.1 段照原图如实描述脸型、五官、肤色、发际线与可辨识特征；不写参考图归属句。'
    case 'body':
      if (option.source === 'reference') {
        return `只写「身形比例与体态取自${ref}」；不写三围等数字；服装合身度与褶皱允许随新身形自然变化。`
      }
      if (option.source === 'text') {
        return `按用户意图扩写：${suffix}；写进 1.2 段；不写参考图归属句。`
      }
      return '1.2 段照原图如实描述体型、肩宽、骨架、身体比例；不写「取自参考图」。'
    case 'clothing':
      if (option.source === 'reference') {
        return `1.4 段只写「服装（款式、颜色、面料、图案）取自${ref}」，并保留原图的穿着状态（服装在画面中的占比、走向、受光与褶皱）。1.4 段删掉原图那件衣服的款式、颜色、面料、图案描述；不写「服装按原图」。`
      }
      if (option.source === 'text') {
        return `按用户意图扩写：${suffix}；写进 1.4 段；不写参考图归属句。`
      }
      return '1.4 段照原图如实描述款式、颜色、面料、图案、领型、下摆；不写「取自参考图」。'
    case 'pose':
    default:
      if (option.source === 'reference') {
        return `只写「整体姿态、身体重心、四肢角度与手部动作取自${ref}」；不写原图姿态的具体细节，也不写「姿态按原图」；3 段取景为姿态让步：保持机位与景别，允许人物在画幅内小幅位移。`
      }
      if (option.source === 'text') {
        return `按用户意图扩写：${suffix}；写进 1.2–1.3 段；不写参考图归属句；3 段取景为姿态让步：保持机位与景别，允许人物在画幅内小幅位移。`
      }
      return '1.3 段照原图如实描述整体姿态、身体重心、四肢角度、手部动作、视线方向；不写「取自参考图」。'
  }
}

/* ============================================================ 人物分支：公共段（按来源派生） */

/** 这张参考图「取什么」的逐部位清单。 */
const TAKEN_ITEMS: Record<PartId, string> = {
  face: '脸型与五官形状、骨相与下颌线、肤色与皮肤质感、发际线与可辨识的痣疤等特征',
  body: '身材比例与体态',
  clothing: '款式、颜色、面料、图案、领型与下摆',
  pose: '整体姿态、身体重心、四肢角度与手部动作',
}

/** 逐张参考图列「取自 / 不取自」。 */
function takeBlocks(plan: readonly ReferencePlanEntry[]): string[] {
  const out: string[] = []
  for (const entry of plan) {
    out.push(`取自${refName(entry.index)}：`)
    for (const part of entry.parts) out.push(`· ${PART_SPECS[part].noun}：${TAKEN_ITEMS[part]}。`)
    const missing: string[] = []
    if (!entry.parts.includes('face')) missing.push('脸')
    if (!entry.parts.includes('body')) missing.push('体型')
    if (!entry.parts.includes('pose')) missing.push('姿态')
    if (!entry.parts.includes('clothing')) missing.push('服装')
    const person = missing.length > 0 ? `图中人物的${missing.join('、')}、神情与妆容` : ''
    out.push(`不取自${refName(entry.index)}：${person === '' ? '' : `${person}；`}图中的背景、道具、光线、色调、镜头与构图。`)
  }
  return out
}

/**
 * 6 段「必须保留」里的第 ④ 条：体型 / 姿态现在由什么决定。
 * 脸 = 参考图 时一定要带上这一条，避免「必须保留原图体型与姿势」和换身材/换姿势打架。
 */
function bodyPoseClause(options: ReverseOptions, plan: readonly ReferencePlanEntry[]): string {
  const body = partOf(options, 'body')
  const pose = partOf(options, 'pose')
  const clauses: string[] = []
  if (body.source === 'reference') clauses.push(`体型取自${refName(referenceIndexOf(plan, 'body'))}`)
  else if (body.source === 'text') clauses.push('体型按 1.2 段用户描述')
  if (pose.source === 'reference') clauses.push(`姿态与肢体关系取自${refName(referenceIndexOf(plan, 'pose'))}`)
  else if (pose.source === 'text') clauses.push('姿态与肢体关系按 1.2 段用户描述')
  if (clauses.length === 0) return '④ 原图的体型与姿势'
  if (body.source === 'original') clauses.unshift('原图的体型')
  if (pose.source === 'original') clauses.push('原图的姿势')
  return `④ ${clauses.join('；')}`
}

/** 6 段「必须保留」清单（仅在脸=参考图 时由身份锁块调用）。 */
function identityKeeps(options: ReverseOptions, plan: readonly ReferencePlanEntry[]): string {
  const pose = partOf(options, 'pose')
  const clothing = partOf(options, 'clothing')
  const faceRef = refName(referenceIndexOf(plan, 'face'))
  const items: string[] = [`① 面部 100% 取自${faceRef}，不得二次创作五官`]
  if (pose.source === 'original') items.push('② 原图的构图、机位、景别、光源方向与色温')
  else items.push('② 原图的机位高度、景别与光源方向（为呈现姿态允许小幅取景调整）')
  if (clothing.source === 'reference') {
    items.push('③ 原图的背景与道具（**服装不在此列**，按 1.4 段执行，不要写「服装按原图」）')
  } else if (clothing.source === 'text') {
    items.push('③ 原图的背景与道具（服装按 1.4 段用户描述，不写「服装按原图」）')
  } else {
    items.push('③ 原图的服装款式、背景与道具')
  }
  items.push(bodyPoseClause(options, plan))
  return `必须保留：${items.join('；')}。`
}

/**
 * 让步表：只由「哪些部位不是原图」推导（旧 A1/A2/A3/C2/C3 写死的让步句全部删除）。
 * @returns 一行「让步：…」；没有可让步的项时返回空串。
 */
function concessionLine(options: ReverseOptions, plan: readonly ReferencePlanEntry[]): string {
  const face = partOf(options, 'face')
  const body = partOf(options, 'body')
  const clothing = partOf(options, 'clothing')
  const pose = partOf(options, 'pose')
  const clauses: string[] = []
  if (clothing.source === 'reference') {
    const ref = refName(referenceIndexOf(plan, 'clothing'))
    clauses.push(`服装按${ref} 的款式、面料与配色执行`)
    if (body.source === 'reference' || body.source === 'text') clauses.push('服装的合身度与褶皱可随新身形自然变化')
    else if (pose.source === 'original') clauses.push('在原图不变的身材与姿势下，服装的合身度与褶皱可自然贴合原图姿势；不得为了展示服装改动姿势、体型、构图或光线')
  } else if (body.source !== 'original') {
    clauses.push('服装合身度与褶皱可随新身形自然变化')
  }
  if (pose.source === 'reference') {
    clauses.push(`构图位置可让步（允许人物在画幅内小幅移动），姿态按${refName(referenceIndexOf(plan, 'pose'))} 不让步；光效可让步（允许为照亮姿态小幅调整灯位与光比）`)
  } else if (pose.source === 'text') {
    clauses.push('构图位置可让步（允许人物在画幅内小幅移动），姿态按用户描述不让步；光效可让步（允许为照亮姿态小幅调整灯位与光比）')
  } else if (pose.source === 'original' && body.source === 'original' && clothing.source === 'original' && face.source === 'original') {
    // 四项全原图：没有可让步的项。
    return ''
  }
  if (face.source === 'reference') clauses.push('妆感与皮肤质感可让步，脸不让步')
  else if (face.source === 'text') clauses.push('脸的妆感与皮肤质感可让步，五官按用户文字为准、不让步')
  else clauses.push('脸不让步')
  return `让步：${clauses.join('；')}。`
}

/* ============================================================ 人物分支：L2 主体 */

function renderPersonL2(options: ReverseOptions, plan: readonly ReferencePlanEntry[]): string[] {
  const lines: string[] = []
  lines.push('【任务类型 · 人物改图】按下面的逐部位来源表写 0–6 六段；来源表没点到的画面内容按原图写。1 段按「1.1 身份 / 1.2 身形 / 1.3 站位与视线 / 1.4 服装 / 1.5 神情与道具」组织。')
  lines.push('逐部位来源表（每个部位只能按它标明的来源写）：')
  for (const part of PART_IDS) lines.push(`· ${PART_SPECS[part].noun} = ${sourceMark(part, options, plan)}`)
  lines.push('')
  lines.push('按来源表逐项执行：')
  for (const part of PART_IDS) {
    const option = partOf(options, part)
    const index = option.source === 'reference' ? referenceIndexOf(plan, part) : undefined
    lines.push(`· ${PART_SPECS[part].noun}（${sourceLabel(part, option.source, index)}）：${partInstruction(part, options, plan)}`)
  }

  if (plan.length > 0) {
    lines.push('')
    lines.push(...takeBlocks(plan))
    const clothing = partOf(options, 'clothing')
    if (clothing.source === 'reference') {
      lines.push(`原图的服装不再保留：一律按 1.4 段取自${refName(referenceIndexOf(plan, 'clothing'))}，不要写「服装按原图」。`)
    }
  }

  const face = partOf(options, 'face')
  const concession = concessionLine(options, plan)
  if (face.source === 'reference') {
    lines.push('')
    lines.push('6 段必须追加（3–4 条身份锁 + 让步表）：')
    lines.push(`· ${identityKeeps(options, plan)}`)
    lines.push(`· ${A1_FORBID}`)
    lines.push(`· ${PRIORITY}`)
    lines.push(`· 6.4 写一致性验收：${ACCEPTANCE}`)
    if (concession !== '') lines.push(`· ${concession}`)
  } else if (concession !== '') {
    lines.push('')
    lines.push('6 段必须追加（让步表）：')
    lines.push(`· ${concession}`)
  }

  lines.push('')
  lines.push(GPT_STYLE_BLOCK)

  const nsfw = options.nsfw === 'mild' ? NSFW_LIGHT_BLOCK : options.nsfw === 'moderate' ? NSFW_MODERATE_BLOCK : ''
  if (nsfw !== '') {
    lines.push('')
    lines.push(nsfw)
  }
  return lines
}

/* ============================================================ 非人物分支：L2 主体 */

function renderOtherL2(options: ReverseOptions): string[] {
  const lines: string[] = []
  lines.push('【任务类型 · 画面复刻（非人物）】主体不是人物：按原图如实描述全部六段，不做人物替换，不写「参考图 N」这类归属句，不需要贴参考图。')
  const modify = options.modifyText.trim()
  if (modify === '') {
    lines.push('· 本次没有修改要求：纯复刻，全部按原图写。')
  } else {
    lines.push(`【修改要求】只把下列修改写进对应段落；没提到的方面一律照原图：${sentence(modify)}`)
    lines.push('· 风格改动写进第 2 段（及其对影调的影响进第 5 段），背景写进第 4 段，色调写进第 5 段，其余照原图。')
  }
  lines.push('')
  lines.push(GPT_STYLE_BLOCK)
  return lines
}

/* ============================================================ L2 渲染入口 */

/**
 * 渲染 L2「变更指令」（不含分层标记，`layers.ts` 负责加标记与预算）。
 * @param options - 用户当前参数（新模型）。
 */
export function renderL2(options: ReverseOptions): string {
  const lines = isPerson(options)
    ? renderPersonL2(options, planReferences(options))
    : renderOtherL2(options)
  return lines.filter((line, index, all) => line !== '' || (index > 0 && all[index - 1] !== '')).join('\n')
}

/** 兼容旧名字（自检按它直接拿 L2 正文）。 */
export function instructionsOf(options: ReverseOptions): string {
  return renderL2(options)
}

/** 分工表里每张图的「取自哪些部位」的总述（断言 / 排查用；L2 已逐张列清单）。 */
export function planPartSummary(plan: readonly ReferencePlanEntry[]): string[] {
  return plan.map((entry) => `参考图 ${entry.index} = ${referenceEntryLabel(entry)}（${entry.parts.map((id) => PART_SPECS[id].noun).join('、')}）`)
}

/** 一份部位来源的简表（断言 / 排查用，不直接进 system）。 */
export function partsSummary(options: ReverseOptions): string {
  if (!isPerson(options)) return '非人物'
  const plan = planReferences(options)
  return PART_IDS.map((id) => `${PART_SPECS[id].noun}=${sourceMark(id, options, plan)}`).join('，')
}
