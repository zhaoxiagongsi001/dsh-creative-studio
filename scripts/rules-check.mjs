/**
 * 反推规则自检：从「两态字面断言」改成「Δ + 分层 + 单一事实源」三组断言。
 *
 * ## 为什么重写而不是打补丁
 *
 * 旧脚本有 400 行、约 200 条断言，测的是「勾了什么 → system 里必须有哪句话」。
 * 它全绿的时候 system 可能已经变形了（技能升级多一段、分层被调换、预算超了），
 * 因为字面断言只认识它写死的那几句。2026-11-16 重构把责任拆开后，断言也拆成三类：
 *
 * 1. **语义**：每个档位的规范原文还得在（`docs/person-replace-spec.md` 的必写句）；
 * 2. **结构**：分层顺序、每层预算、总长上限（需求 FR-5 / NFR-1）；
 * 3. **一致性**：Δ 的标记与 L2 正文自洽、参考图编号与分工表完全一致、
 *    `spec.ts` 的每个档位都有 fragment / note / 依赖声明 —— 这三条是「改一处漏三处」
 *    不再复发的真正保险。
 *
 * 只测纯函数与拼装：不调模型、不花钱、不用起 DSH。
 * 用法：node scripts/rules-check.mjs
 */
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const mod = await import(pathToFileURL(path.join(root, 'lib', 'index.js')).href)

/** L2 正文（旧 `instructionsOf`，语义断言用它：快、无 IO）。 */
const build = mod.instructionsOf
/** 结构化拼装（分层与预算断言用它）。 */
const compose = mod.composeSystem
/** 12 组固定参数 —— 与 golden 快照同一份，避免自检与快照各写一套组合。 */
const { CASES } = await import(pathToFileURL(path.join(root, 'scripts', 'golden', 'cases.mjs')).href)

/** golden 的技能夹具：钉死 L4 内容，断言才可复现。 */
const fixtureDir = path.join(root, 'scripts', 'golden', 'skill-fixture')
mod.setSkillDirOverrideForTests(fixtureDir)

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
  check(name ?? `不包含「${needle.slice(0, 30)}」`, !text.includes(needle), needle.slice(0, 60))
}

/** 一项一项地断言一组文字都在。 */
function containsAll(text, needles, prefix) {
  for (const needle of needles) contains(text, needle, `${prefix}：${needle.slice(0, 26)}`)
}

// ============================================================ 一、L0 硬规则

console.log('\n—— L0 硬规则 ——')
const baselineBundle = await compose({ person: 'none', dialect: 'gpt' })
const baseline = baselineBundle.layers.find((layer) => layer.id === 'L0').body
containsAll(baseline, [
  '一律写明「成年」',
  '没有 negative prompt 字段',
  '量化一律降级为定性',
  '不写真实品牌 Logo',
  '不写 hex 色值',
  '不输出任何解释、判定过程',
], '硬规则')

// ============================================================ 二、分层顺序与预算（需求 FR-5 / NFR-1）

console.log('\n—— 分层顺序与预算 ——')
const { LAYER_ORDER, LAYER_BUDGETS, SYSTEM_CHAR_LIMIT } = mod

/** 预算表本身也要钉死：有人为了「让断言变绿」悄悄放宽预算，这里当场红。 */
const EXPECTED_BUDGETS = { L0: 600, L1: 500, L2: 3000, L3: 400, L4: 2800, L5: 800 }
check(
  '预算表与需求一致（L2b 卡片库 2026-11-22 已删，不再有这一层）',
  JSON.stringify(LAYER_BUDGETS) === JSON.stringify(EXPECTED_BUDGETS),
  JSON.stringify(LAYER_BUDGETS),
)
check('层顺序：L0 < L1 < L2 < L3 < L4 < L5', LAYER_ORDER.join(',') === 'L0,L1,L2,L3,L4,L5', LAYER_ORDER.join(','))
check('全局上限 9500 字符', SYSTEM_CHAR_LIMIT === 9500, String(SYSTEM_CHAR_LIMIT))

const bundles = []
for (const item of CASES) bundles.push({ item, bundle: await compose(item.options) })

const orderProblems = []
for (const { item, bundle } of bundles) {
  const positions = LAYER_ORDER.map((id) => ({ id, at: bundle.text.indexOf(`【${id} `) }))
  const missing = positions.filter((pos) => pos.at < 0)
  if (missing.length > 0) {
    orderProblems.push(`${item.name}: 缺标记 ${missing.map((pos) => pos.id).join(',')}`)
    continue
  }
  for (let index = 1; index < positions.length; index += 1) {
    if (positions[index].at <= positions[index - 1].at) {
      orderProblems.push(`${item.name}: ${positions[index].id} 排到了 ${positions[index - 1].id} 前面`)
    }
  }
}
check(`分层标记齐全且顺序正确（${bundles.length} 组）`, orderProblems.length === 0, orderProblems.slice(0, 3).join('；'))

const budgetProblems = []
const totalProblems = []
for (const { item, bundle } of bundles) {
  const diagnostics = mod.diagnose(bundle)
  for (const violation of diagnostics.violations) {
    budgetProblems.push(`${item.name}: ${violation.id} ${violation.chars}/${violation.budget}`)
  }
  if (diagnostics.totalOverLimit) totalProblems.push(`${item.name}: ${diagnostics.total}`)
}
check(`每层不超预算（${bundles.length} 组）`, budgetProblems.length === 0, budgetProblems.join('；'))
check(`总长 ≤ ${SYSTEM_CHAR_LIMIT}（${bundles.length} 组）`, totalProblems.length === 0, totalProblems.join('；'))

/** 打印实测分布（老板验收时要看的就是「到底短了多少」）。 */
const totals = bundles.map(({ bundle }) => bundle.text.length)
console.log(`        实测总长 ${Math.min(...totals)}–${Math.max(...totals)} 字符（重构前同参数约 10549）`)

// ============================================================ 三、L1 任务契约（跨阶段事实）

console.log('\n—— L1 任务契约 ——')
const copyBundle = await compose({ person: 'none', clothing: 'B1', pose: 'C1' })
contains(copyBundle.text, '本次反推的输入只有 1 张图：原图', 'L1：声明只看到原图')
contains(copyBundle.text, '本次**不需要**贴参考图', 'L1：复刻模式明说不用贴图')
lacks(copyBundle.text, '参考图 1 =', 'L1：复刻模式不给分工表')

const replaceBundle = await compose({ person: 'A1', clothing: 'B2' })
contains(replaceBundle.text, '本次生图会提供 2 张参考图', 'L1：替换模式给分工表（2 张）')
contains(replaceBundle.text, '参考图 1 = 面部图', 'L1：面部图的「只取什么」')
contains(replaceBundle.text, '参考图 2 = 服装图', 'L1：服装图的「只取什么」')
contains(replaceBundle.text, '正文不许写具体内容', 'L1：声明正文禁区')
contains(replaceBundle.text, '读图工具、回显判定理由、保存 txt 等本地流程步骤在本链路不适用', 'L1：流程步骤不适用（FR-6.6）')

const a3Bundle = await compose({ person: 'A3' })
contains(a3Bundle.text, '参考图 1 = 人物图', 'L1：A3 只一张人物图')
contains(a3Bundle.text, '这张要能看清全身', 'L1：人物图要求全身（否则生图会编）')

