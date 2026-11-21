/**
 * 出图落盘与历史索引（阶段 4）。
 *
 * 目录：`~/.dsh/dsh-creative-panel/out/`（图片）+ `index.json`（索引，最新在前）。
 *
 * 两个刻意的决定：
 *  1. **索引与文件分开放**：图片是二进制大块，索引是每次列表都要读的小 JSON。
 *     混在一起会让「打开面板读历史」变成「读一堆图」。
 *  2. **尺寸从字节里量，不猜**：上游只给「1K / 2K」这种档位，不给像素。界面上
 *     `1536 × 864` 这种角标必须是量出来的 —— 按比例估算是编数据，一旦和真图对不上
 *     就是在骗用户。所以这里解析 PNG/JPEG/WebP 的文件头拿真实宽高（约 40 行）。
 */
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { historyIndexPath, imageOutDir } from './config-store.ts'
import { hostLog } from './log-store.ts'

/** 索引里保留的最大条数（最新的在前）。 */
export const MAX_INDEX_ENTRIES = 200

/**
 * 生成时**面板上**的参数快照。
 *
 * 为什么要把面板值单独存一份（而不是只存实发值）：面板值才是「点这条历史记录时
 * 该把参数区还原成什么样」。实发值里混着配置兜底的 `output_format`、被「额外参数」
 * JSON 覆盖过的同名字段 —— 那是另一件事（见 {@link StoredImage.sentFields}），
 * 拿它回填参数区会让用户看到一个自己从没设过的值。
 *
 * `aspectRatio` / `resolution` 在升级前就有（老条目也有），`quality` / `count` /
 * `extra` 是这次补上的。
 */
export interface StoredParams {
  aspectRatio: string
  resolution: string
  count: number
  quality: string
  /** 模型驱动表单里的其它字段（`background` / `seed` / `output_format` / …），键 = 请求体字段名。 */
  extra: Record<string, string>
}

/** 落盘后的一张图。字段与 `src/client/types.ts` 的 `GeneratedImage` 对齐（多几个宿主内部字段）。 */
export interface StoredImage {
  id: string
  /** 绝对路径（宿主内部用，会下发给前端显示「已自动保存到 …」）。 */
  savedPath: string
  /** 文件名（`out/` 下的相对名）。 */
  fileName: string
  mediaType: string
  bytes: number
  /** 真实像素尺寸串，如 `1536 × 864`；量不出来时为空串。 */
  size: string
  cost?: number
  seconds: number
  prompt: string
  aspectRatio: string
  resolution: string
  model: string
  createdAt: number
  /** 自动另存到工作区目录后的完整路径（`autoSaveDir` 生效时才有）。 */
  autoSavedPath?: string
  /** 生成时面板上的参数（升级前的老条目没有这一项）。 */
  params?: StoredParams
  /**
   * **真正发给上游**的标量字段（键 = 请求体字段名，值已字符串化）。
   *
   * 与 `params` 的差别是刻意的：面板值可能被配置里那段「额外参数」JSON 覆盖，
   * 也可能因为该模型不声明而被裁掉。界面上显示的是这一份 —— 它才是「这张图到底
   * 是用什么参数生出来的」。
   */
  sentFields?: Record<string, string>
  /** 参考图张数（参考图的 data URL 本身不落盘）。 */
  referenceCount?: number
  /** 同一次生成实际落盘的张数（`n > 1` 时大于 1）。 */
  batchCount?: number
}

/** 媒体类型 → 扩展名。 */
function extensionOf(mediaType: string): string {
  switch (mediaType) {
    case 'image/jpeg': return 'jpg'
    case 'image/webp': return 'webp'
    case 'image/svg+xml': return 'svg'
    default: return 'png'
  }
}

/** 模型 id → 文件名里那一段（`google/gemini-3-pro-image` → `gemini-3-pro-image`）。 */
function slugOf(model: string): string {
  const tail = model.split('/').pop() ?? model
  return tail.replace(/[^A-Za-z0-9._-]+/gu, '-').slice(0, 48) || 'image'
}

