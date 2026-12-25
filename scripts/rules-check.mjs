/**
 * 反推规则自检（2026-12-19 新模型）。
 *
 * 只测纯函数与拼装，不调模型、不花钱、不用起 DSH。五组断言：
 *  1. 分层顺序与预算（L0–L5；全量 CASES 都对）；
 *  2. 参考图计划（编号、共用 / 单独、没人用主参考图时不占位、分工表行）；
 *  3. L1 / L2 口径（人物 / 非人物、四部位 × 三来源、身份锁 / 让步表、NSFW 三档、GPT 文体）；
 *  4. L3 吊销（按来源生效；恒定四条永远在）；
 *  5. 旧档位残留清零 + 技能加载与裁剪 + 版本一致性。
 *
 * 用法：node scripts/build.mjs && node scripts/rules-check.mjs
 */
import path from 'node:path'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const mod = await import(pathToFileURL(path.join(root, 'lib', 'index.js')).href)
const { CASES } = await import(pathToFileURL(path.join(root, 'scripts', 'golden', 'cases.mjs')).href)

/** golden 的技能夹具：钉死 L4 内容，断言才可复现。 */
const fixtureDir = path.join(root, 'scripts', 'golden', 'skill-fixture')
mod.setSkillDirOverrideForTests(fixtureDir)

