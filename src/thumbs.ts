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
 * 3. **ffmpeg 不在就降级，但绝不再静默**（2026-11-29 修）：拿不到可执行文件只是
 *    「这一轮没有缩略图」，必须留下一条能查的日志。
 *
 * ## 2026-11-29 修：164 张排在队列里、0 张产出
 *
 * 本机取证（2026-11-29 12:12）：宿主日志只有「缩略图补齐已排入队列：164 张」，
 * `thumbs/` 里 0 个文件，**之后没有任何缩略图日志、也没有错误**。两个死点：
 *
 *  1. 原来 `spawn('ffmpeg')` 靠宿主进程的 PATH。桌面版启动的宿主 PATH 里没有 ffmpeg，
 *     Node 抛的是子进程的 `error` 事件（`code = ENOENT`），我们把它当成「没有 ffmpeg」
 *     吞掉 —— 日志就停在那句「已排入队列」。而 `D:\DSH\tools\ffmpeg\bin\ffmpeg.exe`
 *     其实在用户 PATH 里、单张 7 MB 图 294 ms 就能出 17 KB 的缩略图。
 *  2. 静默期（5 分钟）只在**有请求进来**时才被检查，队列自己不会醒 —— 条目永远卡在
 *     pending 里，等下一次打开面板也没用（`queueThumb` 对已在队列的 id 直接 return）。
 *
 * 现在：{@link resolveFfmpeg} 自己解析可执行文件的**绝对路径**（`DSH_FFMPEG_PATH`
 * → PATH 逐目录 + PATHEXT → 常见安装目录）；队列用单一定时器自愈（静默期到点自己
 * pump）；单张失败按 1s/5s/30s 退避重试、不丢条目；卸载时定时器与在跑的进程都可回收。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { statSync } from 'node:fs'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { imageOutDir } from './config-store.ts'
import { hostLog } from './log-store.ts'

/** 缩略图宽度（设备像素 2x 下覆盖 76px 显示 + 余量）。 */
export const THUMB_WIDTH = 160

/** 缩略图质量（ffmpeg `-q:v`，2 最好 31 最差；6 在 8KB 级别观感够用）。 */
const THUMB_QUALITY = 6

/** 同时允许几个 ffmpeg 进程。1 就够：生成是后台行为，不需要吞吐。 */
const CONCURRENCY = 1

/** 单张 ffmpeg 的超时：超大图在慢盘上偶尔会久，20 秒还没完就放弃这一次。 */
const FFMPEG_TIMEOUT_MS = 20_000

/**
 * 单张失败后的退避档位：第 1 次失败等 1s、第 2 次 5s、第 3 次 30s。
 *
 * 三档各自对应一类真实原因：1s 覆盖「文件刚写完、句柄还没释放」；5s 覆盖杀软扫描；
 * 30s 覆盖「用户正在装 ffmpeg」。比这更密的轮询只是纯烧 CPU。
 */
const RETRY_DELAYS = [1_000, 5_000, 30_000] as const

/** 连续失败几次进入静默期。 */
const MAX_CONSECUTIVE_FAILURES = 3

/**
 * 静默期：连续失败后暂停 5 分钟。
 *
 * 老板可能中途才装上 ffmpeg，所以不能一票否决到重启；但也不能每张图都去撞一次。
 * 到点由 {@link schedulePump} 自动醒来重试 —— 这就是原实现卡死的那个点。
 */
const SILENCE_MS = 5 * 60_000

/**
 * 静默期实际时长。
 *
 * 默认就是 {@link SILENCE_MS}；`DSH_THUMB_SILENCE_MS` 只给离线自检用（把 5 分钟压到
 * 几秒，好在一次脚本里验证「静默期到点自己醒」）。生产环境不需要设它，也不写进文档。
 * @returns 毫秒。
 */
function silenceMs(): number {
  const raw = Number(process.env.DSH_THUMB_SILENCE_MS ?? '')
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : SILENCE_MS
}

