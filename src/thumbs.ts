/**
 * 缩略图（历史条用的 160px 小图）。
 *
 * ## 为什么需要
 *
 * 2026-11-17 实测：老板的历史图 **146 张、共 283 MB**（平均 1.9 MB、最大 6.3 MB），
 * 而历史条里的缩略图只有 **76px** —— 每次打开面板都要把这 283 MB 原图下载一遍，
 * 这就是「生图页图片加载慢」的真正原因（不是接口慢，是字节太多）。
 *
 * 用本机已有的 **ffmpeg** 缩到 160px 宽（`:1` 保持比例）：实测 1454 KB → **8.2 KB**，
 * 约 180 倍。缩略图落盘缓存，一张只生成一次。
 *
 * ## 纪律
 *
 * 1. **不在请求路径上阻塞**：`/image/<id>?thumb=1` 有缓存就回缩略图；没有就**回原图**
 *    （用户照常看到图）并把生成任务丢进队列，下次再访问就是小图。
 * 2. **一次只跑一个 ffmpeg**：生成一张约 0.3–0.6 秒，并发开一堆会把 CPU 打满。
 * 3. **ffmpeg 不在就静默降级**：拿不到可执行文件 / 返回非 0 → 当作「没有缩略图」，
 *    调用方回原图，功能不受影响（老板机器上 ffmpeg 来自 winget，换机器可能没有）。
 */
import { spawn } from 'node:child_process'
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { imageOutDir } from './config-store.ts'

/** 缩略图宽度（设备像素 2x 下覆盖 76px 显示 + 余量）。 */
export const THUMB_WIDTH = 160

/** 缩略图质量（ffmpeg `-q:v`，2 最好 31 最差；6 在 8KB 级别观感够用）。 */
const THUMB_QUALITY = 6

/** 同时允许几个 ffmpeg 进程。1 就够：生成是后台行为，不需要吞吐。 */
const CONCURRENCY = 1

/** 缩略图目录（`~/.dsh/dsh-creative-panel/thumbs/`）。 */
export function thumbDir(): string {
  return path.join(path.dirname(imageOutDir()), 'thumbs')
}

/** 某张图的缩略图绝对路径（约定的文件名，不含扩展名歧义）。 */
export function thumbPathOf(id: string): string {
  return path.join(thumbDir(), `${id}.jpg`)
}

/**
 * 取缩略图字节（**只读缓存，不触发生成**）。
 *
 * 路由层的顺序是：先问这个 → 有就回小图；没有就回原图 + 把生成排进队列。
 * 这样任何情况下用户都不会因为「缩略图还没生成」而看不到图。
 *
 * @param id - 图片 id。
 * @returns 缩略图字节；没有缓存 / 读失败时 undefined。
 */
/** 最近读过的缩略图（OS page cache 之外再兜一层：历史条滚动会反复请求同一批）。 */
const thumbCache = new Map<string, Buffer>()
/** 缓存上限：一张 8 KB，200 张约 1.6 MB，足够覆盖一屏来回滚。 */
const THUMB_CACHE_LIMIT = 200

export async function readThumbBytes(id: string): Promise<Buffer | undefined> {
  const cached = thumbCache.get(id)
  if (cached !== undefined) return cached
  try {
    const bytes = await readFile(thumbPathOf(id))
    if (thumbCache.size >= THUMB_CACHE_LIMIT) {
      const oldest = thumbCache.keys().next()
      if (oldest.done !== true) thumbCache.delete(oldest.value)
    }
    thumbCache.set(id, bytes)
    return bytes
  } catch {
    return undefined
  }
}

/** 队列里等着生成的 id（去重）+ 正在生成的数量。 */
const pending: string[] = []
const queued = new Set<string>()
let running = 0
/**
 * ffmpeg 不可用时的静默期。
 *
 * 找不到可执行文件就每个请求都 spawn 一次是浪费；但也不能一票否决到重启 ——
 * 老板可能中途装上 ffmpeg。所以静默 5 分钟后再试。
 */