// ============================================================ 四、L2 语义（规范必写句，单态）

console.log('\n—— L2 换人 A 组 ——')
const a1 = build({ person: 'A1', lockStrength: 'medium', dialect: 'gpt' })
contains(a1, '【换人档位 · A1】', 'A1：档位段落')
contains(a1, '（强度：中）', 'A1：锁脸强度标注')
contains(a1, '五官形状、脸型骨相、肤色、发际线与可辨识特征均以参考图 1为准', 'A1：中强度锁脸句（原文）')
contains(a1, '取自参考图 1：① 面部结构与五官形状', 'A1：取 / 不取清单（取自）')
contains(a1, '不取自参考图 1：① 服装款式、面料与图案', 'A1：不取清单含服装（B1 时）')
contains(a1, '冲突优先级：① 身份保真（脸） ＞ ② 光效', 'A1：冲突优先级（原文）')
contains(a1, '必须保留：① 面部 100% 取自参考图 1，不得二次创作五官', 'A1：6 段身份锁（A1 版）')
contains(a1, '严格禁止：改动脸型与五官比例', 'A1：6 段禁止项（A1 版）')
contains(a1, '验收：100% 放大后，面部各特征点位置与参考图一致', 'A1：一致性验收句')
lacks(a1, '身形比例取自参考图 1', 'A1：不该出现 A2 的身形归属句')

const a2 = build({ person: 'A2', dialect: 'gpt' })
contains(a2, '【换人档位 · A2】', 'A2：档位段落')
contains(a2, '删掉三围/罩杯/腿长比例等具体数字', 'A2：必须删掉身材具体数字')
contains(a2, '必须保留：身形比例取自参考图 1，服装款式与图案保持原图不变', 'A2：6 段身份锁（A2 版）')
contains(a2, '服装合身度可让步', 'A2：让步表')
contains(a2, '取自参考图 1：① 面部结构与五官形状', 'A2：取清单')
contains(a2, '⑤ 身材比例与体态', 'A2：取清单含身形')

const a3 = build({ person: 'A3', dialect: 'gpt' })
contains(a3, '【换人档位 · A3】', 'A3：档位段落')
contains(a3, '3 段末必须追加：取景以「完整呈现参考图 1的姿态」为准', 'A3：3-Shot 让步句')
contains(a3, '姿态：整体姿态、身体重心、四肢角度与手部动作取自参考图 1（人物图，与面部同源）', 'A3：姿态归属人物图')
contains(a3, '⑥ 整体姿态与肢体关系', 'A3：取清单含姿态')
contains(a3, '必须保留：姿态与肢体关系取自参考图 1', 'A3：6 段身份锁（A3 版）')

console.log('\n—— L2 锁脸强度三档 ——')
const short = build({ person: 'A1', lockStrength: 'short' })
contains(short, '面部 100% 取自参考图 1，不做任何改动。', '锁脸 · 短档原文')
const strongLock = build({ person: 'A1', lockStrength: 'strong' })
contains(strongLock, '禁止依据文字描述重新设计任何面部特征', '锁脸 · 强档原文')
lacks(short, '禁止依据文字描述重新设计任何面部特征', '锁脸 · 短档不混入强档措辞')

console.log('\n—— L2 服装 B 组（单态）——')
const b1 = build({ person: 'A1', clothing: 'B1' })
contains(b1, '款式、领型、袖型、下摆长度、面料与图案完全按原图', 'B1：保留原图原文')

const b2 = build({ person: 'A1', clothing: 'B2' })
contains(b2, '款式、面料、图案与配色取自参考图 2（服装图）', 'B2：归属「参考图 2」而不是「即本图」')
contains(b2, '不要写原图那件衣服', 'B2：明确禁止把原图衣服写成文字')
contains(b2, '1.4 段只写这句归属', 'B2：只写归属句')
lacks(b2, '即本图', 'B2：不再出现「即本图」这个错误归属')
lacks(b2, '按 B1 口径处理', 'B2：不降级成「按原图服装」')
lacks(b2, '不取自参考图 1：① 服装款式、面料与图案', 'B2：不取清单里的服装条已撤掉（否则自相矛盾）')
lacks(b2, '③ 原图的服装款式、背景与道具', 'B2：A1 身份锁不再要求服装照原图')
lacks(b2, '随本消息附上的服饰参考图', 'B2：不再有「看图写文字」的态 2')

const b3 = build({ person: 'A1', clothing: 'B3', clothingText: '米白细针织长袖圆领，下摆及髋' })
contains(b3, '服装：米白细针织长袖圆领', 'B3：自填内容进指令')
contains(b3, '须含款式/颜色/面料/领型/下摆五项', 'B3：五项要求')
const b3Empty = build({ person: 'A1', clothing: 'B3', clothingText: '' })
contains(b3Empty, '留出明确占位并标注', 'B3 空内容：留占位而不是瞎编')

console.log('\n—— L2 姿态 C 组（单态）——')
const c1 = build({ person: 'A2', pose: 'C1' })
contains(c1, '姿态：姿态、重心与四肢角度完全按原图', 'C1：保持原图')
const c2 = build({ person: 'A2', pose: 'C2' })
contains(c2, '姿态：整体姿态、身体重心、四肢角度与手部动作取自参考图 2（姿态图）', 'C2：归属「参考图 2」（无服装时）')
lacks(c2, '即本图', 'C2：不再出现「即本图」')
lacks(c2, '随本消息附上的姿态参考图', 'C2：不再有「看图写文字」的态 2')
const c3 = build({ person: 'A2', pose: 'C3', poseText: '重心落左脚，躯干侧 45°' })
contains(c3, '姿态：重心落左脚，躯干侧 45°', 'C3：自填内容进指令')
const poseHidden = build({ person: 'A1', pose: 'C3', poseText: '不该出现' })
lacks(poseHidden, '不该出现', 'A1：姿态档不生效（A1 隐藏 C 组）')

console.log('\n—— L2 重绘 D 组 ——')
const d1 = build({ person: 'A1', redraw: 'D1' })
contains(d1, '允许的改动仅限面部区域', 'D1：保守措辞')
const d3 = build({ person: 'A1', redraw: 'D3' })
contains(d3, '追求同一组拍摄条件下的另一张成片', 'D3：激进措辞')
const d2Default = build({ person: 'A1' })
// 2026-11-18 老板拍板：默认重绘从「平衡」改成「保守」。
contains(d2Default, '允许的改动仅限面部区域', 'D1：未指定时默认保守')