/** 缩略图目录（`~/.dsh/dsh-imagegen-panel/thumbs/`，与 `out/` 同级）。 */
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

// ------------------------------------------------- 可执行文件解析（2026-11-29 加）

/**
 * ffmpeg 解析结果缓存：`undefined` = 还没找过；`null` = 找过、没有。
 *
 * 缓存的价值在「一张图一次 spawn」：165 张图重扫 30 个目录毫无意义。
 */
let ffmpegResolved: string | null | undefined

/** 上一次 spawn 的失败码（拼进那条 warn，一眼区分 ENOENT 与权限问题）。 */
let lastSpawnCode: string | undefined

/** 「没找到 ffmpeg」只 warn 一次 —— 每个请求刷一条会把日志抽屉淹掉。 */
let ffmpegMissingReported = false

/**
 * PATH 之外还该找的常见安装目录（Windows）。
 * @returns 候选目录（不保证存在）。
 */
function commonFfmpegDirs(): string[] {
  const dirs: string[] = []
  const localAppData = process.env.LOCALAPPDATA
  if (localAppData !== undefined && localAppData.trim() !== '') {
    // winget 装出来的可执行文件是 shim，落在 WinGet\Links
    dirs.push(path.join(localAppData, 'Microsoft', 'WinGet', 'Links'))
    // 也有些安装器把整个包铺在 Programs\ffmpeg 下
    dirs.push(path.join(localAppData, 'Programs', 'ffmpeg', 'bin'))
  }
  const profile = process.env.USERPROFILE
  if (profile !== undefined && profile.trim() !== '') {
    // scoop 的 shim 目录（scoop install ffmpeg 的默认落点）
    dirs.push(path.join(profile, 'scoop', 'shims'))
  }
  dirs.push('C:\\ffmpeg\\bin')
  dirs.push('C:\\Program Files\\ffmpeg\\bin')
  return dirs
}

/**
 * 文件名候选：`ffmpeg` + PATHEXT 里每一种**能直接 spawn**的后缀。
 *
 * `.VBS` / `.JS` 这类要靠 shell 才能跑，列进来只会让 spawn 报一个更绕的错误。
 * @returns 形如 `['ffmpeg', 'ffmpeg.exe', 'ffmpeg.cmd']`。
 */
function executableNames(): string[] {
  const names = new Set<string>(['ffmpeg', 'ffmpeg.exe'])
  const pathext = process.env.PATHEXT
  if (pathext !== undefined) {
    for (const raw of pathext.split(';')) {
      const ext = raw.trim().toLowerCase()
      if (ext === '.exe' || ext === '.cmd' || ext === '.bat' || ext === '.com') names.add(`ffmpeg${ext}`)
    }
  }
  return [...names]
}

/** 这个路径是不是一个普通文件（存在 + 不是目录）。 */
function isFile(target: string): boolean {
  try {
    return statSync(target).isFile()
  } catch {
    return false
  }
}

/** 一次解析的结果：命中路径 + 搜过的目录（失败时原样写进日志）。 */
interface FfmpegProbe {
  hit?: string
  searched: string[]
}

/**
 * 扫一遍所有候选位置。
 * @returns 命中路径（可能没有）+ 搜过的目录清单。
 */