/** 时间戳 → `2026-10-10_0037`。 */
function stamp(date: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

// --------------------------------------------------------- 尺寸（从文件头量）

/** PNG：IHDR 里的宽高（big-endian）。 */
function measurePng(buffer: Buffer): { width: number; height: number } | undefined {
  if (buffer.length < 24) return undefined
  if (buffer.readUInt32BE(0) !== 0x89504e47) return undefined
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

/** JPEG：扫到 SOFn 段取宽高。 */
function measureJpeg(buffer: Buffer): { width: number; height: number } | undefined {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return undefined
  let offset = 2
  while (offset + 9 < buffer.length) {
    if (buffer[offset] !== 0xff) { offset += 1; continue }
    const marker = buffer[offset + 1]!
    // 填充字节与无载荷的标记
    if (marker === 0xff) { offset += 1; continue }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd9)) { offset += 2; continue }
    const length = buffer.readUInt16BE(offset + 2)
    const isSof = (marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isSof) {
      return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) }
    }
    offset += 2 + length
  }
  return undefined
}

/** WebP：VP8X / VP8L / VP8 三种块各有一套宽高编码。 */
function measureWebp(buffer: Buffer): { width: number; height: number } | undefined {
  if (buffer.length < 30) return undefined
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WEBP') return undefined
  const chunk = buffer.toString('ascii', 12, 16)
  if (chunk === 'VP8X') {
    const width = 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16))
    const height = 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16))
    return { width, height }
  }
  if (chunk === 'VP8L') {
    const bits = buffer.readUInt32LE(21)
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) }
  }
  if (chunk === 'VP8 ') {
    return {
      width: buffer.readUInt16LE(26) & 0x3fff,
      height: buffer.readUInt16LE(28) & 0x3fff,
    }
  }
  return undefined
}

/**
 * 从图片字节里量出真实像素尺寸。
 * @param buffer - 文件字节。
 * @returns `1536 × 864`；认不出的格式返回空串（宁可空着，也不要编一个数）。
 */
export function measureSize(buffer: Buffer): string {
  const size = measurePng(buffer) ?? measureJpeg(buffer) ?? measureWebp(buffer)
  if (size === undefined || size.width <= 0 || size.height <= 0) return ''
  return `${size.width} × ${size.height}`
}

// --------------------------------------------------- 索引读写队列（进程内串行）

/**
 * 索引读写的**进程内串行队列**（读也排队，理由见下）。
 *
 * 为什么必须有它（2026-11-21 修 H-02）：`index.json` 的更新是「读全量 → 改一条 →
 * 写全量」。改之前 `patchIndexEntry`（手动保存 / 自动另存）与 `saveGeneratedImage`
 * （出图落盘）各自直接 `readImageIndex()` → 改 → `writeImageIndex()`，两段之间没有
 * 任何互斥。并发生成、或「生成中点保存」时，后一段拿到的读快照里没有先一段刚加进去
 * 的条目，写回去就把它**整条覆盖**掉了 —— 图还在 `out/` 里，索引里却没了，用户视角
 * 是「这张图凭空消失」。
 *
 * 为什么**读**也进这条队列：Windows 上 `rename` 去覆盖一个「此刻正被打开」的文件会
 * 直接 EPERM（本机实测：一边按 0ms 持续读、一边 rename 200 次，失败 125 次）。真实场景里
 * `/history`（面板每次刷新）、`/detail/<id>`、每张缩略图的 `/image/<id>` 都在读
 * `index.json`，出图落盘正好撞上它们就会「保存失败」。让本进程的读与写排成一队，
 * 这一半撞车从源头消失；跨进程的撞车（杀软扫描、别处打开）再由 {@link renameWithRetry}
 * 的短暂重试兜住。
 *
 * 代价是读也要等锁：索引是几十 KB 的小 JSON，读一次是微秒级，慢的只有写那一侧
 * （写时才会持有 rename 那一下），面板刷新感觉不到。
 *
 * 只覆盖**本进程**：跨进程同时写同一数据目录，rename 仍保证文件不会半截，但
 * 「读快照过时」导致的条目覆盖在跨进程下仍可能发生（见 NOTES 的遗留风险）。
 */