console.log('\n—— L2 锁定 / 卡片 / 追加 ——')
const withCards = build({
  person: 'A1',
  cards: [{ name: '暖阳胶感', why: '暖调窗光', fragment: '暖调自然光自画面左侧窗户 45° 斜入' }],
})
contains(withCards, '**只**改写 2-Style 与 5-Scene lighting 两段', '卡片：只允许改 2/5 段')
contains(withCards, '不得碰 1 段与 6 段', '卡片：明令不许碰身份锁段')
contains(withCards, '暖调自然光自画面左侧窗户 45° 斜入', '卡片：片段进了指令')
// 2026-11-22 实测踩过：卡片口径被当成「原图事实」写进第 6 段（"原图光源就是左侧 45° 暖阳"），
// 与「必须保留原图光源」自相矛盾。这条硬约束要求模型只把卡片写成「允许的改动」。
contains(withCards, '不是原图的属性', '卡片：卡片说的是「要改成什么样」，不是原图属性')
contains(withCards, '不得把卡片里的光源方向、色温、色调当成原图事实引用', '卡片：禁止把卡片口径当原图事实引用')
contains(withCards, '卡片带来的变化只能在第 6 段写成「允许的改动」', '卡片：卡片效果只能写成「允许的改动」')
lacks(build({ person: 'A1' }), '不是原图的属性', '不勾卡时这段禁令不该出现（省 token）')

console.log('\n—— L2 NSFW 三档 ——')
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

console.log('\n—— L2 方言三档 ——')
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

// ============================================================ 五、拼装顺序（承重）

console.log('\n—— L2 拼装顺序 ——')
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
const sequence = [
  '【任务模式 · 替换】',
  '【换人档位 · A3】',
  '【锁定',
  '【创意方向】',
  '【额外要求】',
  '【NSFW 档位 · L2】',
  '【方言 · Qwen Image】',
].map((marker) => ({ marker, at: full.indexOf(marker) }))
check('全选项：七段标记都在', sequence.every((item) => item.at >= 0), sequence.filter((i) => i.at < 0).map((i) => i.marker).join(','))
check(
  '全选项：顺序为 模式 → A/B/C/D → 锁定 → 卡片 → 追加 → NSFW → 方言',
  sequence.every((item, index) => index === 0 || item.at > sequence[index - 1].at),
  sequence.map((i) => i.at).join(' < '),
)
check('NSFW 在方言之前（先降档再定文体）', full.indexOf('【NSFW 档位 · L2】') < full.indexOf('【方言 · Qwen Image】'))

// ============================================================ 六、Δ 与参考图编号（2026-11-16 新增的核心）

console.log('\n—— Δ 与参考图分工 ——')
const { buildDelta, referenceLabels, referencePlanText, referenceTableMatches, dimensionOf } = mod

/** 需求 §3.5 / §6.5 的七种组合。 */
const planCases = [
  { name: 'A1 + B1', options: { person: 'A1', clothing: 'B1' }, expect: [['face', '面部']] },
  { name: 'A2 + C1', options: { person: 'A2', pose: 'C1' }, expect: [['face', '人物']] },
  { name: 'A3', options: { person: 'A3' }, expect: [['face', '人物']] },
  { name: 'A2 + C2', options: { person: 'A2', pose: 'C2' }, expect: [['face', '人物'], ['pose', '姿态']] },
  { name: 'B2（不换人）', options: { person: 'none', clothing: 'B2' }, expect: [['clothing', '服装']] },
  { name: 'A1 + B2', options: { person: 'A1', clothing: 'B2' }, expect: [['face', '面部'], ['clothing', '服装']] },
  {
    name: 'A2 + C2 + B2',
    options: { person: 'A2', pose: 'C2', clothing: 'B2' },
    expect: [['face', '人物'], ['clothing', '服装'], ['pose', '姿态']],
  },
]
for (const item of planCases) {
  const delta = buildDelta(item.options)
  const actual = delta.referencePlan.map((entry) => [entry.role, entry.label])
  const indexesOk = delta.referencePlan.every((entry, index) => entry.index === index + 1)
  check(
    `分工表：${item.name} → ${item.expect.map(([role, label]) => `${label}(${role})`).join(' + ')}`,
    JSON.stringify(actual) === JSON.stringify(item.expect) && indexesOk,
    JSON.stringify(actual),
  )
}

const a2Plan = buildDelta({ person: 'A2' })
check('A2 的人物图要求全身（needFullBody）', a2Plan.referencePlan[0].needFullBody === true)
const a1Plan = buildDelta({ person: 'A1' })
check('A1 的面部图不要求全身', a1Plan.referencePlan[0].needFullBody === false)

/** 分工表编号必须与 Δ 完全一致（断言 5）。 */
const tableProblems = CASES.filter((item) => {
  const bundle = bundles.find((entry) => entry.item.name === item.name)?.bundle
  if (bundle === undefined) return true
  const shown = bundle.layers.find((layer) => layer.id === 'L1')?.body ?? ''
  return !referenceTableMatches(bundle.delta, shown)
})
check(`分工表编号与 Δ 一致（${CASES.length} 组）`, tableProblems.length === 0, tableProblems.map((item) => item.name).join(','))

/*
 * 分工表描述必须与「这张图这次真正负责的维度」一致（2026-12-01 P1-3）。
 *
 * 旧实现按「人物图 + 换身材」硬编码成「脸 / 身形 / 姿态」，而 A2 只取的 face/body ——
 * 于是分工表说「姿态取自参考图 1」，L2 又说「姿态完全按原图」，同一份提示词自相矛盾。
 * 这条断言盯三个方向：取了的维度必须写出来；没取的维度一个都不许出现；否定句（「不取图中…」）不算。
 */
const DIM_WORDS = { face: ['脸'], body: ['身形'], pose: ['姿态'] }
const dimProblems = []
for (const item of planCases) {
  const delta = buildDelta(item.options)
  const lines = referencePlanText(delta)
  delta.referencePlan.forEach((entry, index) => {
    const line = lines[index + 1] ?? ''
    // 只看分号前的肯定句（「只取 X；不取图中人物与场景」的后半句不参与判定）。
    const positive = line.split('；')[0]
    for (const [dim, words] of Object.entries(DIM_WORDS)) {
      const hit = words.some((word) => positive.includes(word))
      const wanted = entry.dimensions.includes(dim)
      if (wanted !== hit) {
        dimProblems.push(`${item.name}: 参考图 ${entry.index} 的 ${dim}（应含=${wanted}，实际=${hit}）`)
      }
    }
  })
}
check('分工表描述与 Δ 维度一致（没取的维度不许说成取自这张图）', dimProblems.length === 0, dimProblems.join('; '))

/** 生图槽标签必须能在分工表里逐字找到（断言 6）。 */
const labelProblems = []
for (const { item, bundle } of bundles) {
  const table = referencePlanText(bundle.delta).join('\n')
  for (const label of referenceLabels(bundle.delta)) {
    // `1 面部` → 分工表里必须有「参考图 1 = 面部图」这种对应
    const [index, name] = label.split(' ')
    if (!table.includes(`参考图 ${index} = `) || !table.includes(name)) {
      labelProblems.push(`${item.name}: ${label}`)
    }
  }
}
check('生图槽标签与分工表一致（断言 6）', labelProblems.length === 0, labelProblems.join('；'))

/**
 * 交接链路：Δ → 宿主草稿 → 生图槽标签，**一字不差**。
 *
 * 这条断言覆盖需求 FR-7.3 / FR-9.2 的整条链：反推算出的编号与角色经 `/import` 落进草稿、
 * 被宿主收敛一遍、再被客户端读回来。任何一环改了编号规则，这里当场红。
 */