function probeFfmpeg(): FfmpegProbe {
  const names = executableNames()
  const searched: string[] = []

  // ① 显式配置优先：老板可以用 DSH_FFMPEG_PATH 指一个任意位置的 ffmpeg.exe。
  const override = process.env.DSH_FFMPEG_PATH?.trim()
  if (override !== undefined && override !== '') {
    searched.push(`${override}（DSH_FFMPEG_PATH）`)
    if (isFile(override)) return { hit: override, searched }
  }

  // ② PATH 逐目录（宿主进程的 PATH —— 这正是原来 spawn 用的那份，只是我们不信它）。
  const dirs: string[] = []
  for (const raw of (process.env.PATH ?? '').split(path.delimiter)) {
    const dir = raw.trim().replace(/^"|"$/gu, '')
    if (dir !== '' && !dirs.includes(dir)) dirs.push(dir)
  }
  // ③ 常见安装目录（winget / scoop / 手工解压）。
  for (const dir of commonFfmpegDirs()) if (!dirs.includes(dir)) dirs.push(dir)

  for (const dir of dirs) {
    const found = names.map((name) => path.join(dir, name)).find(isFile)
    if (found !== undefined) return { hit: found, searched: [...searched, ...dirs] }
  }
  return { searched: [...searched, ...dirs] }
}

/**
 * 解析 ffmpeg 的绝对路径（命中就缓存；失败也缓存，除非显式要求重找）。
 *
 * 成功记一条 info（实际路径），失败只记**一次** warn（搜过的目录 + 错误码）——
 * 原实现两头都没有，才让「164 张排进队列、0 张产出」变成一桩无头案。
 *
 * @param rematch - true 时丢掉缓存重扫（spawn 报 ENOENT、静默期结束时用）。
 * @returns 可执行文件绝对路径；找不到时 undefined。
 */
export function resolveFfmpeg(rematch = false): string | undefined {
  if (!rematch && ffmpegResolved !== undefined) return ffmpegResolved ?? undefined
  const probe = probeFfmpeg()
  if (probe.hit !== undefined) {
    ffmpegResolved = probe.hit
    ffmpegMissingReported = false
    hostLog('info', `缩略图：ffmpeg 已定位 ${probe.hit}（搜索 ${probe.searched.length} 处）`)
    return probe.hit
  }
  ffmpegResolved = null
  if (!ffmpegMissingReported) {
    ffmpegMissingReported = true
    // 搜索清单一律截到前 40 处：机器上 PATH 上百项时，把整份贴进日志没人看得完。
    hostLog(
      'warn',
      `缩略图：没找到 ffmpeg（错误码 ${lastSpawnCode ?? 'ENOENT'}），历史图暂用原图显示`
      + `（设 DSH_FFMPEG_PATH 指向 ffmpeg.exe 可启用）。已搜索 ${probe.searched.length} 处：`
      + `${probe.searched.slice(0, 40).join('；')}`,
    )
  }
  return undefined
}

/** 解析缓存作废（spawn 报 ENOENT 说明缓存的路径已经不可执行，下一轮重新找）。 */
function forgetFfmpeg(): void {
  ffmpegResolved = undefined
}

/** 一次 ffmpeg 调用的结果。 */
interface FfmpegRun {
  ok: boolean
  /** 失败原因（spawn 错误码 / ffmpeg 的 stderr 首行 / 超时），写日志用。 */
  error?: string
}

/** 当前在跑的那个 ffmpeg（卸载时要 kill 掉，不能留后台进程）。 */
let activeChild: ChildProcess | undefined

/**
 * 起一次 ffmpeg 进程。
 *
 * `pipeStderr` 为 true 时接一根 stderr 管道（拿失败原因）；某些受限环境不允许给
 * 子进程接管道（本机沙箱里 `stdio: 'pipe'` 直接抛 `spawn EPERM`），所以调用方
 * 要能在失败后退回 `stdio: 'ignore'` —— 缩略图比「失败原因那一行字」重要。
 * @param binary - 可执行文件绝对路径。
 * @param args - 参数。
 * @param pipeStderr - 是否接 stderr 管道。
 * @returns 子进程（可能同步抛 EPERM/ENOENT）。
 */
function spawnFfmpeg(binary: string, args: string[], pipeStderr: boolean): ChildProcess {
  return spawn(binary, args, {
    windowsHide: true,
    stdio: pipeStderr ? ['ignore', 'ignore', 'pipe'] : 'ignore',
  })
}

