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

const failures = []
const written = []
for (const item of CASES) {
  const { text, layers } = await render(item.options)
  const file = path.join(outDir, `${item.name}.txt`)
  let expected
  try {
    expected = await readFile(file, 'utf8')
  } catch {
    expected = undefined
  }
  if (expected === undefined || update) {
    await writeFile(file, text, 'utf8')
    written.push(item.name)
    console.log(`  ${update ? 'WRITE' : 'NEW  '} ${item.name}  ${text.length} 字符  — ${item.note}`)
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
  failures.push({ name: item.name, diff })
  console.log(`  FAIL  ${item.name}  ${text.length} 字符（快照 ${expected.length}）`)
  if (diff !== undefined) {
    console.log(`        第 ${diff.line} 行不同`)
    console.log(`        快照：${diff.expected}`)
    console.log(`        现在：${diff.actual}`)
  }
}

console.log('')
if (failures.length > 0) {
  console.log(`golden 快照不一致：${failures.length} / ${CASES.length} 组（语义改动请显式跑 --update 并写进 CHANGELOG）`)
  process.exit(1)
}
console.log(`golden 快照全绿：${CASES.length} 组${written.length > 0 ? `（重写 ${written.length} 组）` : ''} → ${path.relative(root, outDir)}`)