let indexQueue: Promise<unknown> = Promise.resolve()

/** 唯一临时文件名的自增序号（与 pid、时间戳一起保证不撞名）。 */
let tempSerial = 0

/**
 * 串行执行一段索引操作（读、或「读 → 改 → 写」整段）。
 *
 * ⚠️ 临界区里的读**必须**用 {@link readImageIndexUnlocked}：在锁里再调加锁版
 * `readImageIndex()` 会等自己这一环，直接死锁。
 * @param task - 完整临界区。
 * @returns `task` 的返回值。
 */
function withIndexLock<T>(task: () => Promise<T>): Promise<T> {
  const result = indexQueue.then(task, task)
  // 链上只留「已收尾」信号：用 then 的两个分支把失败吞掉，只留一条干净的续行。
  indexQueue = result.then(() => undefined, () => undefined)
  return result
}

/**
 * 只读快照，**不加锁**。
 * 只给临界区内部（{@link withIndexLock} 的回调里）用；外部一律用 `readImageIndex()`。
 */
async function readImageIndexUnlocked(): Promise<StoredImage[]> {
  let text: string
  try {
    text = await readFile(historyIndexPath(), 'utf8')
  } catch {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is StoredImage =>
      typeof item === 'object' && item !== null
      && typeof (item as StoredImage).id === 'string'
      && typeof (item as StoredImage).fileName === 'string')
  } catch {
    return []
  }
}

// --------------------------------------------------------------- 索引读写

/**
 * 读索引（最新在前）。文件不存在/损坏都返回空数组。
 *
 * 走写锁队列：不是为了「读到一致快照」（rename 本身已保证），而是为了在本进程内
 * **不与该次写入的 rename 撞车**（Windows 上 rename 覆盖被打开的文件会 EPERM）。
 */
export async function readImageIndex(): Promise<StoredImage[]> {
  return withIndexLock(readImageIndexUnlocked)
}

/**
 * Windows 上 `rename` 覆盖**正被打开**的目标会失败：EPERM / EACCES / EBUSY，通常是杀毒
 * 软件正在扫描刚写完的临时文件，或别的进程恰好打开着 `index.json`。这类都是**瞬时**的，
 * 退避重试几次就能过去；其它错误（ENOENT、ENOSPC…）不重试，立刻上抛。
 *
 * 本进程自己的读者已经排在写锁队列里（见 {@link withIndexLock}），不存在这半边撞车；
 * 这里只兜外部句柄。重试上限刻意压在小几百毫秒内：宁可偶尔让一次保存失败并报错，
 * 也不要把面板卡在「保存中」。**持续**被外部高频打开这种极端情况重试也救不了，
 * 但其后果是「一次保存失败 + 可读错误」，不会写坏索引、不会留半截文件。
 */
const RENAME_ATTEMPTS = 6

/**
 * `rename` 带瞬时失败重试。
 * @param from - 临时文件。
 * @param to - 目标文件（`index.json`）。
 */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = (error as { code?: string }).code
      const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
      if (!transient || attempt >= RENAME_ATTEMPTS) throw error
      // 5 / 10 / 20 / 40 / 80ms（合计约 155ms）：够躲开一次扫描或一次短暂打开，又不至于让面板卡住。
      await new Promise((resolve) => setTimeout(resolve, 5 * 2 ** (attempt - 1)))
    }
  }
}