/**
 * 跑一次 ffmpeg。
 *
 * 用**解析出来的绝对路径**启动（不再靠 PATH）；stderr 收前 500 字 —— ffmpeg 的真正
 * 原因（比如「Invalid data found」）就在里面，扔掉它等于又把失败变成静默。
 */
function runFfmpeg(binary: string, source: string, target: string): Promise<FfmpegRun> {
  return new Promise((resolve) => {
    let child: ChildProcess | undefined
    let settled = false
    let stderr = ''
    let timeout: ReturnType<typeof setTimeout> | undefined
    const done = (result: FfmpegRun): void => {
      if (settled) return
      settled = true
      if (timeout !== undefined) clearTimeout(timeout)
      if (child !== undefined && activeChild === child) activeChild = undefined
      resolve(result)
    }
    const args = ['-y', '-loglevel', 'error', '-i', source, '-vf', `scale=${THUMB_WIDTH}:-1`, '-q:v', String(THUMB_QUALITY), target]
    let pipeStderr = true
    try {
      child = spawnFfmpeg(binary, args, true)
    } catch {
      // 接不上管道就退回 stdio:'ignore'：受限环境里 pipe 本身就是 EPERM 的来源。
      pipeStderr = false
      try {
        child = spawnFfmpeg(binary, args, false)
      } catch (error) {
        done({ ok: false, error: `spawn 失败：${error instanceof Error ? error.message : String(error)}` })
        return
      }
    }
    if (child === undefined) {
      done({ ok: false, error: 'spawn 没有返回子进程' })
      return
    }
    const spawned = child
    activeChild = spawned
    if (pipeStderr) {
      spawned.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 500) stderr += chunk.toString('utf8')
      })
    }
    spawned.on('error', (error: NodeJS.ErrnoException) => {
      // ENOENT = 解析出来的路径其实不可执行（被删 / 被换）。丢掉缓存，下一轮重新找。
      lastSpawnCode = error.code ?? error.message
      forgetFfmpeg()
      done({ ok: false, error: `spawn 失败（${lastSpawnCode}）：${error.message}` })
    })
    spawned.on('close', (code) => {
      if (code === 0) {
        done({ ok: true })
        return
      }
      const first = stderr.trim().split('\n')[0] ?? ''
      // code 为 null = 被信号终止（超时 kill / 外部杀掉），别把它写成「退出码 null」。
      const label = code === null ? '被信号终止' : `退出码 ${code}`
      done({ ok: false, error: `ffmpeg ${label}${first === '' ? '' : `：${first}`}` })
    })
    /*
     * 超时**必须 kill**：只 resolve 不管子进程的话，ffmpeg 还在后台跑，
     * 甚至会在我们删掉临时文件之后继续往里写（OCR 评审 M1）。
     */
    timeout = setTimeout(() => {
      spawned.kill()
      done({ ok: false, error: `超过 ${FFMPEG_TIMEOUT_MS / 1000}s 没跑完` })
    }, FFMPEG_TIMEOUT_MS)
    timeout.unref?.()
  })
}

/** 一次缩略图生成的结果（成功要带上字节数与耗时，日志里就是验收证据）。 */
interface GeneratedThumb {
  ok: boolean
  /** 这次生成花了多少毫秒。 */
  ms: number
  /** 产物字节数（成功时）。 */
  bytes?: number
  /** 失败原因（失败时）。 */
  error?: string
}

/** 文件大小（拿不到当 0 —— 日志里只是少一个数字，不该把成功判成失败）。 */
async function sizeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).size
  } catch {
    return 0
  }
}