const handoffProblems = []
for (const { item, bundle } of bundles) {
  const slots = bundle.delta.referencePlan.map((entry) => ({
    index: entry.index,
    role: entry.role,
    label: entry.label,
    needFullBody: entry.needFullBody,
  }))
  const draft = mod.coercePanelDraft({ referenceSlots: slots })
  const roundTrip = (draft.referenceSlots ?? []).map((slot) => `${slot.index} ${slot.label}`)
  if (roundTrip.join(' / ') !== mod.referenceLabels(bundle.delta).join(' / ')) {
    handoffProblems.push(`${item.name}: ${roundTrip.join(' / ')} ≠ ${mod.referenceLabels(bundle.delta).join(' / ')}`)
  }
}
check('交接链路：Δ → 草稿 → 槽位标签一致（FR-7.3 / FR-9.2）', handoffProblems.length === 0, handoffProblems.join('；'))

/** 脏标签必须被收敛掉（手改草稿 / 旧版本残留）：角色非法、编号重复、label 为空。 */
const dirtyDraft = mod.coercePanelDraft({
  referenceSlots: [
    { index: 1, role: 'face', label: '面部', needFullBody: false },
    { index: 1, role: 'clothing', label: '服装', needFullBody: false },
    { index: 3, role: 'bogus', label: '未知', needFullBody: false },
    { index: 0, role: 'pose', label: '姿态', needFullBody: false },
    { index: 4, role: 'pose', label: '   ', needFullBody: false },
  ],
})
check(
  '脏标签被收敛（重复编号 / 非法角色 / 编号 0 / 空 label 一律丢）',
  JSON.stringify(dirtyDraft.referenceSlots) === JSON.stringify([{ index: 1, role: 'face', label: '面部', needFullBody: false }]),
  JSON.stringify(dirtyDraft.referenceSlots),
)

/** L1 的分工表行数指令必须与 Δ 一致（否则模型照抄的行数会错）。 */
const rowCountProblems = []
for (const { item, bundle } of bundles) {
  if (bundle.delta.referencePlan.length === 0) continue
  const l1 = bundle.layers.find((layer) => layer.id === 'L1')?.body ?? ''
  const declared = /（(\d+) 行，编号与角色一字不改）/.exec(l1)
  if (declared === null || Number(declared[1]) !== bundle.delta.referencePlan.length + 1) {
    rowCountProblems.push(`${item.name}: 声明 ${declared?.[1] ?? '无'} 行，实际 ${bundle.delta.referencePlan.length + 1} 行`)
  }
}
check('L1 分工表行数指令与 Δ 一致（表头 + 每张一行）', rowCountProblems.length === 0, rowCountProblems.join('；'))

/** REPLACE 维度必须在 L2 里有「不许写具体内容」的禁令（断言 3）。 */
const replaceProblems = []
for (const { item, bundle } of bundles) {
  const l2Body = bundle.layers.find((layer) => layer.id === 'L2')?.body ?? ''
  const face = dimensionOf(bundle.delta, 'face')
  if (face?.mark === 'REPLACE' && !(l2Body.includes('删掉 1.1 里全部五官描述') || l2Body.includes('五官改锁脸句'))) replaceProblems.push(`${item.name}: 面部`)
  const clothing = dimensionOf(bundle.delta, 'clothing')
  if (clothing?.mark === 'REPLACE' && !l2Body.includes('不要写原图那件衣服')) replaceProblems.push(`${item.name}: 服装`)
  const pose = dimensionOf(bundle.delta, 'pose')
  if (pose?.mark === 'REPLACE' && !l2Body.includes('不要写原图姿态')) replaceProblems.push(`${item.name}: 姿态`)
}
check('REPLACE 维度都带「不许描述原图内容」的禁令（断言 3）', replaceProblems.length === 0, replaceProblems.join('；'))

/** KEEP 维度不许出现归属句（否则模型会以为那项也要从图里取）。 */
const keepProblems = []
for (const { item, bundle } of bundles) {
  const clothing = dimensionOf(bundle.delta, 'clothing')
  const l2Body = bundle.layers.find((layer) => layer.id === 'L2')?.body ?? ''
  if (clothing?.mark === 'KEEP' && l2Body.includes('服装：款式、面料、图案与配色取自')) {
    keepProblems.push(item.name)
  }
}
check('KEEP 的服装维度不写归属句', keepProblems.length === 0, keepProblems.join(','))

console.log('\n—— 全组合穷举（口径一致性）——')
/** 4 人 × 3 衣 × 3 姿态 × 3 重绘 × 4 NSFW × 3 方言 = 1296 组。 */
const combos = []
for (const person of ['none', 'A1', 'A2', 'A3'])
  for (const clothing of ['B1', 'B2', 'B3'])
    for (const pose of ['C1', 'C2', 'C3'])
      for (const redraw of ['D1', 'D2', 'D3'])
        for (const nsfw of ['', 'L1', 'L2', 'L3'])
          for (const dialect of ['gpt', 'gemini', 'qwen'])
            combos.push({ person, clothing, pose, redraw, nsfw, dialect, clothingText: '米白细针织圆领', poseText: '重心落左脚' })

/** 已删除的概念不许复活（穷举扫）。 */
const deadPhrases = ['即本图', '按 B1 口径处理', '随本消息附上的', '【多图分工】', '【态 1', '【态 2', '态 1 / 态 2', '服饰参考图', '姿态参考图']
for (const phrase of deadPhrases) {
  const hits = combos.filter((options) => build(options).includes(phrase))
  check(`全组合（${combos.length} 组）不出现已删概念「${phrase}」`, hits.length === 0, `${hits.length} 组，例：${JSON.stringify(hits[0])}`)
}

/** 编号连续性：任何组合里出现的「参考图 N」都必须 ≤ 该组合的参考图张数。 */
const badIndexes = combos.filter((options) => {
  const delta = buildDelta(options)
  const count = delta.referencePlan.length
  const text = build(options)
  const used = [...text.matchAll(/取自参考图\s*(\d)/g)].map((match) => Number(match[1]))
  return used.some((value) => value > Math.max(count, 1)) || (count === 0 && used.length > 0)
})
check('全组合：提示词里的参考图编号不超过分工表张数', badIndexes.length === 0, `${badIndexes.length} 组，例：${JSON.stringify(badIndexes[0])}`)

/** 复刻模式（不换人 + B1 + 姿态原图）绝不出现「参考图 N」的实际归属句。 */
const copyLeaks = combos.filter((options) => {
  const delta = buildDelta(options)
  if (delta.mode !== 'copy') return false
  // 禁令句本身会写「不要出现「参考图 N」」，去掉那些行再看是否还有真的归属句。
  const lines = build(options)
    .split('\n')
    .filter((line) => !line.includes('不写') && !line.includes('不要出现') && !line.includes('不出现'))
  return lines.some((line) => /取自参考图|参考图\s*\d\s*[=（]/.test(line))
})
check('全组合：复刻模式不出现「参考图 N」', copyLeaks.length === 0, `${copyLeaks.length} 组，例：${JSON.stringify(copyLeaks[0])}`)

