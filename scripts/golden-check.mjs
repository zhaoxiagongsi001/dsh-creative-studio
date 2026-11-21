/**
 * golden 快照回归：12 组固定参数 → 反推 system → 与快照逐字节比对。
 *
 * 为什么需要它：`rules-check` 那类字面断言可以全绿，而 system 已经悄悄变形
 * （技能升级多了一段、分层顺序被调换、预算超了没人发现）。快照回归是唯一能
 * 抓住「没人想到要断言的那处变化」的手段，代价是语义改动必须**显式**更新快照。
 *
 * 确定性来自两头：
 *   1. 参数固定（`scripts/golden/cases.mjs`）；
 *   2. 技能固定（`scripts/golden/skill-fixture/`，用 `setSkillDirOverrideForTests` 钉死）。
 * 真技能不进快照 —— 否则老板一升级技能，12 组全红，真正该看的语义 diff 被淹没。
 * 真技能的加载情况与 L4 预算由 `rules-check` 单独断言（它会打印实际字节与路径）。
 *
 * 用法：
 *   node scripts/golden-check.mjs                    比对（不一致即退出码 1）
 *   node scripts/golden-check.mjs --update            用当前产物重写快照（语义改动时）
 *   node scripts/golden-check.mjs --dir <目录>         换一个快照目录（冻结基线用）
 *   node scripts/golden-check.mjs --print <case-name>  打印某一组的全文
 *
 * ## 两条否定断言（2026-11-21 批一止血，防 P0-1 复发）
 *
 * 1. **脏串闸门**：产物里出现未替换的 `${…}`、`undefined`、`NaN`、`[object Object]`
 *    任一项，一律**拒绝写盘**（含 `--update`）并 exit 1，同时打印命中行号与整行原文。
 *    来历：2026-11-19 的 P0-1 是「撤销服装档后仍残留 `${bodyFit}`」，而当时的 13 组基线
 *    里有 9 组**已经把脏串烧进快照**——`--update` 是缺陷被二次批准的通道，必须先堵死。
 * 2. **快照缺失不再算通过**：缺了就只写初始基线 + 明确警告，本次按 **fail-with-hint**
 *    判定（exit 1，提示重跑一次确认）。旧实现把「缺失」和 `--update` 并成一档，删掉
 *    基线再跑就等于静默重置基线。选 fail-with-hint 而不是硬 fail 的理由见下面落盘处的注释。
 */
import path from 'node:path'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { CASES } from './golden/cases.mjs'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
const update = args.includes('--update')
const dirAt = args.indexOf('--dir')
const printAt = args.indexOf('--print')
const outDir = dirAt >= 0
  ? path.resolve(root, args[dirAt + 1])
  : path.join(root, 'scripts', 'golden', 'expected')
const fixtureDir = path.join(root, 'scripts', 'golden', 'skill-fixture')

const lib = await import(pathToFileURL(path.join(root, 'lib', 'index.js')).href)
if (typeof lib.setSkillDirOverrideForTests !== 'function') {
  console.error('lib/index.js 没有导出 setSkillDirOverrideForTests —— 先跑 node scripts/build.mjs')
  process.exit(1)
}
lib.setSkillDirOverrideForTests(fixtureDir)

/** 渲染一组。新版有 composeSystem（带 layers），旧版只有 buildSystem。 */
async function render(options) {
  if (typeof lib.composeSystem === 'function') {
    const bundle = await lib.composeSystem(options)
    return { text: bundle.text, layers: Array.isArray(bundle.layers) ? bundle.layers : [], delta: bundle.delta }
  }
  return { text: await lib.buildSystem(options), layers: [], delta: undefined }
}

/** 找出第一处差异（行号 1 起），供报告用。 */
function firstDiff(expected, actual) {
  const a = expected.split('\n')
  const b = actual.split('\n')
  const limit = Math.max(a.length, b.length)
  for (let index = 0; index < limit; index += 1) {
    if (a[index] !== b[index]) {
      return {
        line: index + 1,
        expected: a[index] === undefined ? '（无此行）' : a[index].slice(0, 160),
        actual: b[index] === undefined ? '（无此行）' : b[index].slice(0, 160),
      }
    }
  }
  return undefined
}

/**
 * 产物脏串的四类特征：模板占位符没被替换 / JS 的 `undefined`、`NaN` / 对象被直接
 * 拼进字符串（`String({})` 的结果）。
 *
 * 判定用「前后不能紧挨 ASCII 标识符字符」而不是朴素的 `includes`：
 *  - 中文正文里 `nano-banana` 含 `nan`，忽略大小写的朴素匹配会误伤 13 组里的 3 组；
 *  - `NaN` 大小写敏感，`undefinedX` 之类前缀也是标识符的一部分，不该算；
 *  - `${…}` 放宽到 `\$\{[^}\n]*\}`：占位符里可能有下划线之外的东西，宽一点不漏。
 */
const DIRT_PATTERNS = [
  ['占位符未替换', /\$\{[^}\n]*\}/],
  ['undefined', /(?<![A-Za-z0-9_$])undefined(?![A-Za-z0-9_$])/],
  ['NaN', /(?<![A-Za-z0-9_$])NaN(?![A-Za-z0-9_$])/],
  ['对象被拼成字符串', /\[object Object\]/],
]