/**
 * 把缩略图直接写到 stdout，由宿主接住字节落盘（2026-11-29 真机定位）。
 *
 * 为什么不再让 ffmpeg 写文件：DSH 进程 spawn 出的子进程**读得到源图、写不进任何
 * 用户目录** —— 数据目录与 `%TEMP%` 都报 `Could not open file`（EACCES），而同一
 * 进程的 Node 写日志、写索引、写草稿都正常。也就是说「谁写」比「写哪」更关键：
 * 子进程受写限制，宿主不受。所以子进程只负责编码，把 JPEG 从 stdout 递回来，
 * 落盘由 Node 做 —— 这条链路不依赖子进程的写权限。
 *
 * 上限 8 MB：160px JPEG 只有几 KB，这个闸只是防止意外把内存撑爆。
 */
function runFfmpegPipe(binary: string, source: string): Promise<{ ok: boolean; bytes?: Buffer; error?: string }> {
  return new Promise((resolve) => {
    let child: ChildProcess | undefined
    let settled = false
    let stderr = ''
    let timeout: ReturnType<typeof setTimeout> | undefined
    const chunks: Buffer[] = []
    let total = 0
    const done = (result: { ok: boolean; bytes?: Buffer; error?: string }): void => {
      if (settled) return
      settled = true
      if (timeout !== undefined) clearTimeout(timeout)
      if (child !== undefined && activeChild === child) activeChild = undefined
      resolve(result)
    }
    const args = [
      '-y', '-loglevel', 'error',
      '-i', source,
      '-vf', `scale=${THUMB_WIDTH}:-1`,
      '-q:v', String(THUMB_QUALITY),
      // 显式指定 mjpeg + image2pipe：不靠扩展名推断，输出只走 stdout。
      '-f', 'image2pipe', '-c:v', 'mjpeg', '-',
    ]
    try {
      child = spawn(binary, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      done({ ok: false, error: `spawn 失败：${error instanceof Error ? error.message : String(error)}` })
      return
    }
    const spawned = child
    activeChild = spawned
    spawned.stdout?.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > 8 * 1024 * 1024) {
        spawned.kill()
        done({ ok: false, error: '缩略图产物超过 8 MB（异常）' })
        return
      }
      chunks.push(chunk)
    })
    spawned.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 500) stderr += chunk.toString('utf8')
    })
    spawned.on('error', (error: NodeJS.ErrnoException) => {
      lastSpawnCode = error.code ?? error.message
      forgetFfmpeg()
      done({ ok: false, error: `spawn 失败（${lastSpawnCode}）：${error.message}` })
    })
    spawned.on('close', (code) => {
      if (code === 0 && total > 0) {
        done({ ok: true, bytes: Buffer.concat(chunks, total) })
        return
      }
      const first = stderr.trim().split('\n')[0] ?? ''
      done({ ok: false, error: `ffmpeg ${code === null ? '被信号终止' : `退出码 ${code}`}${first === '' ? '' : `：${first}`}` })
    })
    timeout = setTimeout(() => {
      spawned.kill()
      done({ ok: false, error: `超过 ${FFMPEG_TIMEOUT_MS / 1000}s 没跑完` })
    }, FFMPEG_TIMEOUT_MS)
    timeout.unref?.()
  })
}

/** 生成一张缩略图（管道取字节，临时文件由宿主写，避免子进程写权限问题）。 */
async function generateThumb(id: string, source: string): Promise<GeneratedThumb> {
  const startedAt = Date.now()
  const binary = resolveFfmpeg()
  if (binary === undefined) {
    return { ok: false, ms: 0, error: `没有可用的 ffmpeg（${lastSpawnCode ?? 'ENOENT'}）` }
  }
  const target = thumbPathOf(id)
  const temp = `${target}.tmp-${process.pid}-${Date.now()}.jpg`
  try {
    await mkdir(thumbDir(), { recursive: true })
    const run = await runFfmpegPipe(binary, source)
    if (run.ok && run.bytes !== undefined) {
      // 先写同目录临时文件再改名：半截文件不会被当成缓存。
      await writeFile(temp, run.bytes)
      await rename(temp, target)
      return { ok: true, ms: Date.now() - startedAt, bytes: run.bytes.length }
    }
    /*
     * 极端环境里子进程连管道都不给接（`spawn EPERM`）：那是另一类限制，管道方案
     * 无从谈起，退回「让 ffmpeg 自己写文件」的老路 —— 正常情况下它照样能出图。
     */
    if (!/spawn 失败/u.test(run.error ?? '')) {
      return { ok: false, ms: Date.now() - startedAt, error: run.error ?? '没有拿到缩略图字节' }
    }
    const fileRun = await runFfmpeg(binary, source, temp)
    if (!fileRun.ok) {
      await rm(temp, { force: true }).catch(() => {})
      return { ok: false, ms: Date.now() - startedAt, error: fileRun.error }
    }
    await rename(temp, target)
    return { ok: true, ms: Date.now() - startedAt, bytes: await sizeOf(target) }
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    return { ok: false, ms: Date.now() - startedAt, error: error instanceof Error ? error.message : String(error) }
  }
}

