/**
 * 反推状态持久化自检（2026-12-19 新参数模型）：断言「手改过 / 旧版本写脏 / 超大」的存档
 * 一律被收敛成能用的值；旧档位存档**参数不换算**、正文与源图保留。
 *
 * 只测纯函数与存储封装（stub 一个 localStorage），不调模型、不用起 DSH。
 * 用法：node scripts/persist-check.mjs
 */
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const mod = await import(pathToFileURL(path.join(root, 'lib', 'index.js')).href)

const {
  coerceReverseOptions,
  coerceReverseSnapshot,
  coerceStoredImage,
  coerceStudioMode,
  defaultReverseOptions,
  optionsEquivalent,
  REVERSE_IMAGE_KEY,
  REVERSE_SNAPSHOT_VERSION,
  REVERSE_STATE_KEY,
  STUDIO_MODE_KEY,
} = mod

const failures = []
function check(name, ok, detail) {
  if (!ok) failures.push(detail === undefined ? name : `${name} —— ${detail}`)
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `  (${detail})`}`)
}

/** 断言相等（浅比较用 JSON）。 */
function equals(name, actual, expected) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  check(name, a === b, `${a} !== ${b}`)
}

/** 构造一组新参数（只改指定部位）。 */
function optionsOf(patch = {}) {
  const base = defaultReverseOptions()
  for (const id of ['face', 'body', 'clothing', 'pose']) {
    if (patch[id] !== undefined) base.parts[id] = { ...base.parts[id], ...patch[id] }
  }
  if (patch.subject !== undefined) base.subject = patch.subject
  if (patch.modifyText !== undefined) base.modifyText = patch.modifyText
  if (patch.nsfw !== undefined) base.nsfw = patch.nsfw
  return base
}

// ============================================================ 默认值

console.log('\n[默认值]')
const base = defaultReverseOptions()
equals('默认主体是人物', base.subject, 'person')
equals('默认四部位：保留原图', ['face', 'body', 'clothing', 'pose'].map((id) => base.parts[id].source), ['original', 'original', 'original', 'original'])
equals('默认自填文字为空', ['face', 'body', 'clothing', 'pose'].map((id) => base.parts[id].text), ['', '', '', ''])
equals('默认不勾单独参考图', ['body', 'clothing', 'pose'].map((id) => base.parts[id].ownRef), [false, false, false])
equals('默认 NSFW 不处理', base.nsfw, '')
equals('默认修改要求为空', base.modifyText, '')
check('默认参数是独立对象（可安全改写）', defaultReverseOptions().parts !== base.parts && defaultReverseOptions().parts.face !== base.parts.face)
equals('旧字段 dialect / person 不会出现在默认值里', [base.dialect, base.person], [undefined, undefined])

// ============================================================ 参数收敛

console.log('\n[参数收敛：坏值不炸]')
equals('subject 非法值退回人物', coerceReverseOptions({ subject: 'robot' }).subject, 'person')
equals('subject 非人物原样保留', coerceReverseOptions({ subject: 'other' }).subject, 'other')
equals('非法 source 退回 original', coerceReverseOptions({ parts: { face: { source: 'AI', text: 'x', ownRef: false } } }).parts.face.source, 'original')
equals('source=reference / text 保留', [coerceReverseOptions({ parts: { face: { source: 'reference' } } }).parts.face.source, coerceReverseOptions({ parts: { face: { source: 'text', text: '鹅蛋脸' } } }).parts.face.source], ['reference', 'text'])
equals('脸不能勾单独参考图（ownRef 被忽略）', coerceReverseOptions({ parts: { face: { source: 'reference', ownRef: true } } }).parts.face.ownRef, false)
equals('身材 / 服装 / 姿势可勾单独参考图', ['body', 'clothing', 'pose'].map((id) => coerceReverseOptions({ parts: { [id]: { source: 'reference', ownRef: true } } }).parts[id].ownRef), [true, true, true])
equals('缺部位时用默认补齐', coerceReverseOptions({ parts: { face: { source: 'reference' } } }).parts.pose, { source: 'original', text: '', ownRef: false })
equals('原始值是 null 也能收敛', coerceReverseOptions(null).subject, 'person')
equals('已删除的旧字段（person/clothing/cards/dialect）不会被复活', [coerceReverseOptions({ person: 'A1', cards: [], dialect: 'gemini', lockStrength: 'strong' }).person, coerceReverseOptions({ person: 'A1' }).cards, coerceReverseOptions({ dialect: 'qwen' }).dialect, coerceReverseOptions({ lockStrength: 'strong' }).lockStrength], [undefined, undefined, undefined, undefined])
equals('自填文字去掉首尾空白', coerceReverseOptions({ parts: { face: { source: 'text', text: '  鹅蛋脸  ' } } }).parts.face.text, '鹅蛋脸')
equals('自填文字截断到 1000', coerceReverseOptions({ parts: { face: { source: 'text', text: 'x'.repeat(1500) } } }).parts.face.text.length, 1000)
equals('修改要求去掉首尾空白', coerceReverseOptions({ subject: 'other', modifyText: '  改成油画风格  ' }).modifyText, '改成油画风格')
equals('修改要求截断到 2000', coerceReverseOptions({ subject: 'other', modifyText: 'x'.repeat(3000) }).modifyText.length, 2000)
equals('nsfw 三档：不处理 / 轻度 / 中度', ['', 'mild', 'moderate'].map((tier) => coerceReverseOptions({ nsfw: tier }).nsfw), ['', 'mild', 'moderate'])
equals('nsfw 旧档位 L1/L2/L3 不再认（退回不处理）', ['L1', 'L2', 'L3'].map((tier) => coerceReverseOptions({ nsfw: tier }).nsfw), ['', '', ''])

// ============================================================ 新旧参数的等价判定

console.log('\n[参数等价判定（参数已改标记）]')
check('同一份选项与自身等价', optionsEquivalent(base, defaultReverseOptions()))
check('改了自填文字 → 不等价', !optionsEquivalent(optionsOf({ face: { source: 'text', text: '鹅蛋脸' } }), optionsOf({ face: { source: 'text', text: '方脸' } })))
check('切走再切回（未启用的 text 残留）仍等价', optionsEquivalent(optionsOf({ face: { source: 'reference', text: '残留' } }), optionsOf({ face: { source: 'reference' } })))
check('未启用的 ownRef 残留不判不等价（source 不是参考图）', optionsEquivalent(optionsOf({ clothing: { source: 'original', ownRef: true } }), defaultReverseOptions()))
check('启用中的 ownRef 改了 → 不等价', !optionsEquivalent(optionsOf({ clothing: { source: 'reference', ownRef: false } }), optionsOf({ clothing: { source: 'reference', ownRef: true } })))
check('人物下改 NSFW 轻度 → 不等价', !optionsEquivalent(optionsOf({ nsfw: 'mild' }), defaultReverseOptions()))
check('非人物只比较 modifyText（四部位与 NSFW 不参与）', optionsEquivalent(
  { subject: 'other', parts: { face: { source: 'reference', text: '', ownRef: false }, body: { source: 'original', text: '', ownRef: false }, clothing: { source: 'original', text: '', ownRef: false }, pose: { source: 'original', text: '', ownRef: false } }, modifyText: '油画', nsfw: '' },
  { subject: 'other', parts: { face: { source: 'text', text: 'x', ownRef: false }, body: { source: 'reference', text: '', ownRef: true }, clothing: { source: 'original', text: '', ownRef: false }, pose: { source: 'original', text: '', ownRef: false } }, modifyText: ' 油画 ', nsfw: 'moderate' },
))
check('旧形状（没有 subject/parts）永远不和新参数判等价', !optionsEquivalent({ person: 'A1', clothing: 'B1', dialect: 'gpt' }, defaultReverseOptions()))
check('undefined（旧结果没存参数）不判不等价', optionsEquivalent(undefined, defaultReverseOptions()))

// ============================================================ 快照收敛

console.log('\n[快照收敛]')
check('非对象返回 undefined（按没有存档处理）', coerceReverseSnapshot('nonsense') === undefined)
check('数组返回 undefined', coerceReverseSnapshot([]) === undefined)
equals('空对象的版本号被写回', coerceReverseSnapshot({}).version, REVERSE_SNAPSHOT_VERSION)
equals('空对象给默认参数（人物 + 四项原图）', [coerceReverseSnapshot({}).options.subject, coerceReverseSnapshot({}).options.parts.face.source], ['person', 'original'])
check('空对象没有结果', coerceReverseSnapshot({}).result === null)
equals('正文为空的 result 当作没有', coerceReverseSnapshot({ result: { text: '   ' } }).result, null)
equals(
  '正文超长截断',
  coerceReverseSnapshot({ result: { text: 'x'.repeat(30000) } }).result.text.length,
  20000,
)
equals(
  '缺 chars 时用正文长度补',
  coerceReverseSnapshot({ result: { text: '四个字' } }).result.chars,
  3,
)
equals(
  'typeSource 非法值退回 none',
  coerceReverseSnapshot({ result: { text: '正文', typeSource: 'magic' } }).result.typeSource,
  'none',
)
equals(
  'warnings 限量 10 条',
  coerceReverseSnapshot({ result: { text: '正文', warnings: Array.from({ length: 20 }, (_, i) => `w${i}`) } }).result.warnings.length,
  10,
)
equals('尺寸缺高时整块丢掉', coerceReverseSnapshot({ meta: { width: 800 } }).meta, null)
equals('尺寸有效时保留', coerceReverseSnapshot({ meta: { width: 800, height: 600, aspect: '4:3' } }).meta, { width: 800, height: 600, aspect: '4:3' })
equals('hasImage 只认布尔', coerceReverseSnapshot({ hasImage: 'yes' }).hasImage, false)

// 新槽位标签：shared/own + 较长 label 原样保留；旧 face/clothing/pose 兼容
const slots = coerceReverseSnapshot({ result: { text: '正文', referenceSlots: [
  { index: 1, role: 'shared', label: '主参考图（脸·身材）', parts: ['face', 'body'] },
  { index: 2, role: 'own', label: '服装参考图', parts: ['clothing'] },
  { index: 3, role: 'face', label: '面部', needFullBody: true },
] } }).result.referenceSlots
equals('新槽位：shared / own 与长标签保住', [slots[0].role, slots[0].label, slots[0].parts, slots[1].label], ['shared', '主参考图（脸·身材）', ['face', 'body'], '服装参考图'])
equals('旧槽位：face/needFullBody 兼容读取', [slots[2].role, slots[2].label, slots[2].needFullBody], ['face', '面部', true])

// 版本 3 旧存档（A/B/C/D 档位 + 建议卡）：参数不换算，回新默认；正文/源图/失败标记保留
equals('存档版本号（改它会清一次参数）', REVERSE_SNAPSHOT_VERSION, 4)
const oldResult = {
  text: '# 0 - 任务目标\n老正文', chars: 12, type: '人像 · 写真', typeSource: 'model', provider: 'p', model: 'm', elapsedMs: 1, warnings: [],
  options: { person: 'A3', clothing: 'B2', locks: ['构图'], dialect: 'gemini' },
  referenceSlots: [{ index: 1, role: 'face', label: '面部', needFullBody: true }, { index: 2, role: 'clothing', label: '服装', needFullBody: false }],
}
const legacy = coerceReverseSnapshot({ version: 3, options: { person: 'A3', clothing: 'B2', locks: ['构图'], nsfw: 'L2', extra: '旧追加要求' }, result: oldResult, hasImage: true, error: { title: '旧失败', detail: '' } })
equals('版本 3 存档：参数重置为新默认（人物 + 四项原图）', [legacy.options.subject, legacy.options.parts.face.source, legacy.options.parts.clothing.source, legacy.options.nsfw, legacy.options.modifyText], ['person', 'original', 'original', '', ''])
equals('版本 3 存档：旧档位字段不存在', [legacy.options.person, legacy.options.dialect, legacy.options.locks], [undefined, undefined, undefined])
equals('版本 3 存档：正文照样保住', legacy.result.text.startsWith('# 0 - 任务目标'), true)
equals('版本 3 存档：旧结果的 options 被丢弃（不拿旧档位当新参数比较）', legacy.result.options, undefined)
equals('版本 3 存档：旧槽位标签可读', legacy.result.referenceSlots.map((s) => s.label), ['面部', '服装'])
equals('版本 3 存档：失败标记 / 有图标记保留', [legacy.error.title, legacy.hasImage], ['旧失败', true])
check('版本 3 存档：新默认与当前选项等价（不误报参数已改）', optionsEquivalent(legacy.result.options, legacy.options))
// 版本 2 存档的 pendingCards 键被忽略
const v2 = coerceReverseSnapshot({ version: 2, options: { person: 'A3', cards: [{ name: '暖阳胶感' }] }, pendingCards: ['portrait-warm-film'] })
equals('版本 2 存档：人物档回默认', v2.options.subject, 'person')
check('版本 2 存档：pendingCards 键被忽略（自动勾选机制已删）', v2.pendingCards === undefined)

// 当前版本：新参数与新结果 options 原样往返；改过参数能判出来
const currentOpts = optionsOf({ face: { source: 'reference' }, clothing: { source: 'reference', ownRef: true }, nsfw: 'mild' })
const currentSnap = coerceReverseSnapshot({
  version: 4,
  options: currentOpts,
  result: { text: '# 0 - 任务目标\n新正文', ...oldResult, options: currentOpts },
})
equals('版本 4：参数保住（reference / ownRef / nsfw）', [currentSnap.options.parts.face.source, currentSnap.options.parts.clothing.ownRef, currentSnap.options.nsfw], ['reference', true, 'mild'])
check('版本 4：结果里的参数保住并与当前参数等价', currentSnap.result.options !== undefined && optionsEquivalent(currentSnap.result.options, currentSnap.options))
check('版本 4：改一个部位后不等价（界面显示「参数已改」）', !optionsEquivalent(currentSnap.result.options, optionsOf({ face: { source: 'reference' }, clothing: { source: 'reference', ownRef: false }, nsfw: 'mild' })))

// ============================================================ 源图收敛

console.log('\n[源图收敛]')
const tinyImage = 'data:image/jpeg;base64,AAAA'
equals('正常 data URL 原样保留', coerceStoredImage(tinyImage), tinyImage)
check('非字符串返回 undefined', coerceStoredImage(42) === undefined)
check('非图片 data URL 被拒', coerceStoredImage('data:text/html;base64,AAAA') === undefined)
check('超限的图被拒（宁可没图，不占满配额）', coerceStoredImage(`data:image/jpeg;base64,${'A'.repeat(2_000_001)}`) === undefined)

// ============================================================ 模式收敛

console.log('\n[模式收敛]')
equals('image 原样保留', coerceStudioMode('image'), 'image')
equals('word 原样保留', coerceStudioMode('word'), 'word')
equals('垃圾退回 word', coerceStudioMode('gallery'), 'word')
equals('undefined 退回 word', coerceStudioMode(undefined), 'word')

// ============================================================ 存取往返（stub localStorage）

console.log('\n[存取往返：stub localStorage]')
const store = new Map()
globalThis.localStorage = {
  get length() { return store.size },
  key: (index) => Array.from(store.keys())[index] ?? null,
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => { store.set(key, String(value)) },
  removeItem: (key) => { store.delete(key) },
  clear: () => { store.clear() },
}

const persist = await import(pathToFileURL(path.join(root, 'lib', 'index.js')).href)
equals('存档键名固定（改键名 = 老数据全丢）', REVERSE_STATE_KEY, 'dsh-creative.reverse.state.v1')
equals('图片键名独立', REVERSE_IMAGE_KEY, 'dsh-creative.reverse.image.v1')
equals('模式键名固定', STUDIO_MODE_KEY, 'dsh-creative.studio.mode.v1')

const roundOpts = optionsOf({ face: { source: 'reference' }, body: { source: 'text', text: '高挑匀称' }, clothing: { source: 'reference', ownRef: true }, nsfw: 'moderate' })
const written = persist.saveReverseSnapshot({
  version: REVERSE_SNAPSHOT_VERSION,
  options: roundOpts,
  result: { text: '# 0 - 任务目标\n正文', chars: 12, type: '人像 · 写真', typeSource: 'model', provider: 'p', model: 'm', elapsedMs: 1234, warnings: [], options: roundOpts, referenceSlots: [{ index: 1, role: 'shared', label: '主参考图（脸）', parts: ['face'] }, { index: 2, role: 'own', label: '服装参考图', parts: ['clothing'] }] },
  meta: { width: 800, height: 600, aspect: '4:3' },
  hasImage: true,
  updatedAt: 1,
})
check('快照写成功', written === true)
const loaded = persist.loadReverseSnapshot()
equals('往返：参数保住', [loaded.options.parts.face.source, loaded.options.parts.body.text, loaded.options.parts.clothing.ownRef, loaded.options.nsfw], ['reference', '高挑匀称', true, 'moderate'])
equals('往返：结果里的参数保住且与当前等价', loaded.result.options !== undefined && optionsEquivalent(loaded.result.options, loaded.options), true)
equals('往返：新槽位标签保住', loaded.result.referenceSlots.map((s) => `${s.index} ${s.label}`), ['1 主参考图（脸）', '2 服装参考图'])
equals('往返：正文保住', loaded.result.text.startsWith('# 0 - 任务目标'), true)
equals('往返：尺寸保住', loaded.meta, { width: 800, height: 600, aspect: '4:3' })
equals('没有图时 image 是空串', loaded.image, '')

check('图写成功', persist.saveReverseImage(tinyImage) === true)
equals('图能读回来', persist.loadReverseImage(), tinyImage)
persist.saveReverseImage(null)
equals('传 null 清掉图', store.has(REVERSE_IMAGE_KEY), false)

persist.saveStudioMode('image')
equals('模式能读回来', persist.loadStudioMode(), 'image')

// 手改坏 JSON：不能抛，按「没有存档」处理
store.set(REVERSE_STATE_KEY, '{ 这不是 JSON')
const broken = persist.loadReverseSnapshot()
equals('坏 JSON 退回默认参数（人物 + 四项原图）', [broken.options.subject, broken.options.parts.pose.source], ['person', 'original'])
check('坏 JSON 没有结果', broken.result === null)

// 存储被禁用（隐私模式）
const saved = globalThis.localStorage
delete globalThis.localStorage
const disabled = persist.loadReverseSnapshot()
equals('没有 localStorage 时返回默认值', disabled.options.subject, 'person')
check('没有 localStorage 时写返回 false', persist.saveReverseSnapshot({
  version: REVERSE_SNAPSHOT_VERSION,
  options: defaultReverseOptions(),
  result: null,
  meta: null,
  hasImage: false,
  updatedAt: 0,
}) === false)
globalThis.localStorage = saved

// ============================================================ 页面加载的运行态判定
//
// 反推现在挂在模块作用域的执行体上；页面刷新 / 关窗仍会打断它 —— 那一次要靠快照里的
// inflight 标记识别成「被中断」，而不是安静地回到空面板。

console.log('\n[页面加载的运行态判定]')
const { resolveBootRun, patchReverseSnapshot, emptyReverseSnapshot, MAX_INTERRUPTED_MS } = mod
const snap = (patch) => ({ ...emptyReverseSnapshot(), ...patch })
const sampleResult = {
  text: '# 0 - 任务目标\n正文',
  chars: 12,
  type: '人像 · 写真',
  typeSource: 'model',
  provider: 'p',
  model: 'm',
  elapsedMs: 1000,
  warnings: [],
}

equals('没有存档 → 空态', resolveBootRun(undefined).kind, 'idle')
equals('有结果 → 成功态', resolveBootRun(snap({ result: sampleResult })).kind, 'done')
equals('有失败 → 失败态', resolveBootRun(snap({ error: { title: '反推超时', detail: '', hint: '' } })).kind, 'error')
equals(
  '中断标记优先于旧结果（跑一半就没了不能被当成上次成功）',
  resolveBootRun(snap({ inflight: { startedAt: 1000 }, result: sampleResult }), 61_000).kind,
  'interrupted',
)
equals(
  '中断态带真实已用秒数',
  resolveBootRun(snap({ inflight: { startedAt: 1000 } }), 61_000).elapsedMs,
  60_000,
)
equals(
  '失败优先于成功（上次是失败的，不该显示旧结果）',
  resolveBootRun(snap({ result: sampleResult, error: { title: '反推超时', detail: '', hint: '' } })).kind,
  'error',
)
equals(
  '太旧的中断标记当作没有（不吓人）',
  resolveBootRun(snap({ inflight: { startedAt: 1000 } }), 1000 + MAX_INTERRUPTED_MS + 1).kind,
  'idle',
)

// 两个写者合并：面板写参数、执行体写结果，谁后写都不许抹掉对方的字段
persist.saveReverseSnapshot({ ...persist.emptyReverseSnapshot() })
persist.patchReverseSnapshot({ options: optionsOf({ nsfw: 'mild', pose: { source: 'text', text: '侧身站立' } }) })
persist.patchReverseSnapshot({ result: sampleResult, inflight: null })
const merged = persist.loadReverseSnapshot()
equals('patch：后写结果不影响已写参数', [merged.options.nsfw, merged.options.parts.pose.text], ['mild', '侧身站立'])
equals('patch：参数写入不抹掉结果', merged.result?.type, '人像 · 写真')
equals('patch：结果写入后中断标记被清掉', merged.inflight, null)

// ============================================================ 生图运行态与报错（2026-11-15）
//
// 契约：生图中切走会卸载面板，但**请求与状态在模块作用域的执行体里**，所以切回来
// 必须还是「正在跑」；刷新/关窗会打断请求，那一次要变成一条**留着原文的报错**，
// 而不是安静地回到空面板。下面断言的就是这条契约的存档一侧：收敛、过期、优先级。

console.log('\n[生图：存档收敛与过期判定]')
const {
  coerceGenerateSnapshot,
  coerceGenerateInflight,
  coerceGenerateError,
  emptyGenerateSnapshot,
  resolveGenerateBoot,
  resolveGenerateBootFor,
  patchGenerateSnapshot,
  loadGenerateSnapshot,
  loadGenerateBootRun,
  saveGenerateSnapshot,
  GENERATE_STATE_KEY,
  GENERATE_SNAPSHOT_VERSION,
  MAX_GENERATE_INTERRUPTED_MS,
  MAX_GENERATE_ERROR_MS,
  MAX_GENERATE_OWNER,
} = mod

equals('生图存档键名固定（改键名 = 老数据全丢）', GENERATE_STATE_KEY, 'dsh-creative.generate.state.v1')
equals('生图存档版本号', GENERATE_SNAPSHOT_VERSION, 1)
equals('中断判定窗口是 30 分钟', MAX_GENERATE_INTERRUPTED_MS, 30 * 60 * 1000)
equals('报错保留窗口是 1 小时', MAX_GENERATE_ERROR_MS, 60 * 60 * 1000)
equals('页面实例 id 上限 64 字符', MAX_GENERATE_OWNER, 64)

check('非对象返回 undefined（按没有存档处理）', coerceGenerateSnapshot('nonsense') === undefined)
check('null 返回 undefined', coerceGenerateSnapshot(null) === undefined)
equals('空对象版本号被写回', coerceGenerateSnapshot({}).version, GENERATE_SNAPSHOT_VERSION)
check('空对象没有在飞标记', coerceGenerateSnapshot({}).inflight === null)
check('空对象没有报错', coerceGenerateSnapshot({}).error === null)
equals('数组当空存档收敛（不炸）', coerceGenerateSnapshot([]).inflight, null)

equals('inflight 缺 startedAt 当没有', coerceGenerateInflight({ prompt: 'x' }), null)
equals('inflight startedAt 非法当没有', coerceGenerateInflight({ startedAt: 'abc' }), null)
equals('inflight startedAt 为 0 当没有', coerceGenerateInflight({ startedAt: 0 }), null)
equals('inflight 认数字字符串（手改 JSON 常见）', coerceGenerateInflight({ startedAt: '1700000000000', prompt: 'p' }), { startedAt: 1700000000000, prompt: 'p', owner: '' })
equals('inflight 提示词超长截断', coerceGenerateInflight({ startedAt: 1, prompt: 'x'.repeat(30000) }).prompt.length, 20000)
equals('inflight 记下发起页面的实例 id（多标签页判归属）', coerceGenerateInflight({ startedAt: 1, owner: 'page-a' }).owner, 'page-a')
equals('inflight 实例 id 超长截断', coerceGenerateInflight({ startedAt: 1, owner: 'x'.repeat(200) }).owner.length, MAX_GENERATE_OWNER)
equals('inflight 缺实例 id 给空串（老存档兼容）', coerceGenerateInflight({ startedAt: 1 }).owner, '')

equals('error 两段都空当没有', coerceGenerateError({ message: '   ', detail: '' }), null)
equals('error 只有 detail 时标题兜底', coerceGenerateError({ detail: 'boom' }).message, '生成失败')
equals('error 标题超长截断', coerceGenerateError({ message: 'x'.repeat(999), detail: 'd' }).message.length, 500)
equals('error 原文超长截断', coerceGenerateError({ message: 'm', detail: 'x'.repeat(30000) }).detail.length, 20000)
equals('error 带上那次生成用的提示词', coerceGenerateError({ message: 'm', detail: 'd', prompt: '一只猫', at: 1000 }).prompt, '一只猫')
equals('error 保住「计费未知」标记', coerceGenerateError({ message: 'm', detail: 'd', billing: 'unknown' }).billing, 'unknown')
check('error 没有标记时不乱写 billing', coerceGenerateError({ message: 'm', detail: 'd' }).billing === undefined)

const genSnap = (patch) => ({ ...emptyGenerateSnapshot(), ...patch })
equals('没有存档 → 空态', resolveGenerateBoot(undefined).kind, 'idle')
equals(
  '有在飞标记 → 中断态（不是空面板）',
  resolveGenerateBoot(genSnap({ inflight: { startedAt: 1000, prompt: '一只猫' } }), 61_000).kind,
  'interrupted',
)
equals(
  '中断态带真实已用毫秒',
  resolveGenerateBoot(genSnap({ inflight: { startedAt: 1000, prompt: '一只猫' } }), 61_000).elapsedMs,
  60_000,
)
equals(
  '中断态带回提示词（「重新生成」要能直接重跑）',
  resolveGenerateBoot(genSnap({ inflight: { startedAt: 1000, prompt: '一只猫' } }), 61_000).prompt,
  '一只猫',
)
equals(
  '中断态带着发起页面的实例 id',
  resolveGenerateBoot(genSnap({ inflight: { startedAt: 1000, prompt: 'x', owner: 'page-a' } }), 61_000).owner,
  'page-a',
)
equals(
  '别人标签页在跑 → 本页不显示中断（否则会重复付费重试）',
  resolveGenerateBootFor(genSnap({ inflight: { startedAt: 1000, prompt: 'x', owner: 'page-a' } }), 'page-b', 61_000).kind,
  'idle',
)
equals(
  '同一个页面实例 → 照旧显示中断',
  resolveGenerateBootFor(genSnap({ inflight: { startedAt: 1000, prompt: 'x', owner: 'page-a' } }), 'page-a', 61_000).kind,
  'interrupted',
)
equals(
  '老存档没有实例 id → 仍按本页中断处理（兼容升级前的数据）',
  resolveGenerateBootFor(genSnap({ inflight: { startedAt: 1000, prompt: 'x', owner: '' } }), 'page-b', 61_000).kind,
  'interrupted',
)
equals(
  '太久的中断标记当没有（30 分钟后不再弹吓人的中断提示）',
  resolveGenerateBoot(genSnap({ inflight: { startedAt: 1000, prompt: 'x' } }), 1000 + MAX_GENERATE_INTERRUPTED_MS + 1).kind,
  'idle',
)
equals(
  '时间戳落在未来（时钟回拨）也当没有',
  resolveGenerateBoot(genSnap({ inflight: { startedAt: 999_000, prompt: 'x' } }), 1000).kind,
  'idle',
)
equals(
  '有在飞标记时**优先**判中断（即使同时留着上次报错）',
  resolveGenerateBoot(genSnap({
    inflight: { startedAt: 61_000, prompt: 'x' },
    error: { message: '旧报错', detail: '', prompt: 'y', at: 60_000 },
  }), 61_500).kind,
  'interrupted',
)
equals(
  '1 小时内的报错 → 报错态（切回来还看得见原文）',
  resolveGenerateBoot(genSnap({ error: { message: '生成失败', detail: '(code: upstream_timeout)', prompt: '一只猫', at: 1_000_000 } }), 1_000_000 + 60_000).kind,
  'error',
)
equals(
  '报错态把原文与提示词一起带回',
  resolveGenerateBoot(genSnap({ error: { message: '生成失败', detail: 'detail', prompt: '一只猫', at: 1_000_000 } }), 1_000_000).failure.detail,
  'detail',
)
equals(
  '超过 1 小时的报错不再糊在舞台上',
  resolveGenerateBoot(genSnap({ error: { message: '生成失败', detail: 'd', prompt: 'x', at: 1_000_000 } }), 1_000_000 + MAX_GENERATE_ERROR_MS + 1).kind,
  'idle',
)

console.log('\n[生图：存取往返]')
store.clear()
check('写成功', saveGenerateSnapshot({
  version: GENERATE_SNAPSHOT_VERSION,
  inflight: { startedAt: 50_000, prompt: '一只穿风衣的猫', owner: 'page-a' },
  error: null,
  updatedAt: 1,
}) === true)
const genLoaded = loadGenerateSnapshot()
equals('往返：在飞标记保住', genLoaded.inflight, { startedAt: 50_000, prompt: '一只穿风衣的猫', owner: 'page-a' })
equals('往返：没有报错', genLoaded.error, null)

// 两个写者（执行体写 inflight/error，加载时读）互不抹掉
patchGenerateSnapshot({ inflight: null, error: { message: '生成失败', detail: '上游超时', prompt: '一只猫', at: 2_000_000 } })
const genPatched = loadGenerateSnapshot()
equals('patch：清 inflight 后报错写进去了', genPatched.error.message, '生成失败')
equals('patch：报错原文保住', genPatched.error.detail, '上游超时')
patchGenerateSnapshot({ inflight: { startedAt: 3_000_000, prompt: '再试一次', owner: 'page-a' } })
equals('patch：新一次在飞不被旧报错顶掉', loadGenerateSnapshot().inflight.startedAt, 3_000_000)

// 手改坏 JSON：不能抛，按空存档处理
store.set(GENERATE_STATE_KEY, '{ 这不是 JSON')
const genBroken = loadGenerateSnapshot()
check('坏 JSON 不抛且当空存档', genBroken.inflight === null && genBroken.error === null)
equals('坏 JSON 的启动态是空态', loadGenerateBootRun(1_000).kind, 'idle')

// 存储被禁用（隐私模式）：写返回 false、读给空态，面板照常可用
const savedAgain = globalThis.localStorage
delete globalThis.localStorage
check('没有 localStorage 时写返回 false', saveGenerateSnapshot(emptyGenerateSnapshot()) === false)
equals('没有 localStorage 时启动态是空态', loadGenerateBootRun(1_000).kind, 'idle')
globalThis.localStorage = savedAgain

// ============================================================ 计费口径
//
// 错误卡片只有两种承诺：「本次未计费」与「上游可能已计费，以账单为准」。
// 说错方向都很难看（说未计费却真扣了钱 / 明明没发出去却吓唬人），
// 所以判定表用离线断言钉死：默认保守（可能已计费），只有明确的前置校验才敢说未计费。

console.log('\n[生图：计费口径]')
const { billingOfCode } = mod

for (const code of ['timeout', 'upstream', 'aborted', 'network', 'unknown', 'bad-shape', 'generate-failed']) {
  equals(`${code} → 可能已计费`, billingOfCode(code), 'unknown')
}
for (const code of ['bad-model', 'bad-prompt', 'bad-id', 'capabilities-unsupported', 'no-key', 'forbidden']) {
  equals(`${code} → 确定未计费`, billingOfCode(code), undefined)
}
// 宿主将来新增 code 时默认保守：宁可多说一句「以账单为准」。
equals('未登记的 code 默认按可能已计费', billingOfCode('some-future-code'), 'unknown')

// ============================================================ 结论

console.log('')
if (failures.length > 0) {
  console.error(`✗ ${failures.length} 项失败：`)
  for (const item of failures) console.error(`  · ${item}`)
  process.exit(1)
}
console.log('✓ 全部通过（反推状态持久化）')