const FFMPEG_RETRY_MS = 5 * 60_000
let ffmpegRetryAt = 0
const ffmpegUsable = (): boolean => Date.now() >= ffmpegRetryAt

/** 跑一次 ffmpeg：成功返回 true。 */
function runFfmpeg(source: string, target: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    let timeout: ReturnType<typeof setTimeout> | undefined
    const done = (ok: boolean): void => {
      if (settled) return
      settled = true
      if (timeout !== undefined) clearTimeout(timeout)
      resolve(ok)
    }
    try {
      const child = spawn(
        'ffmpeg',
        ['-y', '-loglevel', 'error', '-i', source, '-vf', `scale=${THUMB_WIDTH}:-1`, '-q:v', String(THUMB_QUALITY), target],
        { windowsHide: true, stdio: 'ignore' },
      )
      child.on('error', () => {
        ffmpegRetryAt = Date.now() + FFMPEG_RETRY_MS
        done(false)
      })
      child.on('close', (code) => { done(code === 0) })
      /*
       * 兜底：超大图在慢盘上偶尔会久，20 秒还没完就放弃这一次。
       * 这里**必须 kill**：只 resolve 不管子进程的话，ffmpeg 还在后台跑，
       * 甚至会在我们删掉临时文件之后继续往里写（OCR 评审 M1）。
       */
      timeout = setTimeout(() => {
        child.kill()
        done(false)
      }, 20_000)
      timeout.unref?.()
    } catch {
      ffmpegRetryAt = Date.now() + FFMPEG_RETRY_MS
      done(false)
    }
  })
}

/** 生成一张缩略图（先写临时文件再改名，避免半截文件被当成缓存）。 */
async function generateThumb(id: string, source: string): Promise<void> {
  const target = thumbPathOf(id)
  const temp = `${target}.tmp-${process.pid}-${Date.now()}.jpg`
  try {
    await mkdir(thumbDir(), { recursive: true })
    const ok = await runFfmpeg(source, temp)
    if (!ok) {
      await rm(temp, { force: true })
      return
    }
    await rename(temp, target)
  } catch {
    await rm(temp, { force: true }).catch(() => {})
  }
}

/** 队列泵：一次跑一个，跑完接下一个。 */
function pump(): void {
  if (running >= CONCURRENCY || pending.length === 0 || !ffmpegUsable()) return
  const next = pending.shift()
  if (next === undefined) return
  running += 1
  void (async () => {
    try {
      await generateThumb(next.id, next.source)
    } finally {
      queued.delete(next.id)
      running -= 1
      pump()
    }
  })()
}

/**
 * 把一张图排进「生成缩略图」队列（幂等：同一 id 只排一次）。
 *
 * @param id - 图片 id。
 * @param source - 原图绝对路径。
 */
export function queueThumb(id: string, source: string): void {
  if (!ffmpegUsable() || queued.has(id)) return
  queued.add(id)
  pending.push({ id, source })
  pump()
}

/**
 * 后台补齐：把还没有缩略图的历史图排进队列。
 *
 * 宿主启动后跑一次即可 —— 老图（升级前生成的）没有缩略图，补齐之后打开面板才快。
 * 只排前 `limit` 张（默认 200，与索引上限一致），避免历史特别长时无谓消耗。
 *
 * @param entries - 索引里的图片（含 id 与 savedPath）。
 * @param limit - 最多处理多少张。
 * @returns 实际排进队列的张数。
 */
export async function backfillThumbs(
  entries: readonly { id: string; savedPath: string }[],
  limit = 200,
): Promise<number> {
  let queuedCount = 0
  for (const entry of entries.slice(0, limit)) {
    const target = thumbPathOf(entry.id)
    let fresh = false
    try {
      const [thumbStat, sourceStat] = await Promise.all([stat(target), stat(entry.savedPath)])
      // 原图比缩略图新 = 缩略图过期（理论上不会，但重出同名图时会），重新生成。
      fresh = thumbStat.mtimeMs >= sourceStat.mtimeMs
    } catch {
      fresh = false
    }
    if (fresh) continue
    queueThumb(entry.id, entry.savedPath)
    queuedCount += 1
  }
  return queuedCount
}