/** 锁定与替换冲突时自动撤下（需求 FR-2.3）。 */
const b2Locks = build({ person: 'A1', clothing: 'B2', locks: ['构图', '服装'] })
contains(b2Locks, '自动撤下', 'B2 + 锁服装：自动撤下并说明原因')
lacks(b2Locks, '「服装」必须原样保留', 'B2 + 锁服装：不再要求锁原图服装')
const a3Locks = build({ person: 'A3', locks: ['构图', '姿态'] })
contains(a3Locks, 'A3 的姿态由档位自带', 'A3 + 锁姿态：说明原因')
const a2c2Locks = build({ person: 'A2', pose: 'C2', locks: ['构图', '姿态'] })
contains(a2c2Locks, 'C2 的姿态取自参考图', 'A2+C2 + 锁姿态：说明原因')

console.log('\n—— 产物零占位符（否定断言）——')
/**
 * 两条「否定断言」：产物里**不许**残留模板占位符。
 *
 * 来历（2026-11-21 批一止血）：P0-1 撤销服装档后，B1 分支仍把 `${bodyFit}` 原样拼进
 * L2 —— 1296 组穷举里 432 组（33.3%）中招，而当时全链 9 个脚本**零条**「产物不得残留
 * `${`」的断言，上面 B1 那条 needle 恰好截断在 `；${bodyFit}。` **之前**，于是全绿。
 *
 * 字面断言只认识它写死的那几句，考的是「我记得这里该写什么」；这条否定断言考的是
 * 「产物里不许出现任何没被替换的占位符」，正是上面那类漏判的结构性补丁。两条通道：
 *   ① 全组合 1296 组（覆盖所有档位交叉，P0-1 就是靠它兜住的）；
 *   ② 13 组 golden（复用本节上面已渲染的 `bundles`，覆盖快照回归的同一批参数）。
 * 失败文案必须能直接定位到**哪一档、第几行、残留了什么**，否则 432 条红没法修。
 */
const PLACEHOLDER_RE = /\$\{\w+\}/g

/** 逐行找占位符残留：给「第几行、残留哪些 token、整行原文」。 */
function placeholdersOf(text) {
  const hits = []
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const found = lines[index].match(PLACEHOLDER_RE)
    if (found === null) continue
    hits.push({
      line: index + 1,
      tokens: [...new Set(found)],
      excerpt: lines[index].trim().slice(0, 140),
    })
  }
  return hits
}

/** 组合 → 可读档位标签（「哪一档」）。 */
function comboLabel(options) {
  const nsfw = options.nsfw === '' ? 'NSFW 无' : options.nsfw
  return `person=${options.person} clothing=${options.clothing} pose=${options.pose} redraw=${options.redraw} ${nsfw} dialect=${options.dialect}`
}

/** 残留清单 → 可定位的失败文案（哪一档 / 第几行 / 残留什么 / 该行原文）。 */
function placeholderProblem(name, hits) {
  const first = hits[0]
  const more = hits.length > 1 ? `（另 ${hits.length - 1} 行也有）` : ''
  return `${name}：第 ${first.line} 行残留 ${first.tokens.join(' ')}${more}「${first.excerpt}」`
}

/** 通道 ①：全组合逐条 composeSystem，全文零占位符。 */
const dirtyCombos = []
for (const options of combos) {
  const hits = placeholdersOf((await compose(options)).text)
  if (hits.length > 0) dirtyCombos.push({ options, hits })
}
const comboPlaceholderProblems = dirtyCombos.map(({ options, hits }) => placeholderProblem(comboLabel(options), hits))
check(
  `全组合（${combos.length} 组）产物零占位符（composeSystem 全文）`,
  comboPlaceholderProblems.length === 0,
  `${comboPlaceholderProblems.length} 组，例：${comboPlaceholderProblems.slice(0, 2).join(' ｜ ')}`,
)
if (dirtyCombos.length > 0) {
  const tokens = new Map()
  for (const { hits } of dirtyCombos) {
    for (const hit of hits) for (const token of hit.tokens) tokens.set(token, (tokens.get(token) ?? 0) + 1)
  }
  const byClothing = new Map()
  for (const { options } of dirtyCombos) byClothing.set(options.clothing, (byClothing.get(options.clothing) ?? 0) + 1)
  console.log(`        残留 ${[...tokens].map(([token, count]) => `${token} × ${count} 组`).join('、')}`)
  console.log(`        按服装档分布：${[...byClothing].map(([id, count]) => `${id} ${count} 组`).join('、')}`)
  for (const line of comboPlaceholderProblems.slice(0, 3)) console.log(`        · ${line}`)
}

/** 通道 ②：13 组 golden 的 composeSystem 输出（复用上面 `bundles`，同一次渲染）。 */
const goldenPlaceholderProblems = []
for (const { item, bundle } of bundles) {
  const hits = placeholdersOf(bundle.text)
  if (hits.length > 0) goldenPlaceholderProblems.push(placeholderProblem(`golden ${item.name}`, hits))
}
check(
  `golden ${CASES.length} 组产物零占位符（composeSystem 全文）`,
  goldenPlaceholderProblems.length === 0,
  `${goldenPlaceholderProblems.length} 组，例：${goldenPlaceholderProblems.slice(0, 2).join(' ｜ ')}`,
)
for (const line of goldenPlaceholderProblems.slice(0, 3)) console.log(`        · ${line}`)

// ============================================================ 七、L3 冲突裁决

console.log('\n—— L3 冲突裁决 ——')
const { SKILL_OVERRIDE_RULES, ALWAYS_OVERRIDDEN, overridesFor } = mod
const kinds = new Set(SKILL_OVERRIDE_RULES.map((rule) => rule.kind))
for (const kind of ['quantify', 'subject', 'segment', 'tooling', 'heading', 'copy-language']) {
  check(`覆盖登记表含「${kind}」类冲突（需求 FR-5 L3 五类 + 复刻语言）`, kinds.has(kind))
}
check(`恒定吊销 ${ALWAYS_OVERRIDDEN.length} 条（量化 / 段号 / 工具 / 标题）`, ALWAYS_OVERRIDDEN.length === 4, String(ALWAYS_OVERRIDDEN.length))

const l3Body = bundles[0].bundle.layers.find((layer) => layer.id === 'L3').body
const missingOverrides = ALWAYS_OVERRIDDEN.filter((rule) => !l3Body.includes(rule.skillEntry.slice(0, 12)))
check('L3 正文逐条点名恒定吊销项', missingOverrides.length === 0, missingOverrides.map((rule) => rule.skillEntry).join('；'))

const copyOverrides = overridesFor('copy', [])
check('复刻模式不吊销「复刻语言」（它就是要复刻）', !copyOverrides.some((item) => item.skillEntry.includes('复刻语言')))
const replaceOverrides = overridesFor('replace', [{ dimension: 'face', mark: 'REPLACE' }])
check('替换模式吊销「复刻语言」', replaceOverrides.some((item) => item.skillEntry.includes('复刻语言')))
check('面部 REPLACE 时吊销 1-Subject 面部小节', replaceOverrides.some((item) => item.skillEntry.includes('面部小节')))

// ============================================================ 八、卡片库层已删（2026-11-22）