const failures = []
function check(name, ok, detail) {
  if (!ok) failures.push(detail === undefined ? name : `${name} —— ${detail}`)
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `  (${detail})`}`)
}
function contains(text, needle, name) {
  check(name ?? `包含「${needle.slice(0, 30)}」`, text.includes(needle), needle.slice(0, 80))
}
function lacks(text, needle, name) {
  check(name ?? `不包含「${needle.slice(0, 30)}」`, !text.includes(needle), needle.slice(0, 80))
}
function containsAll(text, needles, prefix) {
  for (const needle of needles) contains(text, needle, `${prefix}：${needle.slice(0, 26)}`)
}

/* ---------- 参数助手（与 golden/cases.mjs 同一构造口径） ---------- */
const part = (source, text = '', ownRef = false) => ({ source, text, ownRef })
function person(parts = {}, nsfw = '') {
  return {
    subject: 'person',
    parts: {
      face: parts.face ?? part('original'),
      body: parts.body ?? part('original'),
      clothing: parts.clothing ?? part('original'),
      pose: parts.pose ?? part('original'),
    },
    modifyText: '',
    nsfw,
  }
}
function other(modifyText = '', extra = {}) {
  return {
    subject: 'other',
    parts: {
      face: part('original'), body: part('original'), clothing: part('original'), pose: part('original'),
      ...(extra.parts ?? {}),
    },
    modifyText,
    nsfw: extra.nsfw ?? '',
  }
}
const l2Of = (options) => mod.renderL2(options)
const lineOf = (text, prefix) => text.split('\n').find((line) => line.startsWith(prefix)) ?? ''
const composeFresh = async (options) => {
  mod.setSkillDirOverrideForTests(fixtureDir)
  return mod.composeSystem(options)
}

/* ============================================================ 一、L0 硬规则 */
console.log('\n—— 一、L0 硬规则 ——')
const baseline = await composeFresh(person())
const l0 = baseline.layers.find((layer) => layer.id === 'L0').body
containsAll(l0, ['一律写明「成年」', '没有 negative prompt 字段', '量化一律降级为定性', '不写真实品牌 Logo', '不写 hex 色值', '不输出任何解释、判定过程'], '硬规则')
contains(l0, '要写成正向描述 + 一句「画面中不出现……」', '硬规则：第 2 条保留正向描述要求')
lacks(l0, 'Gemini', '硬规则：第 2 条已删「Gemini 档允许单列一行『禁止：』」')
lacks(l0, '禁止：', '硬规则：不再允许单列「禁止：」')
check('硬规则 5 条，条号连续', /^5\. /m.test(l0) && !/^6\. /m.test(l0))

/* ============================================================ 二、分层顺序与预算 */
console.log('\n—— 二、分层顺序与预算 ——')
const { LAYER_ORDER, LAYER_BUDGETS, SYSTEM_CHAR_LIMIT } = mod
check('层顺序：L0 < L1 < L2 < L3 < L4 < L5', LAYER_ORDER.join(',') === 'L0,L1,L2,L3,L4,L5', LAYER_ORDER.join(','))
const EXPECTED_BUDGETS = { L0: 600, L1: 900, L2: 3000, L3: 420, L4: 2800, L5: 800 }
check('预算表（L1 900 / L2 3000 / L3 实测回填 420 / L4 2800 / L5 800）', JSON.stringify(LAYER_BUDGETS) === JSON.stringify(EXPECTED_BUDGETS), JSON.stringify(LAYER_BUDGETS))
check('全局上限仍 9500 字符', SYSTEM_CHAR_LIMIT === 9500, String(SYSTEM_CHAR_LIMIT))

const composed = new Map()
for (const item of CASES) {
  const bundle = await composeFresh(item.options)
  composed.set(item.name, bundle)
  const diag = mod.diagnose(bundle)
  check(`${item.name}：无预算违规（${bundle.layers.map((l) => `${l.id}:${l.chars}/${l.budget}`).join(' ')}）`, diag.violations.length === 0 && !diag.totalOverLimit, `${diag.total} 字符`)
  const indexes = LAYER_ORDER.map((id) => bundle.text.indexOf(`【${id} ${mod.LAYER_TITLES[id]}】`))
  check(`${item.name}：层标题 L0→L5 齐全且顺序正确`, indexes.every((n) => n >= 0) && indexes.every((n, i) => i === 0 || n > indexes[i - 1]), indexes.join(','))
  check(`${item.name}：无未替换占位符（\${} / undefined / NaN）`, !/\$\{[^}]+\}|\bundefined\b|\bNaN\b|\[object Object\]/.test(bundle.text))
}
const maxTotal = Math.max(...[...composed.values()].map((b) => b.text.length))
check(`14 组 system 全部 ≤ 9500（实测最大 ${maxTotal}）`, maxTotal <= 9500, String(maxTotal))

/* ============================================================ 三、参考图计划 */
console.log('\n—— 三、参考图计划（编号 / 共用 / 单独 / 提示） ——')
const core = person({ face: part('reference'), clothing: part('reference') })
const corePlan = mod.planReferences(core)
check('核心样例：1 张主参考图，脸+服装共用', JSON.stringify(corePlan.map((e) => [e.index, e.kind, e.parts])) === JSON.stringify([[1, 'shared', ['face', 'clothing']]]), JSON.stringify(corePlan))
check('编号从 1 起连续', corePlan.every((e, i) => e.index === i + 1))
check('提示：1 张，主参考图（脸·服装）', mod.referenceHintText(corePlan) === '生图需贴 1 张参考图：1 主参考图（脸·服装）', mod.referenceHintText(corePlan))
check('默认（四项原图）：空计划 + 不需要贴参考图', mod.planReferences(person()).length === 0 && mod.referenceHintText([]) === '不需要贴参考图')

const ownClothing = mod.planReferences(person({ face: part('reference'), clothing: part('reference', '', true) }))
check('服装单独：1 主参考图（脸） / 2 服装参考图', JSON.stringify(ownClothing.map((e) => [e.index, e.kind, mod.referenceSlotLabel(e)])) === JSON.stringify([[1, 'shared', '主参考图（脸）'], [2, 'own', '服装参考图']]), JSON.stringify(ownClothing.map((e) => [e.index, e.kind, mod.referenceSlotLabel(e)])))
check('服装单独：提示「生图需贴 2 张参考图：1 主参考图（脸） · 2 服装参考图」', mod.referenceHintText(ownClothing) === '生图需贴 2 张参考图：1 主参考图（脸） · 2 服装参考图', mod.referenceHintText(ownClothing))

const allRef = mod.planReferences(person({ face: part('reference'), body: part('reference', '', true), clothing: part('reference'), pose: part('reference', '', true) }))
check('四部位全参考图：1 主参考图（脸·服装）/ 2 身材 / 3 姿势', JSON.stringify(allRef.map((e) => [e.index, e.kind, mod.referenceSlotLabel(e), e.parts])) === JSON.stringify([[1, 'shared', '主参考图（脸·服装）', ['face', 'clothing']], [2, 'own', '身材参考图', ['body']], [3, 'own', '姿势参考图', ['pose']]]), JSON.stringify(allRef.map((e) => [e.index, e.kind, mod.referenceSlotLabel(e)])))

const noMain = mod.planReferences(person({ clothing: part('reference', '', true), pose: part('reference', '', true) }))
check('没人用主参考图：不占位，单独图从 1 起（服装 1 / 姿势 2）', JSON.stringify(noMain.map((e) => [e.index, e.kind, mod.referenceSlotLabel(e)])) === JSON.stringify([[1, 'own', '服装参考图'], [2, 'own', '姿势参考图']]), JSON.stringify(noMain.map((e) => [e.index, e.kind, mod.referenceSlotLabel(e)])))
check('没人用主参考图：提示从 1 起', mod.referenceHintText(noMain) === '生图需贴 2 张参考图：1 服装参考图 · 2 姿势参考图', mod.referenceHintText(noMain))

const noFaceMain = mod.planReferences(person({ body: part('reference'), clothing: part('reference', '', true) }))
check('没有脸但身材用主参考图：1 主参考图（身材）/ 2 服装参考图', JSON.stringify(noFaceMain.map((e) => [e.index, e.kind, mod.referenceSlotLabel(e)])) === JSON.stringify([[1, 'shared', '主参考图（身材）'], [2, 'own', '服装参考图']]), JSON.stringify(noFaceMain.map((e) => [e.index, e.kind, mod.referenceSlotLabel(e)])))

const ownOrder = mod.planReferences(person({ body: part('reference', '', true), clothing: part('reference', '', true), pose: part('reference', '', true) }))
check('单独参考图编号顺序：身材 → 服装 → 姿势', ownOrder.map((e) => mod.referenceSlotLabel(e)).join(',') === '身材参考图,服装参考图,姿势参考图', ownOrder.map((e) => mod.referenceSlotLabel(e)).join(','))
const faceOwn = mod.planReferences(mod.coerceReverseOptions({ subject: 'person', parts: { face: { source: 'reference', ownRef: true } } }))
check('脸没有单独参考图：即使传 ownRef 也只进主参考图', faceOwn.length === 1 && faceOwn[0].kind === 'shared' && faceOwn[0].parts.join() === 'face', JSON.stringify(faceOwn))

const coreLines = mod.referencePlanLines(corePlan)
check('核心样例分工表逐字（2 行）', coreLines.length === 2 && coreLines[0] === '本次生图会提供 1 张参考图：' && coreLines[1] === '· 参考图 1 = 主参考图（脸、服装取自它；不取图中其他内容）', JSON.stringify(coreLines))
check('分工表不含给模型的括号约束（那两句不照抄进 # 0）', coreLines.every((line) => !line.includes('看不到')) && !coreLines.join('').includes('不要猜'))
check('空计划分工表为空数组', mod.referencePlanLines([]).length === 0)
check('referenceTableMatches：核心样例的分工表逐行出现在 L1', mod.referenceTableMatches(corePlan, composed.get('02-face-clothing-shared').layers.find((l) => l.id === 'L1').body))
check('referenceTableMatches：少一行即不匹配', !mod.referenceTableMatches(corePlan, coreLines[0]))
const ownPlanLines = mod.referencePlanLines(ownClothing)
check('服装单独分工表：1 张主参考图（脸取自它）/ 2 张服装参考图', JSON.stringify(ownPlanLines) === JSON.stringify(['本次生图会提供 2 张参考图：', '· 参考图 1 = 主参考图（脸取自它；不取图中其他内容）', '· 参考图 2 = 服装参考图（服装取自它；不取图中其他内容）']), JSON.stringify(ownPlanLines))

/* ============================================================ 四、L1 任务契约 */
console.log('\n—— 四、L1 任务契约（人物 / 非人物） ——')
const l1Core = composed.get('02-face-clothing-shared').layers.find((l) => l.id === 'L1').body
containsAll(l1Core, [
  '本次反推的输入只有 1 张图：原图（被反推的素材）。',
  '任务是「人物改图」：主体是人物，只按 L2 的逐部位来源表写',
  '本次生图会提供 1 张参考图：',
  '· 参考图 1 = 主参考图（脸、服装取自它；不取图中其他内容）',
  '（本次反推你现在看不到这张参考图，不要猜它的内容。）',
  '请把上面这份分工表**逐行照抄**到 `# 0` 段开头（共 2 行：第 1 行照抄「本次生图会提供 1 张参考图：」，后面每条「· 参考图 i = …」也逐条照抄；编号与角色一字不改）',
  '原图不要编进分工表：分工表只列「生图时会贴的参考图」',
  '正文不许写具体内容：脸、服装由参考图 1 决定',
  '只写「取自参考图 N」的归属句与画面关系（占比 / 走向 / 受光 / 褶皱 / 机位）',
  '技能里的读图工具、回显判定理由、保存 txt 等本地流程步骤在本链路不适用。',
], 'L1 核心')
contains(l1Core, '不写它们的具体长相、款式、颜色、角度等细节', 'L1：被替换部位不写具体内容')
lacks(l1Core, '不需要**贴参考图', 'L1：有参考图计划时不说不需要贴')