/**
 * 写索引（原子写：唯一临时文件 + rename）。
 *
 * tmp 名必须**唯一**：以前是固定的 `${file}.tmp`，两路并发时后一路的 `writeFile`
 * 会把同一个 tmp 清空重写，前一路的 `rename` 就可能把别人写了一半的内容搬成
 * `index.json`（或被 ENOENT 打断）。现在带上 pid + 进程内自增序号 + 时间戳，每路各写
 * 各的，`rename` 落到目标名那一步才是原子的。
 *
 * 失败要收干净：写入/rename 失败时把 tmp 删掉，不在数据目录里留半截文件；同时记一条
 * error 日志，再抛一个带路径的可读错误（失败不能静默——静默就是「图看起来丢了」）。
 * @param entries - 完整索引（会截到 {@link MAX_INDEX_ENTRIES}）。
 */
async function writeImageIndex(entries: StoredImage[]): Promise<void> {
  const file = historyIndexPath()
  const temp = `${file}.${process.pid}-${(tempSerial += 1).toString(36)}-${Date.now().toString(36)}.tmp`
  try {
    await writeFile(temp, `${JSON.stringify(entries.slice(0, MAX_INDEX_ENTRIES), null, 2)}\n`, 'utf8')
    await renameWithRetry(temp, file)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    const message = `写图片索引失败（${file}）：${error instanceof Error ? error.message : String(error)}`
    hostLog('error', message)
    throw new Error(message)
  }
}

/**
 * 就地更新索引里的一条（用来记 `autoSavedPath` 这类事后才知道的字段）。
 *
 * 整段「读全量 → 改一条 → 写全量」在 {@link withIndexLock} 里跑：与出图落盘、
 * 与另一次保存都是同一道锁，后写不会再拿过时的读快照覆盖掉刚加进来的条目。
 * @param id - 图片 id。
 * @param patch - 要合并进去的字段。
 * @returns 更新后的条目；id 不存在时 undefined。
 */
export async function patchIndexEntry(id: string, patch: Partial<StoredImage>): Promise<StoredImage | undefined> {
  return withIndexLock(async () => {
    const index = await readImageIndexUnlocked()
    const at = index.findIndex((entry) => entry.id === id)
    if (at < 0) return undefined
    const next = { ...index[at]!, ...patch }
    index[at] = next
    await writeImageIndex(index)
    return next
  })
}

/** 去掉路径末尾的斜杠（`\` 或 `/`）。 */
function trimTrailingSlash(value: string): string {
  return value.trim().replace(/[\\/]+$/u, '')
}

/**
 * 把已落盘的图再复制一份到指定目录。
 *
 * 两个用途：① 出图后自动另存到工作区目录（A8 的后半句）；
 * ② 面板上「保存」按钮的手动保存。目标目录不存在会自动创建。
 * @param entry - 索引条目。
 * @param directory - 目标目录（不是完整文件路径）。
 * @returns 落地后的完整路径。
 */
export async function copyImageTo(entry: StoredImage, directory: string): Promise<string> {
  const dir = trimTrailingSlash(directory)
  if (dir === '') throw new Error('目标目录为空')

  // 与 out/ 是同一个目录时不必复制 —— 返回原路径，免得把「同一份文件」写成两条记录。
  if (dir.toLowerCase() === trimTrailingSlash(imageOutDir()).toLowerCase()) return entry.savedPath

  const target = `${dir}\\${entry.fileName}`
  await mkdir(dir, { recursive: true })
  await copyFile(entry.savedPath, target)
  return target
}

/** 一次落盘的入参。 */
export interface SaveInput {
  b64: string
  mediaType: string
  model: string
  prompt: string
  aspectRatio: string
  resolution: string
  seconds: number
  cost?: number
  /** 同一次生成的序号，保证同一秒内多张图不重名。 */
  sequence: number
  /** 生成时面板上的参数快照（点历史回填用）。 */
  params?: StoredParams
  /** 实际发给上游的标量字段（界面展示用）。 */
  sentFields?: Record<string, string>
  /** 参考图张数。 */
  referenceCount?: number
  /** 同一次生成实际落盘的张数。 */
  batchCount?: number
}

