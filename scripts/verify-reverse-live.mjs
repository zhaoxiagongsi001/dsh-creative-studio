/**
 * 真机反推验证（v0.3.0 起）：用真实人像打 DSH 的 `/dsh-creative/reverse`，
 * 在**真实宿主进程**里验三件离线测不出来的事：
 *
 * 1. 新链路真的被加载了（响应里带 `referencePlan` / `mode` 这些 v0.3.0 才有的字段）；
 * 2. 参考图分工表与编号真的出现在提示词里（需求 FR-7.2），且编号与 Δ 一致；
 * 3. 替换维度真的只写归属句（不描述原图衣服），不会退回「按原图」。
 *
 * 为什么不用离线自检代替：`attachments.saveImages` / `llm.stream` / 多模态 ImageBlock
 * 只有真宿主里才有；而「宿主是否加载了新构建」更是只有真机能回答。
 *
 * 用法：node scripts/verify-reverse-live.mjs [port] [--cookie="a=b; c=d"]
 *   端口默认 14249，也可以用环境变量 `DSH_WEB_PORT` 给；首次位置参数才是端口
 *   （`--cookie=...` 不会被当成端口）。
 *   **鉴权（0.3.0 起）**：DSH 的 Web 服务要求浏览器同款 Cookie，裸 POST 会吃 401。
 *   Cookie 可以用 `--cookie=` 传，也可以放环境变量 `DSH_WEB_COOKIE`。取法：DSH 窗口内
 *   DevTools（Ctrl+Shift+I）→ Application → Cookies → 复制本站点的 `name=value; ...` 串。
 *   脚本先用 `/dsh-creative/health` 探一次鉴权（不花钱），401 就报办法直接退出，
 *   不会白烧两次模型调用。
 * 输入图：`probe/A-baseline.png`（真实人像）。
 * 费用：两次聊天模型调用（反推是文本输出，不产生生图费用）。
 */
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const args = process.argv.slice(2)
/** 位置参数是端口；`--cookie=...` 这类开关不算（否则会拼出 `127.0.0.1:--cookie=…`）。 */
const port = args.find((item) => !item.startsWith('--')) ?? process.env.DSH_WEB_PORT ?? '14249'
const base = `http://127.0.0.1:${port}`

/** 浏览器同款 Cookie：`--cookie=` 优先，其次环境变量（0.3.0 起 Web 服务要求鉴权）。 */
const cookie = (() => {
  const flag = process.argv.slice(2).find((item) => item.startsWith('--cookie='))
  const fromFlag = flag === undefined ? '' : flag.slice('--cookie='.length)
  return (fromFlag || process.env.DSH_WEB_COOKIE || '').trim()
})()

/** 带鉴权的请求头。没有 Cookie 时保持原样（老版本 DSH 不需要）。 */
function headersOf(extra = {}) {
  return cookie === '' ? extra : { ...extra, cookie }
}

// 鉴权探测：先打一次 health（不产生模型调用）。401 就把办法讲清楚，别等两次反推都失败。
const probe = await fetch(`${base}/dsh-creative/health`, { headers: headersOf() }).catch(() => undefined)
if (probe === undefined) {
  console.error(`\n[dsh-creative] 连不上 ${base}：DSH 没在跑，或者端口不是 ${port}。`)
  console.error('端口以 DSH 启动地址为准，显式传进来：node scripts/verify-reverse-live.mjs <port>')
  process.exit(1)
}
if (probe.status === 401) {
  console.error(`\n[dsh-creative] ${base} 要求鉴权（HTTP 401）：脚本没有浏览器的登录态。`)
  console.error('取 Cookie 后在同一个终端重跑：')
  console.error('  DevTools（Ctrl+Shift+I）→ Application → Cookies → 复制本站点 name=value; ... 串')
  console.error('  DSH_WEB_COOKIE="a=b; c=d" node scripts/verify-reverse-live.mjs 14249')
  console.error('  或 node scripts/verify-reverse-live.mjs 14249 --cookie="a=b; c=d"')
  process.exit(1)
}
const png = await readFile(path.join(root, 'probe', 'A-baseline.png'))
const imageDataUrl = `data:image/png;base64,${png.toString('base64')}`