console.log('\n—— 卡片库层（已下线）——')
// 老板 2026-11-22 拍板：推荐不再被界面消费，那层 1500 字符每次反推都在白烧，删掉。
// 断言两头都钉住：system 里没有这层、也没有任何卡片 id —— 谁想加回来就会当场红。
const allCardIds = JSON.parse(readFileSync(path.join(root, 'data', 'suggestion-cards.json'), 'utf8'))
  .flatMap((group) => group.cards)
  .map((card) => card.id)
check('system 里没有 L2b 层', !bundles.some(({ bundle }) => bundle.text.includes('【L2b ')))
check('system 里不含任何卡片 id（卡片库不再喂给模型）', !allCardIds.some((id) => bundles[0].bundle.text.includes(id)),
  allCardIds.filter((id) => bundles[0].bundle.text.includes(id)).slice(0, 3).join(','))
check(`system 总长 ≤ 9500 且明显瘦身（实测 ${bundles[0].bundle.text.length} 字符，删层前约 9400）`,
  bundles[0].bundle.text.length <= 9500 && bundles[0].bundle.text.length < 8200,
  String(bundles[0].bundle.text.length))

// ============================================================ 九、L5 输出协议

console.log('\n—— L5 输出协议 ——')
const l5 = bundles[0].bundle.layers.find((layer) => layer.id === 'L5').body
contains(l5, '类型：<大类 · 细类>', 'L5：类型行')
check('L5：不再要求「卡片：」行（协议 v3）', !l5.includes('卡片：'), l5.slice(0, 60))
for (const heading of ['# 0 - 任务目标', '# 1 - 主体', '# 2 - 风格', '# 3 - 镜头与构图', '# 4 - 场景元素与环境', '# 5 - 场景光照与影调', '# 6 - 约束条件']) {
  contains(l5, heading, `L5：${heading} 标题`)
}
const qwenL5 = (await compose({ person: 'none', dialect: 'qwen' })).layers.find((layer) => layer.id === 'L5').body
contains(qwenL5, '目标模型是 Qwen Image', 'L5：目标模型行随方言变化')

// ============================================================ 十、spec 单一事实源（NFR-4）

console.log('\n—— spec 单一事实源 ——')
const {
  SPEC_OPTIONS, SPEC_GROUPS, PERSON_IDS, CLOTHING_IDS, POSE_IDS, REDRAW_IDS,
  LOCK_STRENGTH_IDS, NSFW_IDS, DIALECT_IDS,
} = mod

const missingFragment = SPEC_OPTIONS.filter((option) => option.group !== 'nsfw' && option.fragment.trim() === '')
check('每档都有 fragment（NSFW「不处理」除外）', missingFragment.length === 0, missingFragment.map((option) => `${option.group}:${option.id}`).join(','))
const badNotes = SPEC_OPTIONS.filter((option) => option.note.where.trim() === '' || option.note.change.trim() === '' || option.note.effect.trim() === '')
check('每档都有完整 note（where / change / effect）', badNotes.length === 0, badNotes.map((option) => `${option.group}:${option.id}`).join(','))
const badLabels = SPEC_OPTIONS.filter((option) => option.label.trim() === '' || option.hint.trim() === '')
check('每档都有 label 与 hint', badLabels.length === 0, badLabels.map((option) => `${option.group}:${option.id}`).join(','))
const badSegments = SPEC_OPTIONS.filter((option) => option.segment.some((value) => value < 0 || value > 6))
check('每档的 segment 都落在 0–6', badSegments.length === 0, badSegments.map((option) => `${option.group}:${option.id}`).join(','))
const badMarks = SPEC_OPTIONS.filter((option) => !['KEEP', 'REPLACE', 'FREE', 'MIXED'].includes(option.mark))
check('每档的 mark 合法', badMarks.length === 0, badMarks.map((option) => `${option.group}:${option.id}`).join(','))

/** 界面按钮文字不许过长（紧凑度是老板一直在提的）。 */
const longLabels = SPEC_OPTIONS.filter((option) => option.label.length > 12)
check('每档 label ≤ 12 字', longLabels.length === 0, longLabels.map((option) => option.label).join(','))
const longHints = SPEC_OPTIONS.filter((option) => option.hint.length > 70)
check('每档 hint ≤ 70 字', longHints.length === 0, longHints.map((option) => option.id).join(','))

/** 枚举白名单与档位表一致（持久化用的是这些数组）。 */
const enumPairs = [
  ['person', PERSON_IDS], ['clothing', CLOTHING_IDS], ['pose', POSE_IDS], ['redraw', REDRAW_IDS],
  ['lockStrength', LOCK_STRENGTH_IDS], ['nsfw', NSFW_IDS], ['dialect', DIALECT_IDS],
]
for (const [group, ids] of enumPairs) {
  const declared = SPEC_OPTIONS.filter((option) => option.group === group).map((option) => option.id)
  check(`枚举：${group} 的 id 与档位表一致（${ids.length} 个）`, JSON.stringify(ids) === JSON.stringify(declared), JSON.stringify(ids))
}

/** 依赖与互斥声明（需求 FR-2.3）。 */
const c2Option = SPEC_OPTIONS.find((option) => option.group === 'pose' && option.id === 'C2')
check('C2 声明「需要 person=A2」', (c2Option?.requires ?? []).includes('person=A2'), JSON.stringify(c2Option?.requires))
const c3Option = SPEC_OPTIONS.find((option) => option.group === 'pose' && option.id === 'C3')
check('C3 声明「需要 person=A2」', (c3Option?.requires ?? []).includes('person=A2'), JSON.stringify(c3Option?.requires))
const b3Option = SPEC_OPTIONS.find((option) => option.group === 'clothing' && option.id === 'B3')
check('B3 声明「需要 clothingText」', (b3Option?.requires ?? []).includes('clothingText'), JSON.stringify(b3Option?.requires))
const a3Option = SPEC_OPTIONS.find((option) => option.group === 'person' && option.id === 'A3')
check('A3 声明与 C 组互斥', (a3Option?.conflicts ?? []).length === 3, JSON.stringify(a3Option?.conflicts))
const optionalGroups = new Set(['locks', 'nsfw', 'cards', 'text'])
check('分组都有默认档位（可选组除外：锁 / NSFW / 卡片 / 自填）', SPEC_GROUPS.filter((group) => !optionalGroups.has(group.group)).every((group) => group.defaultId !== ''))

/** 高级分组：老板 2026-11-16 拍板「锁脸强度 + 锁定维度收进高级」。 */
const advanced = SPEC_GROUPS.filter((group) => group.advanced).map((group) => group.group).sort()
check('高级分组 = 锁脸强度 + 锁定维度', JSON.stringify(advanced) === JSON.stringify(['lockStrength', 'locks']), JSON.stringify(advanced))

/**
 * 档位声明的维度标记（`dims`）必须与 Δ 实际算出来的一致（需求 G4：先定标记再做决定）。
 *
 * 只交叉校验「这个档位单独决定」的维度：换人档位管的 face / body（以及 A3 的 pose），
 * 服装档位管的 clothing。姿态档位依赖 A2，组合太多，另有分工表断言覆盖。
 */