/**
 * 在 `out/` 里**独占创建**一个不会撞名的图片文件，返回文件名与完整路径。
 *
 * ## 为什么要「独占创建」而不是直接 writeFile（2026-11-21 修）
 *
 * 文件名原本是 `${时间戳(秒)}_${模型}${multiSuffix}.${扩展名}`：时间戳只到秒，
 * 多张的序号又只在「同一次请求内的第 2 张及以后」才有。于是**两次独立请求**只要落在
 * 同一秒、同一个模型（连点「重新生成」、两个面板同时出图、批量脚本），文件名就一模一样，
 * 后写直接覆盖先写 —— `out/` 里少一张图，而索引里两条记录指向同一个路径。
 * 用户视角是「生成出来了，点历史却是另一张」。
 *
 * 修法：用 `flag: 'wx'`（独占创建）落盘。同名已存在时系统会报 EEXIST 而**不会覆盖**，
 * 于是天然对并发安全（不是先 probe 再写那种 TOCTOU 写法）；撞名就按 `-2`、`-3` 递增找
 * 下一个空位。
 * @param outDir - `out/` 目录。
 * @param base - 不含扩展名的主干（时间戳 + 模型 + 多图序号）。
 * @param extension - 扩展名（不带点）。
 * @param buffer - 图片字节。
 * @returns 实际使用的文件名与完整路径。
 */
async function writeUniqueImage(
  outDir: string,
  base: string,
  extension: string,
  buffer: Buffer,
): Promise<{ fileName: string; savedPath: string }> {
  const MAX_ATTEMPTS = 50
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const fileName = attempt === 0 ? `${base}.${extension}` : `${base}-${attempt + 1}.${extension}`
    const savedPath = `${outDir}\\${fileName}`
    try {
      await writeFile(savedPath, buffer, { flag: 'wx' })
      return { fileName, savedPath }
    } catch (error) {
      const code = (error as { code?: string }).code
      // 只有「已存在」才换名重试；其余错误（权限、磁盘满）立刻上抛，不要吞。
      if (code !== 'EEXIST') throw error
    }
  }
  throw new Error(`同名图片文件过多（${base}.${extension} 及 -2…-${MAX_ATTEMPTS}），请清理 out/ 后重试`)
}

/**
 * 把一张图写进 `out/` 并更新索引。
 * @param input - 图片与元数据。
 * @returns 索引条目。
 */
export async function saveGeneratedImage(input: SaveInput): Promise<StoredImage> {
  const outDir = imageOutDir()
  await mkdir(outDir, { recursive: true })

  const buffer = Buffer.from(input.b64, 'base64')
  const now = new Date()
  const suffix = input.sequence > 0 ? `_${input.sequence + 1}` : ''
  // 独占创建：同秒同模型的第二次落盘不会再覆盖第一张（见 writeUniqueImage 的注释）。
  const { fileName, savedPath } = await writeUniqueImage(
    outDir,
    `${stamp(now)}_${slugOf(input.model)}${suffix}`,
    extensionOf(input.mediaType),
    buffer,
  )

  const entry: StoredImage = {
    id: `gen-${now.getTime().toString(36)}-${input.sequence}-${Math.random().toString(36).slice(2, 6)}`,
    savedPath,
    fileName,
    mediaType: input.mediaType,
    bytes: buffer.length,
    size: measureSize(buffer),
    ...input.cost === undefined ? {} : { cost: input.cost },
    seconds: input.seconds,
    prompt: input.prompt,
    aspectRatio: input.aspectRatio,
    resolution: input.resolution,
    model: input.model,
    createdAt: now.getTime(),
    // 参数快照与实发字段：老条目里没有它们，界面按「升级前的记录」降级显示。
    ...input.params === undefined ? {} : { params: input.params },
    ...input.sentFields === undefined ? {} : { sentFields: input.sentFields },
    ...input.referenceCount === undefined ? {} : { referenceCount: input.referenceCount },
    ...input.batchCount === undefined ? {} : { batchCount: input.batchCount },
  }

  // 写入段（读全量 → 插到最前 → 写全量）过同一道写锁：与并发的 patch / 另一次落盘
  // 互斥，不会再拿过时快照把别人刚加进去的条目覆盖掉。
  // 图片文件本身在锁外写：文件名带时间戳与序号、各写各的，不必占着锁做磁盘 IO。
  return withIndexLock(async () => {
    const index = await readImageIndexUnlocked()
    index.unshift(entry)
    await writeImageIndex(index)
    return entry
  })
}