const checks = []
function check(name, ok, detail) {
  checks.push({ name, ok, detail })
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `  (${detail})`}`)
}

/** 打一次反推。 */
async function reverse(options) {
  const startedAt = Date.now()
  const response = await fetch(`${base}/dsh-creative/reverse`, {
    method: 'POST',
    headers: headersOf({ 'content-type': 'application/json' }),
    body: JSON.stringify({ images: { source: imageDataUrl }, options }),
  })
  const body = await response.json().catch(() => ({}))
  return { status: response.status, elapsedMs: Date.now() - startedAt, body }
}

const baseOptions = {
  redraw: 'D2',
  lockStrength: 'medium',
  locks: ['构图', '光线', '姿态', '色调'],
  nsfw: '',
  dialect: 'gpt',
  cards: [],
}

// ============================================================ 用例一：A1 + B2（AC-2：脸与衣服都走参考图）

console.log(`\n=== A1 + B2（换脸 + 换衣）→ POST ${base}/dsh-creative/reverse ===`)
const replace = await reverse({ ...baseOptions, person: 'A1', clothing: 'B2' })
const rt = typeof replace.body.text === 'string' ? replace.body.text : ''

check('HTTP 200', replace.status === 200, String(replace.status))
check('ok=true', replace.body.ok === true, `${replace.body.ok} ${replace.body.code ?? ''} ${replace.body.message ?? ''}`)
check('v0.3.0 新字段存在（宿主确实加载了新构建）', replace.body.mode !== undefined && Array.isArray(replace.body.referencePlan),
  `mode=${replace.body.mode} plan=${JSON.stringify(replace.body.referencePlan)}`)
check('模式判定为替换', replace.body.mode === 'replace', String(replace.body.mode))
check('分工 2 张：1 面部 / 2 服装',
  JSON.stringify(replace.body.referenceLabels) === JSON.stringify(['1 面部', '2 服装']),
  JSON.stringify(replace.body.referenceLabels))
check('参数区提示文案可用', replace.body.referenceHint === '生图需贴 2 张参考图：1 面部 · 2 服装', String(replace.body.referenceHint))
check('提示词里有分工表（≥2 行「参考图 N =」）',
  (rt.match(/参考图\s*\d\s*=/g) ?? []).length >= 2,
  String((rt.match(/参考图\s*\d\s*=/g) ?? []).length))
check('服装归属到参考图 2（编号与 Δ 一致）', /取自参考图\s*2/.test(rt), rt.slice(0, 80))
check('没有退回「按原图服装」', !/服装[^\n]{0,20}按原图/.test(rt) && !rt.includes('即本图'))
check('没有已删概念（态 1 / 多图分工 / 服饰参考图）', !/态 1|态 2|【多图分工】|服饰参考图/.test(rt))
check('正文以 # 0 开头（元信息已剥离）', rt.trimStart().startsWith('# 0'), rt.trimStart().slice(0, 30))
check('正文 >200 字', rt.length > 200, `${rt.length} 字`)
check('耗时合理（<180s）', replace.elapsedMs < 180_000, `${(replace.elapsedMs / 1000).toFixed(1)}s`)

// ============================================================ 用例二：A3（AC-5：只 1 张人物图，姿态同源）

console.log('\n=== A3（整身换人）===')
const a3 = await reverse({ ...baseOptions, person: 'A3', pose: 'C1' })
const at = typeof a3.body.text === 'string' ? a3.body.text : ''

check('HTTP 200', a3.status === 200, String(a3.status))
check('ok=true', a3.body.ok === true, `${a3.body.ok} ${a3.body.code ?? ''} ${a3.body.message ?? ''}`)
check('分工 1 张，标签为「人物」（A3 需要全身）',
  JSON.stringify(a3.body.referenceLabels) === JSON.stringify(['1 人物']),
  JSON.stringify(a3.body.referenceLabels))
check('提示词里写「参考图 1」且不出现参考图 2/3', /参考图\s*1/.test(at) && !/参考图\s*[23]/.test(at), at.slice(0, 80))
check('姿态写明取自同一张人物图', /姿态[^\n]{0,60}参考图\s*1/.test(at), at.slice(0, 80))

// ============================================================ 汇总

const failed = checks.filter((item) => !item.ok)
await writeFile(
  path.join(root, 'probe', 'verify-reverse-live.json'),
  JSON.stringify({
    port,
    replace: {
      status: replace.status,
      elapsedMs: replace.elapsedMs,
      mode: replace.body.mode,
      labels: replace.body.referenceLabels,
      hint: replace.body.referenceHint,
      chars: rt.length,
      textHead: rt.slice(0, 600),
    },
    a3: {
      status: a3.status,
      elapsedMs: a3.elapsedMs,
      labels: a3.body.referenceLabels,
      chars: at.length,
      textHead: at.slice(0, 600),
    },
    checks,
  }, null, 2),
  'utf8',
)
console.log(`\n${checks.length - failed.length}/${checks.length} 通过；结果写入 probe/verify-reverse-live.json`)
if (failed.length > 0) process.exitCode = 1