const dimMismatches = []
for (const option of SPEC_OPTIONS) {
  if (option.dims === undefined) continue
  const probe = option.group === 'person'
    ? { person: option.id, clothing: 'B1' }
    : option.group === 'clothing'
      ? { person: 'none', clothing: option.id }
      : undefined
  if (probe === undefined) continue
  const delta = buildDelta(probe)
  for (const [dimension, claim] of Object.entries(option.dims)) {
    const actual = dimensionOf(delta, dimension)
    if (actual === undefined || actual.mark !== claim.mark || actual.source !== claim.source) {
      dimMismatches.push(`${option.group}:${option.id} → ${dimension} 声明 ${claim.mark}/${claim.source}，实际 ${actual?.mark}/${actual?.source}`)
    }
  }
}
check('档位声明的维度标记与 Δ 实际结果一致（G4）', dimMismatches.length === 0, dimMismatches.slice(0, 4).join('；'))

// ============================================================ 十一、参数说明（从 spec 派生）

console.log('\n—— 参数说明 ——')
const { PARAM_NOTE_GROUPS, ALL_PARAM_NOTES } = mod

/**
 * 2026-11-16 批二：参数说明改成从 `spec.ts` 派生之后，这一节不再正则解析源码
 * （源码里已经没有那几十条字面量了），直接读结构化数据断言「覆盖完整、段号合法、措辞够短」。
 */
check(`参数说明共 ${PARAM_NOTE_GROUPS.length} 组`, PARAM_NOTE_GROUPS.length === SPEC_GROUPS.length, `${PARAM_NOTE_GROUPS.length} 组`)

const ALIAS_IN_NOTE = { lockStrength: 'lock', text: 'extra' }
const specNoteKeys = SPEC_OPTIONS.map((option) => {
  const group = ALIAS_IN_NOTE[option.group] ?? option.group
  const id = option.group === 'text' ? '*' : option.id
  return `${group}:${id}`
})
const noteKeys = PARAM_NOTE_GROUPS.flatMap((group) => group.entries.map((entry) => `${group.group}:${entry.id}`))
const missingNotes = specNoteKeys.filter((key) => !noteKeys.includes(key))
check('每个档位都有参数说明', missingNotes.length === 0, missingNotes.join(','))
const orphanNotes = noteKeys.filter((key) => !specNoteKeys.includes(key))
check('没有孤儿说明（说明必须有对应档位）', orphanNotes.length === 0, orphanNotes.join(','))

const segmentNumbers = ALL_PARAM_NOTES.flatMap((entry) => [...entry.where.matchAll(/[0-9]+/g)].map((match) => Number(match[0])))
const badSegmentsInNotes = segmentNumbers.filter((value) => value < 0 || value > 6)
check('说明里的段号都在 0–6', badSegmentsInNotes.length === 0, `越界 ${badSegmentsInNotes.join(',')}`)
const tooLong = ALL_PARAM_NOTES.filter((entry) => entry.change.length > 40 || entry.effect.length > 40)
check('说明每条 change / effect ≤ 40 字', tooLong.length === 0, tooLong.map((entry) => entry.label).join(','))

/** 措辞交叉校验：说明说「改了这个」，L2 里就必须真有对应说法。 */
const noteTextOf = (group, id) =>
  PARAM_NOTE_GROUPS.flatMap((item) => item.entries).find((entry) => entry.group === group && entry.id === id)
const crossChecks = [
  ['A2 说明提到身形', build({ person: 'A2' }), '身形', noteTextOf('person', 'A2')?.change ?? ''],
  ['中锁脸说明提到发际线', build({ person: 'A1', lockStrength: 'medium' }), '发际线', noteTextOf('lock', 'medium')?.change ?? ''],
  ['B2 说明提到取自参考图', build({ person: 'A2', clothing: 'B2' }), '取自参考图', noteTextOf('clothing', 'B2')?.change ?? ''],
  ['C3 说明提到重心', build({ person: 'A2', pose: 'C3', poseText: '重心落左脚' }), '重心', noteTextOf('pose', 'C3')?.change ?? ''],
  ['D1 说明提到维持原样', build({ person: 'none', redraw: 'D1' }), '维持原样', noteTextOf('redraw', 'D1')?.change ?? ''],
  ['L2 说明提到压缩比例', build({ person: 'none', nsfw: 'L2' }), '压缩 40–60%', noteTextOf('nsfw', 'L2')?.change ?? ''],
]
for (const [name, system, needle, noteText] of crossChecks) {
  check(name, system.includes(needle) && noteText.includes(needle), `规则含=${system.includes(needle)} 说明含=${noteText.includes(needle)}`)
}

/** 常驻条：外部附加说明（参考图分工）必须排在最前 —— 需求 FR-12.2。 */
const pinned = mod.activeNotes(
  { person: 'A1' },
  mod.LOCK_DIMENSIONS,
  ['构图', '光线', '姿态', '色调'],
  [{ key: 'refs:plan', label: '参考图 1 张', where: '第 1 段', change: '生图需贴 1 张参考图：1 面部', effect: '按标签贴图' }],
)
check('常驻条：参考图分工排第一行', pinned[0]?.key === 'refs:plan', JSON.stringify(pinned.map((note) => note.key)))
const plain = mod.activeNotes({ person: 'A1' }, mod.LOCK_DIMENSIONS, ['构图', '光线', '服装', '姿态', '背景', '色调'])
check('常驻条：全默认时给一条合成说明（不会空着）', plain.length === 1 && plain[0].key === 'default', JSON.stringify(plain))

// ============================================================ 十二、技能：可配置 / 可裁 / 状态可见

console.log('\n—— 技能加载与裁剪 ——')
const skillRoot = await mkdtemp(path.join(tmpdir(), 'dsh-skill-check-'))
await mkdir(path.join(skillRoot, 'references'), { recursive: true })
await writeFile(
  path.join(skillRoot, 'SKILL.md'),
  '---\nname: fixture-skill\ndescription: 自检夹具\n---\n\n# 测试技能\n\n## 用途\n\n技能正文标记-SKILL\n\n## 工作流程\n\n### 步骤 1：读图\n\n流程标记-WORKFLOW\n\n## 参考文件\n\n- references/prompt-template.md\n',
  'utf8',
)
await writeFile(path.join(skillRoot, 'references', 'prompt-template.md'), '模板标记-TEMPLATE\n', 'utf8')
await writeFile(path.join(skillRoot, 'references', 'image-type-taxonomy.md'), '分类标记-TAXONOMY\n', 'utf8')
// 技能升级新增的参考文件：写死文件名的旧实现读不到它，这里必须能读到。
await writeFile(path.join(skillRoot, 'references', 'added-later.md'), '后加文件标记-ADDED\n', 'utf8')

mod.setSkillDirOverrideForTests(skillRoot)
const withSkill = await compose({ person: 'none', dialect: 'gpt' })
contains(withSkill.text, '技能正文标记-SKILL', '技能：SKILL.md 进了 L4')
contains(withSkill.text, '模板标记-TEMPLATE', '技能：references/prompt-template.md 进了 L4')
contains(withSkill.text, '后加文件标记-ADDED', '技能：references 里新增的文件自动生效（不写死文件名）')
lacks(withSkill.text, '流程标记-WORKFLOW', '技能：默认裁掉「工作流程」一节')
lacks(withSkill.text, 'agent_created', '技能：frontmatter 被剥掉（省 282 字符）')