/** 按 id 找一张图。 */
export async function findImage(id: string): Promise<StoredImage | undefined> {
  const index = await readImageIndex()
  return index.find((entry) => entry.id === id)
}

/**
 * 读一张图的字节（给 `GET /image/<id>` 用）。
 * @param entry - 索引条目。
 * @returns 字节；文件已被删掉时返回 undefined。
 */
export async function readImageBytes(entry: StoredImage): Promise<Buffer | undefined> {
  try {
    return await readFile(entry.savedPath)
  } catch {
    return undefined
  }
}

/**
/**
 * 索引条目 → **历史列表用的精简形状**（2026-11-17）。
 *
 * `/history` 原来把每张图的整段提示词（最长 4000 字）、参考图参数、落盘路径全带上：
 * 146 张 ≈ 500 KB JSON，而列表只需要 id / 缩略图地址 / 尺寸 / 花费 / 时间。
 * 点开某张时用 `/image-detail/<id>` 取完整字段（含提示词与参数，供回填）。
 *
 * @param entry - 索引条目。
 * @returns 列表用的精简对象。
 */
export function toClientImageSummary(entry: StoredImage): Record<string, unknown> {
  return {
    id: entry.id,
    imageUrl: `dsh-creative/image/${entry.id}`,
    size: entry.size,
    ...entry.cost === undefined ? {} : { cost: entry.cost },
    seconds: entry.seconds,
    aspectRatio: entry.aspectRatio,
    resolution: entry.resolution,
    createdAt: entry.createdAt,
    model: entry.model,
    bytes: entry.bytes,
    ...entry.batchCount === undefined ? {} : { count: entry.batchCount },
  }
}

/**
 * 索引条目 → 下发给前端的**完整**形状（单张图详情 / 生成结果用）。
 *
 * `imageUrl` 是**相对路径**（不带前导斜杠）：客户端用 `apiPath()` 锚在
 * `document.baseURI` 上解析，反代挂在前缀下也能取到图。
 * @param entry - 索引条目。
 * @returns 前端可直接渲染的对象。
 */
export function toClientImage(entry: StoredImage): Record<string, unknown> {
  return {
    id: entry.id,
    imageUrl: `dsh-creative/image/${entry.id}`,
    size: entry.size,
    ...entry.cost === undefined ? {} : { cost: entry.cost },
    seconds: entry.seconds,
    prompt: entry.prompt,
    aspectRatio: entry.aspectRatio,
    resolution: entry.resolution,
    createdAt: entry.createdAt,
    savedPath: entry.savedPath,
    ...entry.autoSavedPath === undefined ? {} : { autoSavedPath: entry.autoSavedPath },
    model: entry.model,
    bytes: entry.bytes,
    // ---- 这次补上的「当时用了什么」：点历史图回填参数、结果行显示模型与参数都要它。
    // 老条目里没有这些键，前端按「升级前的记录」降级（只回填提示词与比例/分辨率）。
    ...entry.params === undefined ? {} : { params: entry.params },
    ...entry.sentFields === undefined ? {} : { sentFields: entry.sentFields },
    ...entry.referenceCount === undefined ? {} : { referenceCount: entry.referenceCount },
    ...entry.batchCount === undefined ? {} : { count: entry.batchCount },
  }
}
