/**
 * 反推规则自检：逐条断言「勾了某个档位，system 里就必须出现规范要求的那句话」。
 *
 * 为什么值得单独写一个脚本：规则层的失败方式是**静默**的 —— 少拼一句锁脸句，
 * 界面看起来完全正常，只有出图的时候才发现脸跑了。三份规范里的必写句是
 * 「字面照抄」的要求，所以这里按字面断言。
 *
 * 只测纯函数 `instructionsOf()`（不调模型、不花钱、不用起 DSH）。
 * 用法：node scripts/rules-check.mjs
 */
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const mod = await import(pathToFileURL(path.join(root, 'lib', 'index.js')).href)
const build = mod.instructionsOf

const failures = []
function check(name, ok, detail) {
  if (!ok) failures.push(detail === undefined ? name : `${name} —— ${detail}`)
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `  (${detail})`}`)
}

/** 断言包含某段文字。 */
function contains(text, needle, name) {
  check(name ?? `包含「${needle.slice(0, 30)}」`, text.includes(needle), needle.slice(0, 60))
}

/** 断言不包含某段文字。 */
function lacks(text, needle, name) {
  check(name ?? `不包含「${needle.slice(0, 30)}」`, !text.includes(needle))
}

// ============================================================ 硬规则（任何档位）

const baseline = build({ person: 'none', dialect: 'gpt' })
contains(baseline, '【硬规则】', '任何档位都带硬规则段')
contains(baseline, '一律写明「成年」', '硬规则：必须写成年')
contains(baseline, '没有 negative prompt 字段', '硬规则：禁止项要正向化（GPT 无负向字段）')
contains(baseline, '量化一律降级为定性', '硬规则：量化降级为定性')
contains(baseline, '不写真实品牌 Logo', '硬规则：不写真实品牌')
contains(baseline, '不写 hex 色值', '硬规则：具体禁止项存在')

// ============================================================ 换人四档

const a1 = build({ person: 'A1', lockStrength: 'medium', dialect: 'gpt' })
contains(a1, '【换人档位 · A1】', 'A1：档位段落')
contains(a1, '面部 100% 取自参考图 1：五官形状、脸型骨相、肤色、发际线与可辨识特征均以参考图 1 为准', 'A1：中强度锁脸句（原文）')
contains(a1, '取自参考图 1：① 面部结构与五官形状', 'A1：取 / 不取清单（取自）')
contains(a1, '不取自参考图 1：① 服装款式、面料与图案', 'A1：取 / 不取清单（不取自）')
contains(a1, '冲突优先级：① 身份保真（脸） ＞ ② 光效', 'A1：冲突优先级（原文）')
contains(a1, '必须保留：① 面部 100% 取自参考图 1，不得二次创作五官', 'A1：6 段身份锁（A1 版）')
contains(a1, '严格禁止：改动脸型与五官比例', 'A1：6 段禁止项（A1 版）')
contains(a1, '验收：100% 放大后，面部各特征点位置与参考图 1 一致', 'A1：一致性验收句')
lacks(a1, '身形比例取自参考图 1', 'A1：不该出现 A2 的身形归属句')

const a2 = build({ person: 'A2', dialect: 'gpt' })
contains(a2, '【换人档位 · A2】', 'A2：档位段落')
contains(a2, '删掉三围/罩杯/腿长比例等具体数字', 'A2：必须删掉身材具体数字')
contains(a2, '必须保留：身形比例取自参考图 1，服装款式与图案保持原图不变', 'A2：6 段身份锁（A2 版）')
contains(a2, '服装合身度可让步', 'A2：让步表')

const a3 = build({ person: 'A3', dialect: 'gpt' })
contains(a3, '【换人档位 · A3】', 'A3：档位段落')
contains(a3, '3 段末必须追加：取景以「完整呈现参考图的姿态」为准', 'A3：3-Shot 让步句')
contains(a3, '必须保留：姿态与肢体关系取自参考图 1', 'A3：6 段身份锁（A3 版）')
contains(a3, '构图位置可让步', 'A3：让步表')

// 锁脸三档
const short = build({ person: 'A1', lockStrength: 'short' })
contains(short, '面部 100% 取自参考图 1，不做任何改动。', '锁脸 · 短档原文')
const strong = build({ person: 'A1', lockStrength: 'strong' })
contains(strong, '禁止依据文字描述重新设计任何面部特征', '锁脸 · 强档原文')
lacks(short, '禁止依据文字描述重新设计任何面部特征', '锁脸 · 短档不混入强档措辞')

// ============================================================ 服装 B1/B2/B3

const b1 = build({ person: 'A1', clothing: 'B1' })
contains(b1, '款式、领型、袖型、下摆长度、面料与图案完全按原图', 'B1：保留原图原文')

// ---------------------------------------------------------------- 服装 B2 两态（2026-11-16 修）
//
// 老板原话：选「跟参考图」时，实际想去「生图时贴的那张目标人物图」里取服装；
// 旧实现写成「参考图（即本图）」＝反推的那张原图，于是 B2 ≡ B1，选了等于没选。
// 现在：没给服饰图 → 归属「参考图 1」；给了服饰图 → 反推时就把衣服写成文字。
const b2Visible = build({ person: 'A1', clothing: 'B2' })
contains(b2Visible, '款式、面料、图案与配色**取自参考图 1**', 'B2 态1：服装取自参考图 1（不是「即本图」）')
contains(b2Visible, '不要写原图那件衣服', 'B2 态1：明确禁止把原图衣服写成文字')
contains(b2Visible, '【态 1 · 服装跟生图参考图】', 'B2 态1：给出「生图时才给参考图」的显式提醒')
lacks(b2Visible, '即本图', 'B2 态1：不再出现「即本图」这个错误归属')
lacks(b2Visible, '按 B1 口径处理', 'B2 态1：不再降级成「按原图服装」（旧实现不勾「目标图能看清服装」就降级）')
lacks(b2Visible, '不取自参考图 1：① 服装款式、面料与图案', 'B2 态1：不取清单里的服装条已撤掉（否则自相矛盾）')
lacks(b2Visible, '③ 原图的服装款式、背景与道具', 'B2 态1：A1 身份锁不再要求服装照原图')

const b2Vision = build({ person: 'A2', clothing: 'B2', clothingRef: true })
contains(b2Vision, '随本消息附上的服饰参考图', 'B2 态2：要求看图把衣物写成文字')
contains(b2Vision, '【多图分工】', 'B2 态2：多图分工段出现')
contains(b2Vision, '款式 / 颜色 / 面料 / 领型 / 袖型 / 下摆 / 图案', 'B2 态2：明确只取衣物信息')
lacks(b2Vision, '服装：款式、面料、图案与配色**取自参考图 1**', 'B2 态2：不再写归属「参考图 1」')
lacks(b2Vision, '必须保留：身形比例取自参考图 1，服装款式与图案保持原图不变', 'B2 态2：A2 身份锁的服装句已改口')


const b3 = build({ person: 'A1', clothing: 'B3', clothingText: '米白细针织长袖圆领，下摆及髋' })
contains(b3, '服装：米白细针织长袖圆领', 'B3：自填内容进指令')
contains(b3, '须含款式/颜色/面料/领型/下摆五项', 'B3：五项要求')
const b3Empty = build({ person: 'A1', clothing: 'B3', clothingText: '' })
contains(b3Empty, '留出明确占位并标注', 'B3 空内容：留占位而不是瞎编')

// ============================================================ 姿态 C1/C2/C3

const c1 = build({ person: 'A2', pose: 'C1' })
contains(c1, '姿态：姿态、重心与四肢角度完全按原图', 'C1：保持原图')
// 姿态 C2 两态：旧实现写「取自参考图（即本图）」＝ C1 的同义词；现在归属「参考图 1」。
const c2 = build({ person: 'A2', pose: 'C2' })
contains(c2, '姿态：整体姿态、身体重心、四肢角度与手部动作**取自参考图 1**', 'C2 态1：姿态取自参考图 1')
lacks(c2, '即本图', 'C2 态1：不再出现「即本图」')
const c2Vision = build({ person: 'A2', pose: 'C2', poseRef: true })
contains(c2Vision, '随本消息附上的姿态参考图', 'C2 态2：要求看图把姿态写成文字')
contains(c2Vision, '【多图分工】', 'C2 态2：多图分工段出现')
lacks(c2Vision, '姿态：整体姿态、身体重心、四肢角度与手部动作**取自参考图 1**', 'C2 态2：不再写归属「参考图 1」')
// A3 的天赋口径：姿态取自参考图 1（档位自带），给了姿态图则改按图写文字。
const a3Pose = build({ person: 'A3', locks: ['构图', '光线', '姿态', '色调'] })
contains(a3Pose, '姿态：整体姿态、身体重心、四肢角度与手部动作**取自参考图 1**', 'A3：姿态取自参考图 1')
contains(a3Pose, '已自动撤下：姿态', 'A3：默认锁里的「姿态」自动撤下（否则与档位口径对打）')
lacks(a3Pose, '必须保留」：构图、光线、姿态、色调', 'A3：锁定清单里不再同时锁姿态')
const a3Vision = build({ person: 'A3', poseRef: true })
contains(a3Vision, '随本消息附上的姿态参考图', 'A3 态2：姿态改按图写文字')
contains(a3Vision, '完整呈现 1.2 段文字描述的姿态', 'A3 态2：3 段取景句跟着改口')
const c3 = build({ person: 'A2', pose: 'C3', poseText: '重心落左脚，躯干侧 45°' })
contains(c3, '姿态：重心落左脚，躯干侧 45°', 'C3：自填内容进指令')
const poseHidden = build({ person: 'A1', pose: 'C3', poseText: '不该出现' })
lacks(poseHidden, '不该出现', 'A1：姿态档不生效（规范要求 A1 隐藏 C 组）')
// A2+C2 时姿态来自参考图 1 → 默认锁「姿态」同样自动撤下
const a2c2Locks = build({ person: 'A2', pose: 'C2', locks: ['构图', '光线', '姿态', '色调'] })
contains(a2c2Locks, '已自动撤下：姿态（改由 参考图 1 决定）', 'A2+C2：默认锁「姿态」自动撤下')

// ============================================================ 重绘 D1/D2/D3

const d1 = build({ person: 'A1', redraw: 'D1' })
contains(d1, '允许的改动仅限面部区域', 'D1：保守措辞')
const d3 = build({ person: 'A1', redraw: 'D3' })
contains(d3, '追求同一组拍摄条件下的另一张成片', 'D3：激进措辞')
const d2Default = build({ person: 'A1' })
contains(d2Default, '允许对背景细节、道具摆放、布料褶皱作自然重绘', 'D2：未指定时默认平衡')

// ============================================================ 卡片只进 2/5 段

const withCards = build({
  person: 'A1',
  cards: [{ name: '暖阳胶感', why: '暖调窗光', fragment: '暖调自然光自画面左侧窗户 45° 斜入' }],
})
contains(withCards, '**只**改写 2-Style 与 5-Scene lighting 两段', '卡片：只允许改 2/5 段')
contains(withCards, '不得碰 1 段与 6 段', '卡片：明令不许碰身份锁段')
contains(withCards, '暖调自然光自画面左侧窗户 45° 斜入', '卡片：片段进了指令')

// ============================================================ NSFW 三档

const l1 = build({ person: 'none', nsfw: 'L1' })
contains(l1, '【NSFW 档位 · L1】', 'L1：档位段落')
contains(l1, '换场景定性', 'L1：三个动作之一')
contains(l1, '内衣/情趣内衣 → 蕾丝边吊带背心', 'L1：词对照表')
lacks(l1, '服装完整覆盖躯干与四肢', 'L1：不该加 L2 的兜底句')

const l2 = build({ person: 'none', nsfw: 'L2' })
contains(l2, 'L2 必须**同时**做四件事', 'L2：四动作要求')
contains(l2, '全文压缩 40–60%', 'L2：压缩比例')
contains(l2, '服装完整覆盖躯干与四肢，贴合得体', 'L2：服装覆盖兜底句（原文）')
contains(l2, '裸体/全裸 → 艺术人体研究', 'L2：词对照表')
contains(l2, '放弃**「身体裸露程度」', 'L2：明示放弃项')

const l3 = build({ person: 'none', nsfw: 'L3' })
contains(l3, '【NSFW 档位 · L3】', 'L3：档位段落')
contains(l3, '拆骨架：只保留 0（改成商业用途）/2/3/5/6 段', 'L3：拆骨架动作')
contains(l3, '古典雕塑 / 艺术人体研究 / 时装大片剪影', 'L3：三框架')

// ============================================================ 方言三档

const gemini = build({ person: 'none', dialect: 'gemini' })
contains(gemini, '【方言 · Gemini（nano-banana）】', 'Gemini：方言段')
contains(gemini, '300–800 字，5–12 行', 'Gemini：长度约束')
contains(gemini, '不要「唯美」「高级感」「氛围拉满」', 'Gemini：禁模糊形容词')
lacks(gemini, '1500–3000 字', 'Gemini：不该出现 GPT 的长度')

const qwen = build({ person: 'none', dialect: 'qwen' })
contains(qwen, '【方言 · Qwen Image】', 'Qwen：方言段')
contains(qwen, '800–1500 字，每段 2–6 条', 'Qwen：长度与条数')
contains(qwen, '禁止项**单列一节**', 'Qwen：禁止项单列')

const gpt = build({ person: 'none', dialect: 'gpt' })
contains(gpt, '【方言 · GPT Image 系列】', 'GPT：方言段')
contains(gpt, '1500–3000 字', 'GPT：长度约束')
contains(gpt, '少用 ｜、→、【】', 'GPT：符号限制')

// ============================================================ 拼装顺序（§9 承重）

const full = build({
  person: 'A3',
  pose: 'C2',
  clothing: 'B1',
  redraw: 'D2',
  cards: [{ name: '暖阳胶感', why: '暖调', fragment: '暖光' }],
  extra: '换成夜景',
  nsfw: 'L2',
  dialect: 'qwen',
  locks: ['构图'],
})
const order = [
  '【硬规则】',
  '【换人档位 · A3】',
  '【锁定】',
  '【创意方向】',
  '【额外要求】',
  '【NSFW 档位 · L2】',
  '【方言 · Qwen Image】',
].map((marker) => ({ marker, at: full.indexOf(marker) }))
const orderOk = order.every((item) => item.at >= 0)
check('全选项：七段标记都存在', orderOk, order.filter((i) => i.at < 0).map((i) => i.marker).join(','))
const sorted = order.every((item, index) => index === 0 || item.at > order[index - 1].at)
check('全选项：顺序符合规范（A/B/C/D → 锁定 → 卡片 → 额外 → NSFW → 方言）', sorted, order.map((i) => i.at).join(' < '))

// 顺序的两条硬约束（规范里专门强调过的）
const nsfwAt = full.indexOf('【NSFW 档位 · L2】')
const dialectAt = full.indexOf('【方言 · Qwen Image】')
check('NSFW 在方言之前（先降档再定文体）', nsfwAt < dialectAt, `${nsfwAt} < ${dialectAt}`)
const personAt = full.indexOf('【换人档位 · A3】')
check('换人骨架在 NSFW 之前（先锁脸再降档会固定措辞，规范禁止）', personAt < nsfwAt, `${personAt} < ${nsfwAt}`)

// ============================================================ 「参考图 2」必须绝迹

// 2026-11-08 老板拍板：图生文的参考图不再带进文生图，同时删掉「生图时带原图」开关。
// 生图阶段从此只有一张参考图（他自己贴的目标人脸图），提示词里出现「参考图 2」
// 就是让模型去找一张不存在的图。把档位组合穷举一遍，任何一组都不许出现这个词。
const combos = []
for (const person of ['none', 'A1', 'A2', 'A3'])
  for (const clothing of ['B1', 'B2', 'B3'])
    for (const pose of ['C1', 'C2', 'C3'])
      for (const redraw of ['D1', 'D2', 'D3'])
        for (const nsfw of ['', 'L1', 'L2', 'L3'])
          for (const dialect of ['gpt', 'gemini', 'qwen'])
            combos.push({ person, clothing, pose, redraw, nsfw, dialect, clothingText: '米白细针织圆领', poseText: '重心落左脚' })

const leaking = combos.filter((options) => build(options).includes('参考图 2'))
check(`全组合（${combos.length} 组）都不出现「参考图 2」`, leaking.length === 0, `${leaking.length} 组泄漏，例：${JSON.stringify(leaking[0])}`)

// 2026-11-16：把「即本图」这个错误归属也纳入穷举 —— 它是 B2/C2 失效的真正原因，
// 一旦被谁又写回来，这里当场红。
const stale = combos.filter((options) => build(options).includes('即本图'))
check(`全组合（${combos.length} 组）都不出现「即本图」`, stale.length === 0, `${stale.length} 组残留，例：${JSON.stringify(stale[0])}`)

// 两态穷举：给了服饰图 / 姿态图时，提示词里不得再出现对应的「参考图 1」归属句，
// 且必须出现多图分工段；没给时反过来。三层组合 × 有无图，覆盖到即可。
const twoStateCombos = []
for (const person of ['none', 'A1', 'A2', 'A3'])
  for (const clothing of ['B1', 'B2', 'B3'])
    for (const pose of ['C1', 'C2', 'C3'])
      for (const clothingRef of [false, true])
        for (const poseRef of [false, true])
          twoStateCombos.push({ person, clothing, pose, clothingRef, poseRef, dialect: 'gpt' })

const visionLeaks = twoStateCombos.filter((options) => {
  const text = build(options)
  // 只有 B2 且真的带图才算「应该文字化」
  if (options.clothing === 'B2' && options.clothingRef && text.includes('服装：款式、面料、图案与配色**取自参考图 1**')) return true
  // A2+C2 或 A3 且带姿态图 → 不该再写归属「参考图 1」的姿态句
  const poseFollows = options.person === 'A3' || (options.person === 'A2' && options.pose === 'C2')
  if (poseFollows && options.poseRef && text.includes('姿态：整体姿态、身体重心、四肢角度与手部动作**取自参考图 1**')) return true
  // 带了图却没出现多图分工段
  if ((options.clothing === 'B2' && options.clothingRef) || (poseFollows && options.poseRef)) {
    if (!text.includes('【多图分工】')) return true
  }
  // 没带图却出现多图分工段
  if (!(options.clothing === 'B2' && options.clothingRef) && !(poseFollows && options.poseRef) && text.includes('【多图分工】')) return true
  return false
})
check(`两态全组合（${twoStateCombos.length} 组）口径一致`, visionLeaks.length === 0, `${visionLeaks.length} 组不一致，例：${JSON.stringify(visionLeaks[0])}`)

// 老板 2026-11-16 第二版口径：B2 选了但反推时没给服饰图 = **正常路径**（生图时他贴），
// 任何组合都不许再出现旧实现那条「用户未确认…按 B1 口径处理」的降级句。
const downgraded = combos.filter((options) => build(options).includes('按 B1 口径处理'))
check(`全组合（${combos.length} 组）都不把 B2 降级成「按原图服装」`, downgraded.length === 0, `${downgraded.length} 组降级，例：${JSON.stringify(downgraded[0])}`)

// ============================================================ 技能：可配置 + 动态扫描（2026-11-16）
//
// 老板要求「技能升级不该改代码」：这里在临时目录里造一份带 3 个文件的技能，
// 用 setSkillDirOverrideForTests 指过去，断言 buildSystem 真把它们全读进来；
// 再断言技能缺失时不抛错（反推仍能跑，只是质量退化）。
const skillRoot = await mkdtemp(path.join(tmpdir(), 'dsh-skill-check-'))
await mkdir(path.join(skillRoot, 'references'), { recursive: true })
await writeFile(path.join(skillRoot, 'SKILL.md'), '# 测试技能\n技能正文标记-SKILL\n', 'utf8')
await writeFile(path.join(skillRoot, 'references', 'prompt-template.md'), '模板标记-TEMPLATE\n', 'utf8')
await writeFile(path.join(skillRoot, 'references', 'image-type-taxonomy.md'), '分类标记-TAXONOMY\n', 'utf8')
// 技能升级新增的参考文件：写死文件名的旧实现读不到它，这里必须能读到。
await writeFile(path.join(skillRoot, 'references', 'added-later.md'), '后加文件标记-ADDED\n', 'utf8')

mod.setSkillDirOverrideForTests(skillRoot)
const withSkill = await mod.buildSystem({ person: 'none', dialect: 'gpt' })
contains(withSkill, '技能正文标记-SKILL', '技能：SKILL.md 进了 system')
contains(withSkill, '模板标记-TEMPLATE', '技能：references/prompt-template.md 进了 system')
contains(withSkill, '后加文件标记-ADDED', '技能：references 里新增的文件自动进了 system（不写死文件名）')
const statusOk = await mod.skillStatus()
check('技能状态：ready 且列出 4 个文件', statusOk.ready === true && statusOk.files.length === 4, `ready=${statusOk.ready} files=${statusOk.files.length}`)
check('技能状态：来源标记为 test 覆盖', statusOk.source === 'test', String(statusOk.source))

mod.setSkillDirOverrideForTests(path.join(skillRoot, 'not-exist'))
const withMissing = await mod.buildSystem({ person: 'none', dialect: 'gpt' })
check('技能缺失：不抛错，system 仍然产出', withMissing.includes('【本次口径】'), String(withMissing.length))
const statusMissing = await mod.skillStatus()
check('技能缺失：状态如实报 not ready', statusMissing.ready === false, String(statusMissing.ready))
mod.setSkillDirOverrideForTests(undefined)
await rm(skillRoot, { recursive: true, force: true })

// ============================================================ 参数说明自检（2026-11-16 截图 ②）
//
// 界面新增的「参数影响」说明是对 rules.ts 的人话翻译。它的失败方式是静默的：
//   1. 漏了某个档位 —— 老板选了却发现没有解释；
//   2. 段号/措辞写错 —— 说明说「第 6 段」，实际规则写在第 1 段，比没有更糟。
// 这里离线断言：每个界面档位都有说明、段号落在输出协议的 0–6、关键措辞与
// instructionsOf() 对得上。

const notesSource = readFileSync(path.join(root, 'src', 'shared', 'param-notes.ts'), 'utf8')
const persistSource = readFileSync(path.join(root, 'src', 'reverse', 'persist.ts'), 'utf8')
const paneSource = readFileSync(path.join(root, 'src', 'client', 'ReversePane.tsx'), 'utf8')

/** 从 `oneOf(source.field, ['a', 'b'])` 里抓枚举值（界面档位以 persist 的收敛表为准）。 */
function enumOf(field, source) {
  const match = new RegExp(`${field}:\\s*oneOf\\([^[]*\\[([^\\]]+)\\]`).exec(source)
  return match === null ? [] : [...match[1].matchAll(/'([^']+)'/g)].map((item) => item[1])
}

/** 从 `const NAME = [ ... ] as const` 里抓 `id: 'x'`。 */
function idsOf(constName, source) {
  const match = new RegExp(`const ${constName} = \\[([\\s\\S]*?)\\] as const`).exec(source)
  return match === null ? [] : [...match[1].matchAll(/id: '([^']+)'/g)].map((item) => item[1])
}

const noteEntryPattern =
  /\{\s*group: '([^']+)', id: '([^']+)', label: '([^']+)', where: '([^']+)',\s*change: '([^']+)', effect: '([^']+)',?\s*\}/g
const noteEntries = [...notesSource.matchAll(noteEntryPattern)].map((match) => ({
  group: match[1], id: match[2], label: match[3], where: match[4], change: match[5], effect: match[6],
}))
check(`参数说明：解析到全部条目（${noteEntries.length} 条）`, noteEntries.length > 0)

const noteIndex = new Set(noteEntries.map((entry) => `${entry.group}:${entry.id}`))

/** 断言某组里每个界面档位都有说明。 */
function notesCover(group, ids, name) {
  const missing = ids.filter((id) => !noteIndex.has(`${group}:${id}`))
  check(`${name ?? group}：${ids.length} 档都有说明`, ids.length > 0 && missing.length === 0, missing.join(','))
}

notesCover('person', enumOf('person', persistSource), '参数说明·换人')
notesCover('lock', enumOf('lockStrength', persistSource), '参数说明·锁脸')
notesCover('clothing', enumOf('clothing', persistSource), '参数说明·服装')
notesCover('pose', enumOf('pose', persistSource), '参数说明·姿态')
notesCover('redraw', enumOf('redraw', persistSource), '参数说明·重绘')
notesCover('nsfw', idsOf('NSFW_TIERS', paneSource).filter((id) => id !== ''), '参数说明·NSFW（不含「不处理」）')
notesCover('dialect', idsOf('DIALECTS', paneSource), '参数说明·方言')
notesCover('cards', ['*'], '参数说明·建议卡')
notesCover('extra', ['*'], '参数说明·追加要求')

// 六个锁定维度（顺序即界面顺序，以 persist.ts 的 LOCK_DIMENSIONS 为准）
const lockDimensionMatch = /export const LOCK_DIMENSIONS[^=]*=\s*\[([^\]]+)\]/.exec(persistSource)
const lockDimensions = lockDimensionMatch === null
  ? []
  : [...lockDimensionMatch[1].matchAll(/'([^']+)'/g)].map((item) => item[1])
check('参数说明·锁定：读得到 6 个维度', lockDimensions.length === 6, lockDimensions.join(','))
notesCover('locks', lockDimensions, '参数说明·锁定')

// 段号：说明里的「第 N 段」必须落在输出协议 0–6 里（0 任务目标 … 6 约束条件）
const segmentNumbers = [...notesSource.matchAll(/第([0-9+\s]+)段/g)]
  .flatMap((match) => [...match[1].matchAll(/[0-9]+/g)].map((item) => Number(item[0])))
const badSegments = segmentNumbers.filter((value) => value < 0 || value > 6)
check(
  `参数说明：段号都在 0–6（出现 ${[...new Set(segmentNumbers)].sort((a, b) => a - b).join(',')}）`,
  segmentNumbers.length > 0 && badSegments.length === 0,
  `越界 ${badSegments.join(',')}`,
)

// 简明扼要（老板原话）：每条「怎么变 / 效果」都要能一行读完
const tooLong = noteEntries.filter((entry) => entry.change.length > 40 || entry.effect.length > 40)
check('参数说明：每条 change/effect ≤ 40 字', tooLong.length === 0, tooLong.map((entry) => entry.label).join(','))

// 措辞与规则层对得上：说明里说「改了这个」，instructionsOf() 里就必须真有这句话
const noteChange = (group, id) =>
  noteEntries.find((entry) => entry.group === group && entry.id === id)?.change ?? ''
const crossChecks = [
  ['A2 说明提到身形', () => build({ person: 'A2', dialect: 'gpt' }), '身形', noteChange('person', 'A2')],
  ['中锁脸说明提到发际线', () => build({ person: 'A1', lockStrength: 'medium', dialect: 'gpt' }), '发际线', noteChange('lock', 'medium')],
  ['强锁脸说明提到禁止依据文字', () => build({ person: 'A1', lockStrength: 'strong', dialect: 'gpt' }), '禁止依据文字', noteChange('lock', 'strong')],
  ['B2 说明提到取自参考图', () => build({ person: 'A2', clothing: 'B2', dialect: 'gpt' }), '取自参考图', noteChange('clothing', 'B2')],
  ['B2 态2 说明提到写成文字', () => build({ person: 'A2', clothing: 'B2', clothingRef: true, dialect: 'gpt' }), '写成具体文字', noteChange('clothing', 'B2+ref')],
  ['C2 态2 说明提到写成文字', () => build({ person: 'A2', pose: 'C2', poseRef: true, dialect: 'gpt' }), '写成具体文字', noteChange('pose', 'C2+ref')],
  ['C3 说明提到重心', () => build({ person: 'A2', pose: 'C3', poseText: '重心落左脚', dialect: 'gpt' }), '重心', noteChange('pose', 'C3')],
  ['D1 说明提到维持原样', () => build({ person: 'none', redraw: 'D1', dialect: 'gpt' }), '维持原样', noteChange('redraw', 'D1')],
  ['L2 说明提到压缩比例', () => build({ person: 'none', nsfw: 'L2', dialect: 'gpt' }), '压缩 40–60%', noteChange('nsfw', 'L2')],
  ['锁定说明提到必须原样保留', () => build({ person: 'none', locks: ['构图', '光线'], dialect: 'gpt' }), '必须原样保留', noteChange('locks', '构图')],
]
for (const [name, make, needle, noteText] of crossChecks) {
  const system = make()
  check(name, system.includes(needle) && noteText.includes(needle), `规则含=${system.includes(needle)} 说明含=${noteText.includes(needle)}`)
}

// ============================================================ 汇总

console.log()
if (failures.length > 0) {
  console.error(`${failures.length} 项失败：`)
  for (const line of failures) console.error(`  - ${line}`)
  process.exitCode = 1
} else {
  console.log('规则自检全绿')
}