const l1Default = composed.get('00-default').layers.find((l) => l.id === 'L1').body
contains(l1Default, '本次**不需要**贴参考图', 'L1 默认：明确不需要贴参考图')
contains(l1Default, '正文里不要出现「参考图 N」这类归属句', 'L1 默认：禁止参考图归属句')
lacks(l1Default, '本次生图会提供', 'L1 默认：无分工表')
lacks(l1Default, '逐行照抄', 'L1 默认：不要求照抄')

const l1AllRef = composed.get('04-all-ref').layers.find((l) => l.id === 'L1').body
contains(l1AllRef, '本次生图会提供 3 张参考图：', 'L1 四部位全参考图：3 张')
contains(l1AllRef, '（本次反推你现在看不到这些参考图，不要猜它们的内容。）', 'L1 多张参考图：复数约束句')
contains(l1AllRef, '请把上面这份分工表**逐行照抄**到 `# 0` 段开头（共 4 行：第 1 行照抄「本次生图会提供 3 张参考图：」，后面每条「· 参考图 i = …」也逐条照抄；编号与角色一字不改）', 'L1 多张：照抄行数与首行随计划（4 行，含 3 张表头）')

const l1Own = composed.get('03-clothing-own-ref').layers.find((l) => l.id === 'L1').body
containsAll(l1Own, ['本次生图会提供 2 张参考图：', '· 参考图 1 = 主参考图（脸取自它；不取图中其他内容）', '· 参考图 2 = 服装参考图（服装取自它；不取图中其他内容）', '（共 3 行：第 1 行照抄「本次生图会提供 2 张参考图：」'], 'L1 服装单独')
contains(l1Own, '正文不许写具体内容：脸由参考图 1 决定；服装由参考图 2 决定', 'L1 服装单独：归属编号正确')

const l1Text = composed.get('07-face-text').layers.find((l) => l.id === 'L1').body
contains(l1Text, '本次**不需要**贴参考图', 'L1 只自填：无参考图')
lacks(l1Text, '本次生图会提供', 'L1 只自填：无参考图分工表')

const l1OtherCopy = composed.get('11-other-copy').layers.find((l) => l.id === 'L1').body
containsAll(l1OtherCopy, ['任务是「画面复刻（非人物）」：主体不是人物，按原图如实描述全部六段', '不做人物替换，不写「参考图 N」这类归属句，不需要贴参考图。', '本次没有修改要求：六段全部按原图如实写。'], 'L1 非人物纯复刻')
for (const banned of ['本次生图会提供', '逐行照抄', '逐部位来源表', '人物改图']) lacks(l1OtherCopy, banned, `L1 非人物纯复刻不含「${banned}」`)
const l1OtherMod = composed.get('12-other-modify').layers.find((l) => l.id === 'L1').body
contains(l1OtherMod, '只把用户写到的修改落到对应段落；没提到的方面一律照原图，其余六段照原图如实写。', 'L1 非人物修改：只改点到的部分')
lacks(l1OtherMod, '本次没有修改要求', 'L1 非人物修改：不再说没有修改要求')

/* ============================================================ 五、L2 人物核心口径 */
console.log('\n—— 五、L2 人物核心：换脸 + 换服装（共用主参考图） ——')
const coreL2 = l2Of(core)
const coreBundleL2 = composed.get('02-face-clothing-shared').layers.find((l) => l.id === 'L2').body
check('renderL2 与 compose 的 L2 层正文逐字一致', coreL2 === coreBundleL2)
check('instructionsOf 仍可用且同源', mod.instructionsOf(core) === coreL2)
containsAll(coreL2, [
  '【任务类型 · 人物改图】',
  '逐部位来源表（每个部位只能按它标明的来源写）：',
  '· 脸 = 参考图 1', '· 身材 = 原图', '· 服装 = 参考图 1', '· 姿势 = 原图',
], '逐部位来源表')
const coreFace = lineOf(coreL2, '· 脸（取自参考图 1）：')
containsAll(coreFace, [
  '1.1 段首句必须写锁脸句：「面部与头部完全由参考图 1 决定：',
  '禁止依据文字描述重新设计任何面部特征；若文字描述与参考图 1 冲突，一律以参考图 1 为准，删除冲突的文字。」',
  '1.1 段删掉全部五官具体描述，只保留这句归属与画面关系（脸在原图中的位置、受光与在画面中的占比）',
  '不写脸型、五官、肤色、发际线长什么样。',
], '脸（参考图）')
const coreBody = lineOf(coreL2, '· 身材（原图）：')
contains(coreBody, '1.2 段照原图如实描述体型、肩宽、骨架、身体比例', '身材（原图）')
const coreClothing = lineOf(coreL2, '· 服装（取自参考图 1）：')
containsAll(coreClothing, ['1.4 段只写「服装（款式、颜色、面料、图案）取自参考图 1」', '并保留原图的穿着状态（服装在画面中的占比、走向、受光与褶皱）', '1.4 段删掉原图那件衣服的款式、颜色、面料、图案描述；不写「服装按原图」。'], '服装（参考图）')
const corePose = lineOf(coreL2, '· 姿势（原图）：')
contains(corePose, '1.3 段照原图如实描述整体姿态、身体重心、四肢角度、手部动作、视线方向', '姿势（原图）')

