/**
 * 面板性能探针（零依赖，可重复跑）。
 *
 * 为什么需要它：这次 v0.5 的性能目标不是「感觉快了」，而是三个可复现的数字 ——
 *
 *   1. 缩略图覆盖率：`thumbs/` 里有几张、总计多少字节；
 *   2. 历史条一次挂载的真实字节：`/history` + 采样 N 张 `?thumb=1`，按平均值外推；
 *   3. 宿主响应时间：`/history` 冷/热两次，避免把 page cache 的功劳算进优化。
 *
 * 用法：
 *   node scripts/perf-probe.mjs                      # 只看磁盘侧
 *   node scripts/perf-probe.mjs --http http://127.0.0.1:5506/dsh-creative
 *   node scripts/perf-probe.mjs --samples 12         # 多采样几张缩略图
 *
 * 输出一份 JSON（给报告留证）+ 一段人读摘要。只读：不生成缩略图、不改索引。
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

const args = process.argv.slice(2)
const argOf = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}

const base = argOf('--http', '')
const samples = Math.max(1, Number(argOf('--samples', '8')) || 8)
const home = process.env.DSH_IMAGEGEN_HOME?.trim() !== undefined && process.env.DSH_IMAGEGEN_HOME.trim() !== ''
  ? path.resolve(process.env.DSH_IMAGEGEN_HOME.trim())
  : path.join(os.homedir(), '.dsh', 'dsh-imagegen-panel')

/** 目录总字节与文件数；目录不存在时返回 0。 */
async function dirStats(dir) {
  try {
    const names = await readdir(dir)
    let bytes = 0
    for (const name of names) {
      try {
        const info = await stat(path.join(dir, name))
        if (info.isFile()) bytes += info.size
      } catch {
        // 单个文件被并发删除时忽略
      }
    }
    return { files: names.length, bytes }
  } catch {
    return { files: 0, bytes: 0 }
  }
}

/** 带耗时的 GET。 */
async function timedGet(url) {
  const started = performance.now()
  const response = await fetch(url, { cache: 'no-store' })
  const buffer = Buffer.from(await response.arrayBuffer())
  return { ms: Math.round(performance.now() - started), bytes: buffer.byteLength, status: response.status, type: response.headers.get('content-type') ?? '' }
}

const out = await dirStats(path.join(home, 'out'))
const thumbs = await dirStats(path.join(home, 'thumbs'))
const indexInfo = await stat(path.join(home, 'index.json')).catch(() => undefined)

const report = {
  at: new Date().toISOString(),
  dataDir: home,
  originals: out,
  thumbs,
  indexBytes: indexInfo?.size ?? 0,
  missingThumbs: Math.max(0, out.files - thumbs.files),
  http: null,
}

if (base !== '') {
  const historyUrl = `${base.replace(/\/+$/, '')}/history`
  const cold = await timedGet(historyUrl)
  const warm = await timedGet(historyUrl)
  const payload = JSON.parse(Buffer.from(await (await fetch(historyUrl)).arrayBuffer()).toString('utf8'))
  const ids = (payload.images ?? []).slice(0, samples).map((item) => item.id)
  const measured = []
  for (const id of ids) {
    try {
      const one = await timedGet(`${base.replace(/\/+$/, '')}/image/${id}?thumb=1`)
      measured.push({ id, ...one })
    } catch (error) {
      measured.push({ id, error: error instanceof Error ? error.message : String(error) })
    }
  }
  const ok = measured.filter((item) => item.error === undefined)
  const avgBytes = ok.length === 0 ? 0 : Math.round(ok.reduce((sum, item) => sum + item.bytes, 0) / ok.length)
  const avgMs = ok.length === 0 ? 0 : Math.round(ok.reduce((sum, item) => sum + item.ms, 0) / ok.length)
  report.http = {
    history: { coldMs: cold.ms, warmMs: warm.ms, bytes: warm.bytes, items: (payload.images ?? []).length },
    thumbs: measured,
    avgThumbBytes: avgBytes,
    avgThumbMs: avgMs,
    // 一次「全部历史」挂载的估算字节（不是首屏，首屏只加载视口内的，但这是上限与回归基线）
    projectedAllBytes: avgBytes * (payload.images ?? []).length,
  }
}

console.log(JSON.stringify(report, null, 2))

const mb = (bytes) => `${(bytes / 1024 / 1024).toFixed(1)} MB`
console.log('\n=== 摘要 ===')
console.log(`原图 ${out.files} 张 / ${mb(out.bytes)}；缩略图 ${thumbs.files} 张 / ${mb(thumbs.bytes)}；缺缩略图 ${report.missingThumbs} 张`)
if (report.http !== null) {
  console.log(`/history：冷 ${report.http.history.coldMs} ms · 热 ${report.http.history.warmMs} ms · ${report.http.history.bytes} B / ${report.http.history.items} 项`)
  console.log(`?thumb=1：均 ${report.http.avgThumbMs} ms / ${report.http.avgThumbBytes} B（采样 ${report.http.thumbs.length} 张）`)
  console.log(`全部历史一次挂载估算：${mb(report.http.projectedAllBytes)}`)
}