/** 逐行找脏串，返回「第几行、哪一类、命中什么、整行原文」。 */
function findDirt(text) {
  const hits = []
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    for (const [kind, pattern] of DIRT_PATTERNS) {
      const match = pattern.exec(lines[index])
      if (match === null) continue
      hits.push({
        line: index + 1,
        kind,
        token: match[0],
        excerpt: lines[index].trim().slice(0, 160),
      })
    }
  }
  return hits
}

/** 脏串报告：行号 + 命中内容 + 整行原文，够直接定位到源头模板。 */
function reportDirt(name, hits, limit = 5) {
  console.log(`  DIRT  ${name}  ${hits.length} 处脏串 —— 拒绝写盘`)
  for (const hit of hits.slice(0, limit)) {
    console.log(`        第 ${hit.line} 行 ${hit.kind}：${hit.token}  ← ${hit.excerpt}`)
  }
  if (hits.length > limit) console.log(`        另有 ${hits.length - limit} 处未展开`)
}

if (printAt >= 0) {
  const name = args[printAt + 1]
  const found = CASES.find((item) => item.name === name)
  if (found === undefined) {
    console.error(`没有这一组：${name}\n可用：${CASES.map((item) => item.name).join('、')}`)
    process.exit(1)
  }
  const { text, layers } = await render(found.options)
  console.log(text)
  if (layers.length > 0) {
    console.log('\n--- layers ---')
    for (const layer of layers) console.log(`${layer.id}  ${String(layer.chars).padStart(5)} 字符  ${layer.budget}`)
  }
  process.exit(0)
}

await mkdir(outDir, { recursive: true })

const diffFailures = []
const dirtFailures = []
const missingFailures = []
const written = []
for (const item of CASES) {
  const { text, layers } = await render(item.options)

  // —— 脏串闸门（写盘前 + 比对前）：脏产物不落盘、也不参与比对 ——
  // 放在 update 之前，`--update` 同样拦得住；放在读快照之前，脏产物不会去污染基线。
  const dirt = findDirt(text)
  if (dirt.length > 0) {
    dirtFailures.push(item.name)
    reportDirt(item.name, dirt)
    continue
  }

  const file = path.join(outDir, `${item.name}.txt`)
  let expected
  try {
    expected = await readFile(file, 'utf8')
  } catch {
    expected = undefined
  }

  if (expected === undefined) {
    await writeFile(file, text, 'utf8')
    if (update) {
      written.push(item.name)
      console.log(`  WRITE ${item.name}  ${text.length} 字符  — ${item.note}`)
      continue
    }
    /**
     * 快照缺失 = fail-with-hint，绝不算通过（2026-11-21 批一止血）。
     *
     * 旧实现把「缺失」和 `--update` 并成一档写盘后 `continue`：删掉基线再跑一次，
     * 基线就被当前产物静默重置，产物错了也全绿，P0-1 的脏串正是这样进了 9 组基线。
     *
     * 这里仍然落盘（新增一组用例时，第一次跑要能生成初始基线，否则每次都得先手动
     * `--update`，反而把更强的写盘通道逼成常态），但本次计入失败并 exit 1，提示重跑
     * 一次确认比对通过 —— 谁删了基线，谁就必须看到红色的那一次。
     */
    missingFailures.push(item.name)
    console.log(`  NEW?  ${item.name}  ${text.length} 字符（快照缺失，已写初始基线，但本次不算通过）`)
    console.log('        请重跑一次确认比对通过；若这是新增用例，把新基线一起提交')
    continue
  }

  if (update) {
    await writeFile(file, text, 'utf8')
    written.push(item.name)
    console.log(`  WRITE ${item.name}  ${text.length} 字符  — ${item.note}`)
    continue
  }

  if (expected === text) {
    const budget = layers.length === 0
      ? ''
      : `  [${layers.map((layer) => `${layer.id}:${layer.chars}`).join(' ')}]`
    console.log(`  ok    ${item.name}  ${text.length} 字符${budget}`)
    continue
  }
  const diff = firstDiff(expected, text)
  diffFailures.push({ name: item.name, diff })
  console.log(`  FAIL  ${item.name}  ${text.length} 字符（快照 ${expected.length}）`)
  if (diff !== undefined) {
    console.log(`        第 ${diff.line} 行不同`)
    console.log(`        快照：${diff.expected}`)
    console.log(`        现在：${diff.actual}`)
  }
}

console.log('')
if (dirtFailures.length + missingFailures.length + diffFailures.length > 0) {
  if (dirtFailures.length > 0) {
    console.log(`产物脏串：${dirtFailures.length} / ${CASES.length} 组（已拒绝写盘）—— 先修源头；脏串状态下 --update 也写不进去`)
  }
  if (missingFailures.length > 0) {
    console.log(`快照缺失：${missingFailures.length} / ${CASES.length} 组（已写初始基线，按 fail-with-hint 判失败，重跑即可确认）`)
  }
  if (diffFailures.length > 0) {
    console.log(`golden 快照不一致：${diffFailures.length} / ${CASES.length} 组（语义改动请显式跑 --update 并写进 CHANGELOG）`)
  }
  process.exit(1)
}
console.log(`golden 快照全绿：${CASES.length} 组${written.length > 0 ? `（重写 ${written.length} 组）` : ''} → ${path.relative(root, outDir)}`)