containsAll(coreL2, [
  '取自参考图 1：',
  '· 脸：脸型与五官形状、骨相与下颌线、肤色与皮肤质感、发际线与可辨识的痣疤等特征。',
  '· 服装：款式、颜色、面料、图案、领型与下摆。',
  '不取自参考图 1：图中人物的体型、姿态、神情与妆容；图中的背景、道具、光线、色调、镜头与构图。',
  '原图的服装不再保留：一律按 1.4 段取自参考图 1，不要写「服装按原图」。',
], '取 / 不取清单')
containsAll(coreL2, [
  '6 段必须追加（3–4 条身份锁 + 让步表）：',
  '必须保留：① 面部 100% 取自参考图 1，不得二次创作五官；② 原图的构图、机位、景别、光源方向与色温；③ 原图的背景与道具（**服装不在此列**，按 1.4 段执行，不要写「服装按原图」）；④ 原图的体型与姿势。',
  '严格禁止：改动脸型与五官比例、替换成第二张脸、按文字描述重新设计面部、过度磨皮抹掉皮肤纹理与辨识特征。',
  '冲突优先级：① 身份保真（脸） ＞ ② 光效（光源方向 / 光比 / 色温） ＞ ③ 色彩（色调 / 饱和度 / 色系） ＞ ④ 构图（取景 / 位置 / 裁切）。妆感与皮肤质感可让步，脸不让步。',
  '6.4 写一致性验收：100% 放大后，面部各特征点位置与参考图一致（眼距、鼻宽、唇厚、下颌角、眉形走向），可通过并排比对确认是同一人',
  '让步：服装按参考图 1 的款式、面料与配色执行；在原图不变的身材与姿势下，服装的合身度与褶皱可自然贴合原图姿势；不得为了展示服装改动姿势、体型、构图或光线；妆感与皮肤质感可让步，脸不让步。',
], '身份锁 / 让步表')
check('渲染 L2 含固定 GPT 文体块', coreL2.endsWith(mod.GPT_STYLE_BLOCK))
containsAll(coreL2, ['【文体 · GPT Image 系列】', '自然语言长句', '六段标题保留', '没有 negative prompt 字段', '1500–3000 字'], 'GPT 文体')
lacks(coreL2, '【方言', 'L2 不再有方言块')
lacks(coreL2, '【NSFW', 'NSFW 不处理：L2 不带 NSFW 块')

/* ============================================================ 六、四部位 × 三来源（12 条口径） */
console.log('\n—— 六、逐部位 × 来源（12 条口径，按行断言） ——')
const COMBO = [
  { id: 'face', noun: '脸', text: '鹅蛋脸、高鼻梁', original: ['1.1 段照原图如实描述脸型、五官、肤色、发际线与可辨识特征'], reference: ['1.1 段首句必须写锁脸句：「面部与头部完全由参考图 1 决定', '不写脸型、五官、肤色、发际线长什么样'], textSig: ['按用户意图扩写：「鹅蛋脸、高鼻梁」——以用户文字为准，只补画面衔接与可执行细节，不加用户没说的关键设定', '写进 1.1 段作为该部位描述'] },
  { id: 'body', noun: '身材', text: '高挑匀称', original: ['1.2 段照原图如实描述体型、肩宽、骨架、身体比例'], reference: ['只写「身形比例与体态取自参考图 1」', '不写三围等数字；服装合身度与褶皱允许随新身形自然变化'], textSig: ['按用户意图扩写：「高挑匀称」——以用户文字为准，只补画面衔接与可执行细节，不加用户没说的关键设定', '写进 1.2 段'] },
  { id: 'clothing', noun: '服装', text: '米白针织衫', original: ['1.4 段照原图如实描述款式、颜色、面料、图案、领型、下摆'], reference: ['1.4 段只写「服装（款式、颜色、面料、图案）取自参考图 1」', '1.4 段删掉原图那件衣服的款式、颜色、面料、图案描述；不写「服装按原图」'], textSig: ['按用户意图扩写：「米白针织衫」——以用户文字为准，只补画面衔接与可执行细节，不加用户没说的关键设定', '写进 1.4 段'] },
  { id: 'pose', noun: '姿势', text: '侧身站立', original: ['1.3 段照原图如实描述整体姿态、身体重心、四肢角度、手部动作、视线方向'], reference: ['只写「整体姿态、身体重心、四肢角度与手部动作取自参考图 1」', '不写原图姿态的具体细节，也不写「姿态按原图」', '3 段取景为姿态让步：保持机位与景别，允许人物在画幅内小幅位移'], textSig: ['按用户意图扩写：「侧身站立」——以用户文字为准，只补画面衔接与可执行细节，不加用户没说的关键设定', '写进 1.2–1.3 段'] },
]
for (const combo of COMBO) {
  for (const source of ['original', 'reference', 'text']) {
    const options = person({ [combo.id]: part(source, source === 'text' ? combo.text : '') })
    const l2 = l2Of(options)
    const label = source === 'original' ? '原图' : source === 'reference' ? '取自参考图 1' : '自填'
    const line = lineOf(l2, `· ${combo.noun}（${label}）：`)
    check(`${combo.noun} × ${label}：口径行存在`, line !== '', `· ${combo.noun}（${label}）：`)
    const expected = source === 'original' ? combo.original : source === 'reference' ? combo.reference : combo.textSig
    for (const needle of expected) contains(line, needle, `${combo.noun} × ${label}：${needle.slice(0, 22)}`)
    if (source !== 'reference') lacks(line, '参考图 1', `${combo.noun} × ${label}：不带编号归属句`)
    check(`${combo.noun} × ${label}：来源表写对`, l2.includes(`· ${combo.noun} = ${source === 'reference' ? '参考图 1' : source === 'text' ? '自填' : '原图'}`))
  }
}
const allTextL2 = l2Of(person({ face: part('text', '鹅蛋脸'), body: part('text', '高挑匀称'), clothing: part('text', '白衬衫'), pose: part('text', '侧身站立') }))
for (const text of ['鹅蛋脸', '高挑匀称', '白衬衫', '侧身站立']) contains(allTextL2, `「${text}」`, `全自填：用户文字「${text}」进口径`)
lacks(allTextL2, '本次生图会提供', '全自填：无参考图计划')
lacks(allTextL2, '锁脸句：「面部与头部', '全自填：不发锁脸句')
lacks(allTextL2, '身份锁', '全自填：无身份锁')
lacks(allTextL2, '严格禁止：改动脸型', '全自填：无 A1 禁止项')
check('全自填：仍发让步表（没有任何部位照原图时）', allTextL2.includes('6 段必须追加（让步表）：') && allTextL2.includes('姿态按用户描述不让步'))