// ------------------------------------------------------------ 队列（自愈）

/** 队列里的一个条目。 */
interface ThumbJob {
  id: string
  source: string
  /** 已经失败过几次（选退避档位）。 */
  attempts: number
  /** 最早可以重试的时刻（`Date.now()`）。 */
  retryAt: number
}

/** 等着生成的条目（顺序即优先级）。 */
const pending: ThumbJob[] = []

/** 在队列里（等待中或在跑）的 id —— 幂等去重的依据。 */
const queued = new Set<string>()

/** 正在跑的 ffmpeg 个数（上限 {@link CONCURRENCY}）。 */
let running = 0

/** 连续失败次数（任意一张成功就清零）。 */
let consecutiveFailures = 0

/** 静默期结束时刻（`Date.now()`；0 = 不在静默期）。 */
let ffmpegSilentUntil = 0

/** 单一定时器：所有「到点再 pump」都走它，避免每次失败堆一个 setTimeout。 */
let pumpTimer: ReturnType<typeof setTimeout> | undefined

/** 当前定时器指向的时刻（用来判断要不要换一个更早的）。 */
let pumpAt = 0

/** 卸载后不再起新进程、不再排定时器。 */
let disposed = false

/** 本轮累计（写日志用）。 */
const stats = { done: 0, failed: 0, ms: 0 }

/** 「队列跑完」的汇总只报一次（新任务进来时复位）。 */
let drainedReported = false

/**
 * 安排一次「到点自己 pump」。
 *
 * 单一定时器：已经有更早（或同一时刻）的定时器就不动。这是原实现缺的那半个环 ——
 * 静默期只在请求进来时才被看见，队列自己不会醒。
 * @param at - 目标时刻（`Date.now()` 的刻度）。
 */
function schedulePump(at: number): void {
  if (disposed) return
  if (pumpTimer !== undefined && pumpAt <= at) return
  if (pumpTimer !== undefined) clearTimeout(pumpTimer)
  pumpAt = at
  pumpTimer = setTimeout(() => {
    pumpTimer = undefined
    pumpAt = 0
    pump()
  }, Math.max(0, at - Date.now()))
  pumpTimer.unref?.()
}

/** 队列泵：一次跑一个，跑完接下一个。 */
function pump(): void {
  if (disposed || running >= CONCURRENCY || pending.length === 0) return
  const now = Date.now()
  if (now < ffmpegSilentUntil) {
    // 静默期到点必须自己醒（原实现这里直接 return，条目就永远卡在 pending 里）。
    schedulePump(ffmpegSilentUntil)
    return
  }
  let readyAt = -1
  let earliest = Number.POSITIVE_INFINITY
  for (let at = 0; at < pending.length; at += 1) {
    const job = pending[at]!
    if (job.retryAt <= now) {
      readyAt = at
      break
    }
    if (job.retryAt < earliest) earliest = job.retryAt
  }
  // 队首还在退避：跳到它最早能重试的时刻，别空转。
  if (readyAt < 0) {
    schedulePump(earliest)
    return
  }
  const [job] = pending.splice(readyAt, 1)
  if (job === undefined) return
  running += 1
  void runJob(job)
}