/*
 * 技能正文上限（2026-12-01 P2-R7）：单文件超 256 KB、总量超 512 KB 都要截断并标
 * `truncated`，而不是把几万字符原样拼进 system（旧实现只 warn 一句，需求 FR-5 要求超预算失败）。
 */
const hugeDir = await mkdtemp(path.join(tmpdir(), 'skill-huge-'))
await writeFile(path.join(hugeDir, 'SKILL.md'), 'x'.repeat(300 * 1024), 'utf8')
const hugeFiles = await mod.readSkillFiles(hugeDir)
check(
  '超大 SKILL.md 被截断并标记 truncated',
  hugeFiles.length === 1 && hugeFiles[0].truncated === true,
  JSON.stringify({ bytes: hugeFiles[0]?.bytes, truncated: hugeFiles[0]?.truncated }),
)
check('截断后不超过单文件上限太多', (hugeFiles[0]?.bytes ?? 0) <= 260 * 1024, String(hugeFiles[0]?.bytes))
await rm(hugeDir, { recursive: true, force: true })

/*
 * C3 姿态自填校验（2026-12-01 P2-R1）：空着/太短时界面要禁用反推 ——
 * 旧实现完全不校验，宿主拿到空串会静默回落「按原图姿态」。
 */
check('C3 空描述不通过', mod.poseIssue('') !== undefined, String(mod.poseIssue('')))
check('C3 太短不通过', mod.poseIssue('抬腿') !== undefined, String(mod.poseIssue('抬腿')))
check('C3 合格描述通过', mod.poseIssue('重心落左脚，躯干侧 45°，双臂自然垂落，看向镜头') === undefined, String(mod.poseIssue('重心落左脚，躯干侧 45°，双臂自然垂落，看向镜头')))
contains(withSkill.text, mod.SKILL_PREAMBLE, 'L4：固定前置声明逐字出现')
check('技能状态：ready 且列出 4 个文件', (await mod.skillStatus()).files.length === 4, JSON.stringify((await mod.skillStatus()).files.map((f) => f.name)))

/** 不裁剪时全文进 system（配置留空 = 全文加载）。 */
const noDrop = await mod.loadSkillForPrompt([])
check('裁章节清单留空 = 全文加载', noDrop.text.includes('流程标记-WORKFLOW'), String(noDrop.chars))

/** 裁剪按标题匹配，不写成行号：章节顺序变了照样裁得对。 */
const reordered = '# 测试\n\n## 工作流程\n\n要被裁掉的内容\n\n## 结构\n\n要保留的内容\n'
const dropped = mod.dropSection(reordered, '工作流程')
check('裁剪按章节标题匹配', !dropped.text.includes('要被裁掉的内容') && dropped.text.includes('要保留的内容'), JSON.stringify(dropped))
check('裁剪返回被裁字符数（用于排查）', dropped.chars > 0, String(dropped.chars))
check('frontmatter 剥离只吃开头那一段', mod.stripFrontmatter('---\na: 1\n---\n正文').trim() === '正文')

/** 技能缺失：不抛错、仍产出、L4 明说没有背景。 */
mod.setSkillDirOverrideForTests(path.join(skillRoot, 'not-exist'))
const withMissing = await compose({ person: 'none', dialect: 'gpt' })
check('技能缺失：不抛错且 system 仍产出', withMissing.text.includes('【L4 技能背景】'), String(withMissing.text.length))
contains(withMissing.text, '技能未加载', '技能缺失：L4 明说没有写作背景')
check('技能缺失：状态如实报 not ready', (await mod.skillStatus()).ready === false)

await rm(skillRoot, { recursive: true, force: true })

/** 真技能：预算必须容得下（超了就说明裁剪规则跟不上技能升级）。 */
mod.setSkillDirOverrideForTests(undefined)
const realSkill = await mod.loadSkillForPrompt()
if (realSkill.status.ready) {
  const l4Chars = realSkill.chars + mod.SKILL_PREAMBLE.length + 2
  check(
    `真技能：裁剪后 L4 ${l4Chars} 字符 ≤ 预算 ${EXPECTED_BUDGETS.L4}`,
    l4Chars <= EXPECTED_BUDGETS.L4,
    `目录 ${realSkill.status.dir}`,
  )
  check('真技能：默认裁掉了「工作流程」', realSkill.dropped.some((item) => item.title.includes('工作流程')), JSON.stringify(realSkill.dropped))
  console.log(`        真技能 ${realSkill.status.files.length} 文件 · 裁剪后 ${realSkill.chars} 字符（原 ${realSkill.status.totalBytes} 字节）`)
} else {
  console.log('        未装真技能（跳过真技能预算断言；缺失降级已在上面断言）')
}

// ============================================================ 版本号一致性

/**
 * 界面里显示的 `PLUGIN_VERSION` 必须与 `package.json` 一字不差。
 *
 * 排查「改了没用」全靠这个数字确认跑的是哪一版（客户端包只在 DSH 启动时加载）；
 * 两处不一致就会把人带沟里，所以钉死。
 */
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
check(
  '界面版本号与 package.json 一致',
  mod.PLUGIN_VERSION === pkg.version,
  `界面=${mod.PLUGIN_VERSION} package=${pkg.version}`,
)

/**
 * 版本门禁：必须声明 `engines.dsh`。
 *
 * 不声明它的插件对任何 DSH 版本都「可装可挂」，坏在 0.4 那天不会有人提前拦 —— 同一
 * profile 里的 dsh-notify-me 就因为 `dsh-client-locale` 范围写死 `<0.3.0-0` 被直接拒载，
 * 而本插件没声明时是「永远放行」。这条防的是有人把它删掉。
 *
 * **范围本身对不对，这条断言管不了**：`^0.2.0` 也能通过，但装到 0.3.0 会被拒。
 * 范围语义只有 DSH 的 semver 判定说了算（`includePrerelease: true`），改范围请自行核一遍。
 */
check(
  'engines.dsh 已声明（版本门禁）',
  typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.trim() !== '',
  JSON.stringify(pkg.engines ?? null),
)

/**
 * React 声明必须与运行时同代。
 *
 * 客户端自 DSH 0.2.3-alpha.2 起跑 React 19，peer 若还停在 18，按 peer 装别人的项目就会
 * 装错版本。0.5.6 之前就是这么漂着的，所以钉住「peer 与 devDependencies 主版本一致」。
 */
const majorOf = (range) => (typeof range === 'string' ? range.match(/\d+/)?.[0] : undefined)
check(
  'React 声明与 devDependencies 同代',
  majorOf(pkg.peerDependencies?.react) !== undefined
    && majorOf(pkg.peerDependencies?.react) === majorOf(pkg.devDependencies?.react)
    && majorOf(pkg.peerDependencies?.['react-dom']) === majorOf(pkg.devDependencies?.['react-dom']),
  `peer=${pkg.peerDependencies?.react}/${pkg.peerDependencies?.['react-dom']} · dev=${pkg.devDependencies?.react}/${pkg.devDependencies?.['react-dom']}`,
)

// ============================================================ 汇总

console.log()
if (failures.length > 0) {
  console.error(`${failures.length} 项失败：`)
  for (const line of failures) console.error(`  - ${line}`)
  process.exitCode = 1
} else {
  console.log('规则自检全绿')
}