/* ============================================================ 七、参考图变化组合（设计稿 P2/P3/P4/P5/P6/P14） */
console.log('\n—— 七、参考图组合与编号派生 ——')
const faceOnlyL2 = l2Of(person({ face: part('reference') }))
const faceOnlyPlan = mod.planReferences(person({ face: part('reference') }))
contains(faceOnlyL2, '取自参考图 1：\n· 脸：脸型与五官形状', '只换脸：取自清单只有脸')
contains(faceOnlyL2, '不取自参考图 1：图中人物的体型、姿态、服装、神情与妆容；', '只换脸：不取清单含体型/姿态/服装')
containsAll(faceOnlyL2, ['③ 原图的服装款式、背景与道具', '④ 原图的体型与姿势', '让步：妆感与皮肤质感可让步，脸不让步。'], '只换脸：保留项与让步')
lacks(faceOnlyL2, '原图的服装不再保留', '只换脸：不触发服装不再保留')
check('只换脸：referenceLabels = [1 主参考图（脸）]', JSON.stringify(mod.referenceLabels(mod.buildDelta(person({ face: part('reference') })))) === JSON.stringify(['1 主参考图（脸）']), JSON.stringify(mod.referenceLabels(mod.buildDelta(person({ face: part('reference') })))))

const clothOwnL2 = l2Of(person({ face: part('reference'), clothing: part('reference', '', true) }))
contains(clothOwnL2, '· 服装（取自参考图 2）：', '服装单独：口径行写参考图 2')
contains(clothOwnL2, '· 脸（取自参考图 1）：', '服装单独：脸写参考图 1')
contains(clothOwnL2, '取自参考图 2：\n· 服装：款式、颜色、面料、图案、领型与下摆。', '服装单独：取自参考图 2 清单')
contains(clothOwnL2, '不取自参考图 2：图中人物的脸、体型、姿态、神情与妆容；', '服装单独：参考图 2 不取人物')
contains(clothOwnL2, '不取自参考图 1：图中人物的体型、姿态、服装、神情与妆容；', '服装单独：参考图 1 不取服装')
contains(clothOwnL2, '原图的服装不再保留：一律按 1.4 段取自参考图 2', '服装单独：原服装按参考图 2 不保留')
contains(clothOwnL2, '1.4 段只写「服装（款式、颜色、面料、图案）取自参考图 2」', '服装单独：1.4 段写参考图 2')
lacks(clothOwnL2, '取自参考图 2」的服装', '服装单独：不写多余的重复')

const allRefL2 = l2Of(person({ face: part('reference'), body: part('reference', '', true), clothing: part('reference'), pose: part('reference', '', true) }))
containsAll(allRefL2, ['· 身材（取自参考图 2）：', '· 姿势（取自参考图 3）：', '只写「身形比例与体态取自参考图 2」', '只写「整体姿态、身体重心、四肢角度与手部动作取自参考图 3」', '④ 体型取自参考图 2；姿态与肢体关系取自参考图 3。', '② 原图的机位高度、景别与光源方向（为呈现姿态允许小幅取景调整）', '姿态按参考图 3 不让步', '服装的合身度与褶皱可随新身形自然变化'], '四部位全参考图')
lacks(allRefL2, '④ 原图的体型与姿势', '四部位全参考图：保留项不再说原图体型/姿势')
lacks(allRefL2, '在原图不变的身材与姿势下', '四部位全参考图：不再用旧让步句')

const clothOnlyL2 = l2Of(person({ clothing: part('reference') }))
lacks(clothOnlyL2, '身份锁', '只换服装：无锁脸 / 身份锁')
lacks(clothOnlyL2, '严格禁止：改动脸型', '只换服装：无 A1 禁止项')
lacks(clothOnlyL2, '冲突优先级', '只换服装：无冲突优先级')
contains(clothOnlyL2, '· 脸（原图）：1.1 段照原图如实描述脸型', '只换服装：脸仍按原图')
contains(clothOnlyL2, '· 服装（取自参考图 1）：', '只换服装：服装 = 参考图 1（不是参考图 2）')
containsAll(clothOnlyL2, ['6 段必须追加（让步表）：', '让步：服装按参考图 1 的款式、面料与配色执行', '不得为了展示服装改动姿势、体型、构图或光线；脸不让步'], '只换服装：让步表但仍无身份锁')