/** 跑完一个条目的收尾：成功清队列、失败进退避，然后继续泵。 */
async function runJob(job: ThumbJob): Promise<void> {
  let outcome: GeneratedThumb
  try {
    outcome = await generateThumb(job.id, job.source)
  } catch (error) {
    outcome = { ok: false, ms: 0, error: error instanceof Error ? error.message : String(error) }
  }
  running -= 1
  stats.ms += outcome.ms
  // 卸载了就别再碰状态，也别再起下一个。
  if (disposed) return
  if (outcome.ok) {
    queued.delete(job.id)
    consecutiveFailures = 0
    stats.done += 1
    logProgress(job, outcome)
  } else {
    stats.failed += 1
    handleFailure(job, outcome)
  }
  pump()
  if (!drainedReported && pending.length === 0 && running === 0) {
    drainedReported = true
    hostLog(
      'info',
      `缩略图队列已跑完：成功 ${stats.done} 张 · 失败 ${stats.failed} 次 · 共 ${Math.round(stats.ms / 1000)} s`,
    )
  }
}

/**
 * 成功时打日志。
 *
 * 第一张就把「产物路径 + 耗时 + 大小」摊开 —— 这是「缩略图链路真的活了」的那条证据；
 * 之后每 25 张报一次进度，免得 165 张把日志抽屉刷满、把真正的错误淹掉。
 * @param job - 刚成功的条目（首张日志要它的产物路径）。
 * @param outcome - 本次耗时与产物大小。
 */
function logProgress(job: ThumbJob, outcome: GeneratedThumb): void {
  if (stats.done === 1) {
    hostLog(
      'info',
      `缩略图已生成（首张）：${thumbPathOf(job.id)}（${outcome.ms} ms，${Math.round((outcome.bytes ?? 0) / 1024)} KB）`,
    )
    return
  }
  if (stats.done % 25 === 0) {
    hostLog('info', `缩略图进度：成功 ${stats.done} 张 · 失败 ${stats.failed} 次 · 待办 ${pending.length + running} 张`)
  }
}

/**
 * 单张失败：按 1s/5s/30s 退避重试，条目**不丢**；连续 3 次失败才进静默期。
 * @param job - 失败的那个条目（还会被放回队列）。
 * @param outcome - 失败原因。
 */
function handleFailure(job: ThumbJob, outcome: GeneratedThumb): void {
  job.attempts += 1
  consecutiveFailures += 1
  const delay = RETRY_DELAYS[Math.min(job.attempts, RETRY_DELAYS.length) - 1] ?? SILENCE_MS
  job.retryAt = Date.now() + delay
  // 放回队列：单张失败只是「这次没成」，不是「这张不要了」。
  pending.push(job)
  // 失败必须留痕：原来一条都没有，所以「0 张产出」才无从查起。
  hostLog('warn', `缩略图生成失败（第 ${job.attempts} 次，${delay / 1000}s 后重试）：${job.id} · ${outcome.error ?? '未知原因'}`)
  if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
    consecutiveFailures = 0
    const silence = silenceMs()
    ffmpegSilentUntil = Date.now() + silence
    // 连续失败大概率是「ffmpeg 路径变了/没了」：下一轮重新解析，别再撞同一个坑。
    forgetFfmpeg()
    const label = silence >= 60_000 ? `${Math.round(silence / 60_000)} 分钟` : `${Math.round(silence / 1000)} 秒`
    hostLog(
      'warn',
      `缩略图连续失败 ${MAX_CONSECUTIVE_FAILURES} 次，暂停 ${label}后自动重试`
      + `（剩余 ${pending.length} 张，到点自己醒，不需要等下一次请求）`,
    )
  }
  schedulePump(job.retryAt)
}