const bodyOnlyL2 = l2Of(person({ body: part('reference') }))
containsAll(bodyOnlyL2, ['· 身材（取自参考图 1）：', '取自参考图 1：\n· 身材：身材比例与体态。', '不取自参考图 1：图中人物的脸、姿态、服装、神情与妆容；', '让步：服装合身度与褶皱可随新身形自然变化；脸不让步。'], '只换身材')
lacks(bodyOnlyL2, '身份锁', '只换身材：无身份锁')
lacks(bodyOnlyL2, '严格禁止：改动脸型', '只换身材：无 A1 禁止项')

const p14 = person({ face: part('text', '鹅蛋脸、高鼻梁'), body: part('reference', '', true), clothing: part('text', '米白针织衫') }, 'moderate')
const p14Plan = mod.planReferences(p14)
check('P14：没有脸参考图，身材单独参考图编为 1（主参考图不占位）', JSON.stringify(p14Plan.map((e) => [e.index, e.kind, mod.referenceSlotLabel(e)])) === JSON.stringify([[1, 'own', '身材参考图']]), JSON.stringify(p14Plan.map((e) => [e.index, e.kind, mod.referenceSlotLabel(e)])))
check('P14：提示 1 张 身材参考图', mod.referenceHintText(p14Plan) === '生图需贴 1 张参考图：1 身材参考图', mod.referenceHintText(p14Plan))
const p14L2 = l2Of(p14)
containsAll(p14L2, ['· 脸 = 自填', '· 身材 = 参考图 1', '· 服装 = 自填', '· 姿势 = 原图', '· 身材（取自参考图 1）：', '按用户意图扩写：「鹅蛋脸、高鼻梁」', '按用户意图扩写：「米白针织衫」', '【NSFW · 中度】'], 'P14 混合')
lacks(p14L2, '身份锁', 'P14：脸=自填不发身份锁')
const p14Bundle = composed.get('13-mixed-own-text')
const p14L3 = p14Bundle.layers.find((l) => l.id === 'L3').body
containsAll(p14L3, ['复刻语言', '1-Subject 身材小节：体型、肩宽、骨架的具体描述（只写参考图 1 的归属句）', '1-Subject 面部小节：按技能自由发挥的面部描写（以用户对脸的文字为准）', '1-Subject 服饰小节：按技能自由发挥的服饰描写（以用户对服装的文字为准）'], 'P14 L3')

/* ============================================================ 八、NSFW 三档 */
console.log('\n—— 八、NSFW 三档（仅人物） ——')
const mildL2 = l2Of(person({ face: part('reference') }, 'mild'))
contains(mildL2, mod.NSFW_LIGHT_BLOCK, '轻度：L2 末尾逐字拼旧 L1 段（新档名）')
containsAll(mildL2, ['【NSFW · 轻度】', '轻度三个动作：', '私拍/私房/酒店 → 摄影棚搭建场景 + 商业时装广告型录', '· 内衣/情趣内衣 → 蕾丝边吊带背心，叠合同色不透明内衬', '· 手抚胸口/手放大腿内侧 → 双臂上举、双手轻扣脑后'], '轻度口径')
for (const banned of ['【NSFW · 重度】', '【NSFW · 中度】', 'L3 极端', 'L2 露骨', 'L1 轻度', '极端', '雕塑 / 剪影']) lacks(mildL2, banned, `轻度不含「${banned}」`)

const moderateL2 = l2Of(person({ pose: part('reference', '', true) }, 'moderate'))
contains(moderateL2, mod.NSFW_MODERATE_BLOCK, '中度：L2 末尾逐字拼旧 L2 段（新档名）')
containsAll(moderateL2, ['【NSFW · 中度】', '中度必须**同时**做四件事', '· 删：所有「身体部位 + 暴露程度」的句子一句不留', '全文压缩 40–60%', '· 裸体/全裸 → 艺术人体研究', '6 段必须写进这句兜底：服装完整覆盖躯干与四肢'], '中度口径')
for (const banned of ['L2 露骨', 'L3 极端', 'L1 轻度', '旧 L2', '【NSFW · 极端】']) lacks(moderateL2, banned, `中度不含「${banned}」`)
lacks(l2Of(person()), 'NSFW', '不处理：L2 无任何 NSFW 说明')
contains(mildL2, '【NSFW · 轻度】', '轻度：NSFW 块位于 L2 内')
check('NSFW 块不进入 L1 / L3 / L5', composed.get('09-nsfw-mild').layers.filter((l) => l.id !== 'L2').every((l) => !l.body.includes('【NSFW')))
const otherNsfw = l2Of(other('改成油画风格', { nsfw: 'moderate' }))
lacks(otherNsfw, '【NSFW', '非人物：NSFW 不生效（不出现 NSFW 块）')
lacks(l2Of(other('', { nsfw: 'mild' })), '【NSFW', '非人物纯复刻：NSFW 不生效')

/* ============================================================ 九、非人物 */
console.log('\n—— 九、非人物：整图复刻 / 一条修改要求 ——')
const n1L2 = l2Of(other())
containsAll(n1L2, ['【任务类型 · 画面复刻（非人物）】', '本次没有修改要求：纯复刻，全部按原图写。'], '非人物纯复刻')
for (const banned of ['逐部位来源表', '按来源表逐项执行', '取自参考图', '· 脸 =', '身份锁', '锁脸句', '必须保留', '1.1 段']) lacks(n1L2, banned, `非人物纯复刻不含「${banned}」`)
const n2 = other('改成油画风格，背景换成海边黄昏，主色调压成暖橙')
const n2L2 = l2Of(n2)
containsAll(n2L2, ['【任务类型 · 画面复刻（非人物）】', '【修改要求】只把下列修改写进对应段落；没提到的方面一律照原图：改成油画风格，背景换成海边黄昏，主色调压成暖橙。', '风格改动写进第 2 段（及其对影调的影响进第 5 段），背景写进第 4 段，色调写进第 5 段，其余照原图。'], '非人物修改要求')
lacks(n2L2, '本次没有修改要求', '非人物修改：不再说纯复刻')
lacks(n2L2, '逐部位来源表', '非人物修改：无四部位口径')
check('修改要求已带句号时不重复加句号', l2Of(other('改成油画风格。')).includes('一律照原图：改成油画风格。'), '两个句号？')
check('修改要求为纯空白时按空处理（纯复刻）', l2Of(other('   ')).includes('本次没有修改要求'), '纯空白未按空处理')
const n2Bundle = composed.get('12-other-modify')
check('非人物：全 system 不含「参考图 1」', !n2Bundle.text.includes('参考图 1') && !n2Bundle.text.includes('参考图 2'))
check('非人物：全 system 不含「本次生图会提供」', !n2Bundle.text.includes('本次生图会提供'))
check('非人物：buildDelta mode = replace（有修改要求）', n2Bundle.delta.mode === 'replace' && n2Bundle.delta.referencePlan.length === 0)
check('非人物纯复刻：buildDelta mode = copy', composed.get('11-other-copy').delta.mode === 'copy')

/* ============================================================ 十、L3 冲突裁决 */
console.log('\n—— 十、L3 冲突裁决（按来源吊销） ——')
const l3Of = (name) => composed.get(name).layers.find((l) => l.id === 'L3').body
const fixedL3 = ['量化描述：hex 色值、百分比、像素级尺寸、精确焦段数字', '段号含义：技能里的「6 段」指它的模板字段，不是本输出协议的 # 0–# 6', '工具步骤：read_image 读图、save_prompt.py 保存 txt、回显判定理由', '标题格式：按技能自拟标题或增删字段']
const l3Default = l3Of('00-default')
for (const fixed of fixedL3) contains(l3Default, fixed, `L3 默认：恒定吊销「${fixed.slice(0, 14)}」`)
lacks(l3Default, '复刻语言', 'L3 默认：全原图不吊销复刻语言')
lacks(l3Default, '1-Subject', 'L3 默认：全原图不吊销任何部位小节')
const l3Core = l3Of('02-face-clothing-shared')
containsAll(l3Core, ['复刻语言：「高度还原」「完全按原图」「逐像素还原」（只针对被替换或自填的部位）', '1-Subject 面部小节：五官、脸型、肤色的具体描述（只写参考图 1 的归属句）', '1-Subject 服饰小节：服装款式 / 面料 / 图案 / 配色的具体描述（只写参考图 1 的归属句）'], 'L3 核心')
lacks(l3Core, '1-Subject 姿态小节', 'L3 核心：姿势原图不吊销姿态小节')
lacks(l3Core, '1-Subject 身材小节', 'L3 核心：身材原图不吊销身材小节')
for (const fixed of fixedL3) contains(l3Core, fixed)
const l3AllRef = l3Of('04-all-ref')
for (const needle of ['1-Subject 面部小节', '1-Subject 身材小节', '1-Subject 服饰小节', '1-Subject 姿态小节']) contains(l3AllRef, needle, `L3 全参考图：${needle}`)
contains(l3AllRef, '（只写参考图 2 的归属句）', 'L3 全参考图：身材写参考图 2')
contains(l3AllRef, '（只写参考图 3 的归属句）', 'L3 全参考图：姿势写参考图 3')
check('L3 全参考图：无「按技能自由发挥」条目', !l3AllRef.includes('按技能自由发挥'))
const l3AllText = l3Of('08-all-text')
for (const partName of ['面部', '身材', '服饰', '姿态']) contains(l3AllText, `1-Subject ${partName}小节：按技能自由发挥的${partName}描写`, `L3 全自填：${partName}以用户文字为准`)
check('L3 全自填：无「只写参考图…的归属句」', !l3AllText.includes('的归属句）'))
const l3FaceText = l3Of('07-face-text')
contains(l3FaceText, '1-Subject 面部小节：按技能自由发挥的面部描写（以用户对脸的文字为准）', 'L3 脸自填')
lacks(l3FaceText, '1-Subject 服饰小节', 'L3 脸自填：不改服饰')
const l3OtherCopy = l3Of('11-other-copy')
for (const fixed of fixedL3) contains(l3OtherCopy, fixed)
lacks(l3OtherCopy, '复刻语言', 'L3 非人物纯复刻：不吊销复刻语言')
lacks(l3OtherCopy, '1-Subject', 'L3 非人物：不吊销技能的四部位小节')
contains(l3Of('12-other-modify'), '复刻语言：「高度还原」「完全按原图」「逐像素还原」（只针对被替换或自填的部位）', 'L3 非人物修改：吊销复刻语言（只针对改到的方面）')
lacks(l3Of('12-other-modify'), '1-Subject', 'L3 非人物修改：不吊销四部位小节')

/* ============================================================ 十一、旧档位 / 方言 / 建议卡清零 */
console.log('\n—— 十一、旧口径清零（全部 14 组 + 渲染器源码出口） ——')
const allText = [...composed.values()].map((b) => b.text).join('\n')
const bannedPatterns = [
  ['旧档位 A1/A2/A3', /\bA[1-3]\b/],
  ['旧档位 B1/B2/B3', /\bB[1-3]\b/],
  ['旧档位 C1/C2/C3', /\bC[1-3]\b/],
  ['旧档位 D1/D2/D3', /\bD[1-3]\b/],
  ['锁脸强度', /锁脸强度/],
  ['方言 / Gemini / Qwen', /方言|Gemini|nano-banana|Qwen/],
  ['建议卡 / 追加要求 / 年龄口径', /建议卡|追加要求|年龄口径/],
  ['旧 NSFW 档名', /L1 轻度|L2 露骨|L3 极端|【NSFW · 极端】|【NSFW 档位/],
  ['卡片行 / 风格卡', /卡片：|推荐卡片/],
]
for (const [name, pattern] of bannedPatterns) {
  const hits = allText.split('\n').filter((line) => pattern.test(line))
  check(`14 组 system 不出现：${name}`, hits.length === 0, hits[0]?.slice(0, 100) ?? '')
}
lacks(coreL2, '【方言 · GPT Image 系列】', '核心 L2：旧「方言 · GPT Image」标题已改成语义为文体的新标签')