/**
 * 把一张图排进「生成缩略图」队列（幂等：同一 id 只排一次）。
 *
 * 已在队列里的 id **也要踢一脚 pump**：条目可能正卡在静默期里，落进来时没人叫醒。
 *
 * @param id - 图片 id。
 * @param source - 原图绝对路径。
 */
export function queueThumb(id: string, source: string): void {
  if (disposed) return
  drainedReported = false
  if (queued.has(id)) {
    pump()
    return
  }
  queued.add(id)
  pending.push({ id, source, attempts: 0, retryAt: 0 })
  pump()
}

/**
 * 让缩略图队列进入「可用」状态（插件挂载时调一次）。
 *
 * 与 {@link disposeThumbs} 成对：热重载后同一模块会被重新装配，不把 `disposed`
 * 复位的话队列会永远不动。
 */
export function activateThumbs(): void {
  disposed = false
}

/**
 * 收干净：清定时器、清队列、杀掉在跑的 ffmpeg（`ctx.effect` 的 disposer 调它）。
 *
 * 卸载后不该再有任何后台进程或回调 —— 以前没有这个出口，热重载一次就会多一套
 * 队列与定时器在后台跑。
 */
export function disposeThumbs(): void {
  disposed = true
  if (pumpTimer !== undefined) {
    clearTimeout(pumpTimer)
    pumpTimer = undefined
  }
  pumpAt = 0
  pending.length = 0
  queued.clear()
  const child = activeChild
  activeChild = undefined
  try {
    child?.kill()
  } catch {
    // kill 失败不影响卸载
  }
}

/** 后台补齐的汇总（日志与验收都要这三个数）。 */
export interface BackfillSummary {
  /** 排进队列的张数。 */
  queued: number
  /** 已有新鲜缩略图、跳过的张数。 */
  skipped: number
  /** 这次扫描耗时（毫秒）。 */
  elapsedMs: number
}

/**
 * 后台补齐：把还没有缩略图的历史图排进队列。
 *
 * 宿主启动后跑一次即可 —— 老图（升级前生成的）没有缩略图，补齐之后打开面板才快。
 * 只排前 `limit` 张（默认 200，与索引上限一致），避免历史特别长时无谓消耗。
 *
 * 收尾固定记一条 info（排队 / 跳过 / 耗时）：升级后「到底补了多少、扫了多久」
 * 看日志就有答案，不用再靠数 `thumbs/` 里的文件。
 *
 * @param entries - 索引里的图片（含 id 与 savedPath）。
 * @param limit - 最多处理多少张。
 * @returns 汇总（排队数 / 跳过数 / 耗时）。
 */
export async function backfillThumbs(
  entries: readonly { id: string; savedPath: string }[],
  limit = 200,
): Promise<BackfillSummary> {
  const startedAt = Date.now()
  const batch = entries.slice(0, limit)
  let queuedCount = 0
  let skipped = 0
  for (const entry of batch) {
    const target = thumbPathOf(entry.id)
    let fresh = false
    try {
      const [thumbStat, sourceStat] = await Promise.all([stat(target), stat(entry.savedPath)])
      // 原图比缩略图新 = 缩略图过期（理论上不会，但重出同名图时会），重新生成。
      fresh = thumbStat.mtimeMs >= sourceStat.mtimeMs
    } catch {
      fresh = false
    }
    if (fresh) {
      skipped += 1
      continue
    }
    queueThumb(entry.id, entry.savedPath)
    queuedCount += 1
  }
  const summary: BackfillSummary = { queued: queuedCount, skipped, elapsedMs: Date.now() - startedAt }
  hostLog(
    'info',
    `缩略图补齐：排入 ${summary.queued} 张 · 跳过（已有缩略图）${summary.skipped} 张`
    + ` · 扫描 ${summary.elapsedMs} ms（索引 ${batch.length} 条）`,
  )
  return summary
}