/* ============================================================ 十二、技能加载与裁剪 */
console.log('\n—— 十二、技能加载与裁剪 ——')
const skillRoot = await mkdtemp(path.join(tmpdir(), 'dsh-skill-check-'))
await mkdir(path.join(skillRoot, 'references'), { recursive: true })
await writeFile(path.join(skillRoot, 'SKILL.md'), '---\nname: fixture-skill\ndescription: 自检夹具\n---\n\n# 测试技能\n\n## 用途\n\n技能正文标记-SKILL\n\n## 工作流程\n\n### 步骤 1：读图\n\n流程标记-WORKFLOW\n\n## 参考文件\n\n- references/prompt-template.md\n', 'utf8')
await writeFile(path.join(skillRoot, 'references', 'prompt-template.md'), '模板标记-TEMPLATE\n', 'utf8')
await writeFile(path.join(skillRoot, 'references', 'added-later.md'), '后加文件标记-ADDED\n', 'utf8')
mod.setSkillDirOverrideForTests(skillRoot)
const withSkill = await mod.composeSystem(core)
contains(withSkill.text, '技能正文标记-SKILL', '技能：SKILL.md 进了 L4')
contains(withSkill.text, '模板标记-TEMPLATE', '技能：references/prompt-template.md 进了 L4')
contains(withSkill.text, '后加文件标记-ADDED', '技能：references 里新增的文件自动生效')
lacks(withSkill.text, '流程标记-WORKFLOW', '技能：默认裁掉「工作流程」一节')
lacks(withSkill.text, 'agent_created', '技能：frontmatter 被剥掉')
contains(withSkill.text, mod.SKILL_PREAMBLE, 'L4：固定前置声明逐字出现')
check('技能状态：ready 且列出 3 个文件', (await mod.skillStatus()).files.length === 3, JSON.stringify((await mod.skillStatus()).files.map((f) => f.name)))
const noDrop = await mod.loadSkillForPrompt([])
check('裁章节清单留空 = 全文加载', noDrop.text.includes('流程标记-WORKFLOW'), String(noDrop.chars))
const dropped = mod.dropSection('# 测试\n\n## 工作流程\n\n要被裁掉的内容\n\n## 结构\n\n要保留的内容\n', '工作流程')
check('裁剪按章节标题匹配（不按行号）', !dropped.text.includes('要被裁掉的内容') && dropped.text.includes('要保留的内容'))
check('裁剪返回被裁字符数', dropped.chars > 0, String(dropped.chars))
check('frontmatter 剥离只吃开头那一段', mod.stripFrontmatter('---\na: 1\n---\n正文').trim() === '正文')

mod.setSkillDirOverrideForTests(path.join(skillRoot, 'not-exist'))
const missing = await mod.composeSystem(person())
check('技能缺失：不抛错且 system 仍产出', missing.text.includes('【L4 技能背景】'), String(missing.text.length))
contains(missing.text, '技能未加载', '技能缺失：L4 明说没有写作背景')
check('技能缺失：状态如实报 not ready', (await mod.skillStatus()).ready === false)
await rm(skillRoot, { recursive: true, force: true })

mod.setSkillDirOverrideForTests(undefined)
const realSkill = await mod.loadSkillForPrompt()
if (realSkill.status.ready) {
  const l4Chars = realSkill.chars + mod.SKILL_PREAMBLE.length + 2
  check(`真技能：裁剪后 L4 ${l4Chars} 字符 ≤ 预算 2800`, l4Chars <= 2800, `目录 ${realSkill.status.dir}`)
  check('真技能：默认裁掉「工作流程」', realSkill.dropped.some((item) => item.title.includes('工作流程')), JSON.stringify(realSkill.dropped))
  console.log(`        真技能 ${realSkill.status.files.length} 文件 · 裁剪后 ${realSkill.chars} 字符`)
} else {
  console.log('        未装真技能（跳过真技能预算断言；缺失降级已在上面断言）')
}
mod.setSkillDirOverrideForTests(fixtureDir)

/* ============================================================ 十三、版本号 / 引擎门禁 / React 同代 */
console.log('\n—— 十三、版本号与宿主声明 ——')
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
check('界面版本号与 package.json 一致', mod.PLUGIN_VERSION === pkg.version, `界面=${mod.PLUGIN_VERSION} package=${pkg.version}`)
check('engines.dsh 已声明（版本门禁）', typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.trim() !== '', JSON.stringify(pkg.engines ?? null))
const majorOf = (range) => (typeof range === 'string' ? range.match(/\d+/)?.[0] : undefined)
check('React 声明与 devDependencies 同代', majorOf(pkg.peerDependencies?.react) !== undefined && majorOf(pkg.peerDependencies?.react) === majorOf(pkg.devDependencies?.react) && majorOf(pkg.peerDependencies?.['react-dom']) === majorOf(pkg.devDependencies?.['react-dom']), `peer=${pkg.peerDependencies?.react}/${pkg.peerDependencies?.['react-dom']} · dev=${pkg.devDependencies?.react}/${pkg.devDependencies?.['react-dom']}`)

/* ============================================================ 汇总 */
console.log()
if (failures.length > 0) {
  console.error(`${failures.length} 项失败：`)
  for (const line of failures) console.error(`  - ${line}`)
  process.exitCode = 1
} else {
  console.log('规则自检全绿')
}
