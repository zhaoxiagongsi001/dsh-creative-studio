/**
 * 反推工作区（图 → 词）。
 *
 * v0.7.1 版式（老板 2027-01-01 拍板）：左栏自上而下「参考图 → 反推参数（整卡）
 * → 反推 / 用这段去生图」，右栏只放提示词白卡并占满整栏高度。
 * 参数带不再放右栏顶部；参考图区固定 226px，左栏自身不滚动。
 *
 * 与旧反推插件的差别：
 *   · 结果不再「送往生图」跨插件跑，而是点一下直接切到本面板的「词 → 图」模式；
 *   · 失败态给模型原文 + 可操作建议（超时/拒绝/未配置），不再只显示一行红字；
 *   · 反推中显示骨架屏与已用时，可取消。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import styles from './reverse.module.css'
import {
  ArrowRightIcon,
  ClockIcon,
  CopyIcon,
  ErrorGlyphIcon,
  ImageGenIcon,
  ImageUpIcon,
  InfoIcon,
  RetryIcon,
  SaveIcon,
  SparkIcon,
  XIcon,
} from './icons.tsx'
import { createHttpBackend } from './api.ts'
import {
  cancelReverse,
  clearRun,
  runnerState,
  startReverse,
  subscribeRunner,
  type RunState,
} from './reverse-runner.ts'
import {
  MAX_IMAGE_CHARS,
  MAX_IMAGE_SOFT_CHARS,
  loadReverseSnapshot,
  patchReverseSnapshot,
  saveReverseImage,
  type LoadedReverse,
} from '../reverse/persist.ts'
import type { ActiveModelResult, Backend, ReferenceSlotPlan, ReverseSkillStatus } from './types.ts'
import {
  NSFW_OPTIONS,
  PART_IDS,
  PART_SPECS,
  SELF_TEXT_HINT,
  SOURCE_OPTIONS,
  SUBJECT_OPTIONS,
  changedCount,
  emptyTextParts,
  optionsEquivalent,
  partOf,
  type NsfwTier,
  type PartOption,
  type PartId,
  type ReverseOptions,
  type SubjectKind,
} from '../reverse/params.ts'
import { planReferences, referenceHintText, referenceIndexOf } from '../reverse/plan.ts'
import { loadReverseUiOptions, saveReverseUiOptions } from './reverse-ui.ts'

/** 后端单例（整个面板共用一份，避免每次渲染重建）。 */
const backend: Backend = createHttpBackend()

/** 上传前把图缩到长边 1536：反推只需要看清构图与光影，原图直传会让请求体膨胀。 */
const MAX_EDGE = 1536
/** JPEG 质量。 */
const JPEG_QUALITY = 0.85

/** 运行态类型搬到了执行体（`./reverse-runner.ts`）：状态不再只属于这一次挂载。 */

/** 图片元信息（判定行的数据源）。 */
interface ImageMeta {
  width: number
  height: number
  aspect: string
}

/** 空态展示的六段结构（只做结构说明，不是示例提示词）。 */
const PROMPT_STRUCTURE: ReadonlyArray<{ name: string; desc: string }> = [
  { name: '任务目标', desc: '一句话说清这次要复刻还是改造' },
  { name: '主体与神态', desc: '主体、表情、动作与呈现状态' },
  { name: '风格', desc: '画风、材质、色彩与整体气质' },
  { name: '镜头与构图', desc: '景别、视角、焦段与主体位置' },
  { name: '场景元素与环境', desc: '背景、道具与空间关系' },
  { name: '场景光照与影调', desc: '光位、色温、明暗与质感' },
  { name: '约束条件', desc: '必须保留与禁止出现的内容' },
]

/** 从像素尺寸粗推画幅标签。 */
function aspectOf(width: number, height: number): string {
  if (width <= 0 || height <= 0) return '—'
  const ratio = width / height
  const candidates: Array<[string, number]> = [
    ['1:1', 1], ['4:3', 4 / 3], ['3:4', 3 / 4], ['16:9', 16 / 9], ['9:16', 9 / 16], ['3:2', 3 / 2], ['2:3', 2 / 3],
  ]
  let best = candidates[0]
  for (const candidate of candidates) {
    if (Math.abs(candidate[1] - ratio) < Math.abs(best[1] - ratio)) best = candidate
  }
  return best[0]
}

/** 把文件读成 data URL。 */
function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(reader.error ?? new Error('读取文件失败'))
    reader.readAsDataURL(file)
  })
}

/** 读图片自然尺寸。 */
function imageSize(src: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const image = new Image()
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight })
    image.onerror = () => resolve({ width: 0, height: 0 })
    image.src = src
  })
}

/** 缩图到长边 ≤ MAX_EDGE，输出 JPEG（PNG 带透明度时保 PNG）。 */
async function shrink(dataUrl: string): Promise<string> {
  const size = await imageSize(dataUrl)
  const longest = Math.max(size.width, size.height)
  if (longest <= MAX_EDGE) return dataUrl
  const scale = MAX_EDGE / longest
  const targetWidth = Math.round(size.width * scale)
  const targetHeight = Math.round(size.height * scale)
  const isPng = dataUrl.startsWith('data:image/png')
  return new Promise((resolve) => {
    const image = new Image()
    image.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = targetWidth
      canvas.height = targetHeight
      const context = canvas.getContext('2d')
      if (context === null) { resolve(dataUrl); return }
      context.drawImage(image, 0, 0, targetWidth, targetHeight)
      resolve(isPng ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', JPEG_QUALITY))
    }
    image.onerror = () => resolve(dataUrl)
    image.src = dataUrl
  })
}

/**
 * 存进 localStorage 前的二次压缩：长边 1024、JPEG 0.78。
 *
 * 只作用于「记住这张图」，不影响本次反推实际用的图（那是 `shrink()` 到 1536 的版本）。
 * 恢复后如果直接点「重反推」，用的是这张 1024 的副本 —— 分辨率仍够模型看清构图与光影。
 * @param dataUrl - 原始 data URL。
 * @returns 压缩后的 data URL；画布不可用时原样返回（调用方会按长度决定存不存）。
 */
async function recompressForStorage(dataUrl: string): Promise<string> {
  const size = await imageSize(dataUrl)
  if (size.width <= 0 || size.height <= 0) return dataUrl
  const scale = Math.min(1, 1024 / Math.max(size.width, size.height))
  const targetWidth = Math.max(1, Math.round(size.width * scale))
  const targetHeight = Math.max(1, Math.round(size.height * scale))
  return new Promise((resolve) => {
    const image = new Image()
    image.onload = () => {
      const canvas = document.createElement('canvas')
      canvas.width = targetWidth
      canvas.height = targetHeight
      const context = canvas.getContext('2d')
      if (context === null) { resolve(dataUrl); return }
      context.drawImage(image, 0, 0, targetWidth, targetHeight)
      resolve(canvas.toDataURL('image/jpeg', 0.78))
    }
    image.onerror = () => resolve(dataUrl)
    image.src = dataUrl
  })
}

/** 六段正文的解析结果。 */
interface PromptSection {
  title: string
  /** 标题里的英文小标签（如 `Task Objective`）。 */
  en?: string
  lines: string[]
}

/**
 * 把模型回的文本切成六段。
 *
 * 模型偶尔不按格式输出（少一段、用了 `##`、或干脆一段散文），这时返回空数组，
 * 调用方回退到「原样显示」——绝不假装结构化去猜分界。
 */
function parseSections(text: string): PromptSection[] {
  const lines = text.split(/\r?\n/)
  const sections: PromptSection[] = []
  let current: PromptSection | undefined
  for (const line of lines) {
    const header = /^#{1,3}\s*(\d+)\s*[-–—.、]\s*(.+)$/.exec(line.trim())
    if (header !== null) {
      const rawTitle = header[2].trim()
      // 拆掉标题里的英文括注：`任务目标（Task Objective）` / `Task Objective`
      const enMatch = /[（(]\s*([A-Za-z][A-Za-z\s/]*[A-Za-z])\s*[)）]/.exec(rawTitle)
      const title = enMatch === null ? rawTitle : rawTitle.replace(enMatch[0], '').trim()
      current = { title: `# ${header[1]} - ${title}`, ...enMatch === null ? {} : { en: enMatch[1] }, lines: [] }
      sections.push(current)
      continue
    }
    if (current !== undefined && line.trim() !== '') current.lines.push(line.trim())
  }
  return sections.length >= 3 ? sections : []
}

/** 把 `**加粗**` 渲染成 <b>。 */
function renderInline(text: string): React.ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*)/g)
  return parts.map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
      return <b key={index}>{part.slice(2, -2)}</b>
    }
    return <span key={index}>{part}</span>
  })
}

/** 反推工作区。 */
export interface ReversePaneProps {
  /**
   * 「用这段去生图」：把提示词 + **参考图角色标签**交给外壳切模式。
   *
   * 图本身不带过去（源图只是被反推的素材，老板 2026-11-08 拍板），但「这条提示词要求贴
   * 几张图、第几张是什么角色」必须带过去 —— 生图面板靠它给参考图槽打标签，并做生成前的
   * 张数校验（需求 FR-7.3 / FR-7.4 / FR-9.2）。
   */
  onUsePrompt: (text: string, referenceSlots: ReferenceSlotPlan[]) => void
}

export function ReversePane({ onUsePrompt }: ReversePaneProps): React.JSX.Element {
  /**
   * 挂载时从 localStorage 恢复一次。
   *
   * 老板 2026-11-08 报的现象：切到别的会话再切回来，刚才那张图和六段正文全没了。
   * 根因是主区面板在切会话时被卸载，而这里的图 / 正文 / 参数只活在 `useState` 里。
   * 用 ref 缓存第一次读到的结果：后续渲染不再重复读几百 KB 的图。
   */
  const bootRef = useRef<LoadedReverse | undefined>(undefined)
  if (bootRef.current === undefined) bootRef.current = loadReverseSnapshot()
  const boot = bootRef.current

  const [image, setImage] = useState(boot.image)
  const [meta, setMeta] = useState<ImageMeta>(
    boot.meta === null ? { width: 0, height: 0, aspect: '—' } : boot.meta,
  )
  /**
   * 新参数（2026-12-19 重构）：默认「人物 + 四个部位都保留原图 + NSFW 不处理」。
   * 旧快照里的 A1/B2 参数不读（无法逐项换算），新参数独占一条 localStorage 键。
   */
  const [options, setOptions] = useState<ReverseOptions>(() => loadReverseUiOptions())
  /**
   * 运行态来自模块作用域的执行体（`./reverse-runner.ts`）。
   *
   * 这么做是为了让「切走」不再等于「取消」：请求挂在执行体上，组件卸载只是退订，
   * 跑完照样落盘；重新挂载时这里立刻拿到 running（带真实已用秒数）或 done。
   */
  const run: RunState = useSyncExternalStore(subscribeRunner, runnerState, runnerState)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | undefined>(undefined)
  /**
   * 当前 DSH 配置的**聊天模型**（反推要用它做多模态读图）。
   * `undefined` = 还在探测；`ok:false` = 拿不到，此时反推按钮禁用并说明原因。
   */
  const [activeModel, setActiveModel] = useState<ActiveModelResult | undefined>(undefined)
  /** 反推技能状态（目录 / 文件数 / 更新时间），技能升级后能当场看到是否生效。 */
  const [skill, setSkill] = useState<ReverseSkillStatus | undefined>(undefined)

  const noticeTimer = useRef<number | undefined>(undefined)

  /* ------------------------------------------------------------ 跨卸载持久化

     切到别的会话时主区面板会被卸载，切回来是重新挂载。下面三段 effect 就是为这条
     生命周期写的：状态一变就写进 localStorage，挂载时（见上面的 bootRef）再读回来。
     参数 + 正文那条小，图那条大，分两条键各写各的。 */

  /**
   * 新参数单独存一条键（`dsh-creative.reverse.options.v2`）：旧快照里的是 A1/B2 那一套，
   * 不逐项换算。尺寸 / 是否有图仍写进旧快照（结果、中断标记也由它保存）。
   *
   * 只写自己负责的字段（读-改-写）：结果、中断标记由执行体写，两边整份覆盖会互相抹掉。
   */
  useEffect(() => {
    saveReverseUiOptions(options)
  }, [options])

  useEffect(() => {
    patchReverseSnapshot({
      meta: meta.width > 0 && meta.height > 0 ? meta : null,
      hasImage: image !== '',
    })
  }, [meta, image])

  /**
   * 源图单独一条键：只在图本身变化时写。
   *
   * 超过 {@link MAX_IMAGE_SOFT_CHARS} 先压到长边 1024；压完仍超过 {@link MAX_IMAGE_CHARS}
   * 就放弃存图 —— 一张巨图会把整个 origin 的配额占满，连带把参数与正文也写不进去。
   * `imageWriteToken` 用来丢过期结果：连点两次选图时，慢的那次不该覆盖新的。
   */
  const imageWriteToken = useRef(0)
  useEffect(() => {
    const token = imageWriteToken.current + 1
    imageWriteToken.current = token
    if (image === '') { saveReverseImage(null); return }
    void (async () => {
      let value = image
      if (value.length > MAX_IMAGE_SOFT_CHARS) value = await recompressForStorage(value)
      if (imageWriteToken.current !== token) return
      if (value.length > MAX_IMAGE_CHARS) {
        saveReverseImage(null)
        console.warn(`[dsh-creative-studio] 源图 ${Math.round(image.length / 1024)} KB 超过 localStorage 预算，这张图不记住（参数与正文照常记住）`)
        return
      }
      saveReverseImage(value)
    })()
  }, [image])

  /** 恢复回来的图若没带尺寸（旧存档 / 手改过），补测一次。 */
  useEffect(() => {
    if (image === '' || (meta.width > 0 && meta.height > 0)) return
    let cancelled = false
    void imageSize(image).then((size) => {
      if (cancelled || size.width <= 0 || size.height <= 0) return
      setMeta({ width: size.width, height: size.height, aspect: aspectOf(size.width, size.height) })
    })
    return () => { cancelled = true }
  }, [image, meta])

  /** 行内提示，几秒后自动消失。 */
  const flash = useCallback((kind: 'ok' | 'err', text: string) => {
    setNotice({ kind, text })
    if (noticeTimer.current !== undefined) window.clearTimeout(noticeTimer.current)
    noticeTimer.current = window.setTimeout(() => setNotice(undefined), kind === 'ok' ? 2000 : 6000)
  }, [])

  /**
   * 卸载时只清行内提示的定时器。
   *
   * **刻意不再 abort 在飞请求**（2026-11-08 修）：切到别的会话 = 面板卸载，
   * 原来这里会把一次 175 秒的反推一起掐掉。请求现在归执行体管，
   * 只有用户点「取消」才中止。
   */
  useEffect(() => () => {
    if (noticeTimer.current !== undefined) window.clearTimeout(noticeTimer.current)
  }, [])

  /**
   * 当前聊天模型：进面板拉一次，并在**每次切回图→词模式**时刷新。
   * 老板在 DSH 里换了默认模型，切回面板就能看到新的，不必重启插件。
   */
  useEffect(() => {
    const controller = new AbortController()
    setActiveModel(undefined)
    backend.activeModel(controller.signal).then(setActiveModel).catch((error: unknown) => {
      setActiveModel({ ok: false, code: 'active-model-unreachable', message: error instanceof Error ? error.message : String(error) })
    })
    return () => controller.abort()
  }, [])

  /** 「重新检测模型」按钮：老板在 DSH 换模型后手动刷新。 */
  const refreshActiveModel = useCallback(() => {
    const controller = new AbortController()
    setActiveModel(undefined)
    backend.activeModel(controller.signal).then(setActiveModel).catch((error: unknown) => {
      setActiveModel({ ok: false, code: 'active-model-unreachable', message: error instanceof Error ? error.message : String(error) })
    })
  }, [])

  /**
   * 反推技能状态：进面板拉一次。
   *
   * 老板 2026-11-16：技能要可配置且**可见** —— 技能升级 / 换目录后，面板上要能确认
   * 「到底加载了几个文件、什么时候的」，而不是靠猜「这次反推用的是不是新技能」。
   */
  const refreshSkill = useCallback(() => {
    const controller = new AbortController()
    backend.reverseSkill(controller.signal).then(setSkill).catch(() => { /* 状态只是显示，读不到不影响反推 */ })
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    backend.reverseSkill(controller.signal).then(setSkill).catch(() => { /* 同上 */ })
    return () => controller.abort()
  }, [])

  /**
   * 已用秒数：从 `run.startedAt` 现算，不存进 state。
   *
   * 这样「切走再回来」看到的是真实已用时间（不是从 0 重新计），而 running 态
   * 只要一个 500ms 心跳把它刷新出来。
   */
  const [nowTick, setNowTick] = useState(() => Date.now())
  useEffect(() => {
    if (run.kind !== 'running') return
    const timer = window.setInterval(() => setNowTick(Date.now()), 500)
    return () => window.clearInterval(timer)
  }, [run])
  const elapsed = run.kind === 'running'
    ? Math.max(0, Math.round((nowTick - run.startedAt) / 1000))
    : run.kind === 'interrupted' ? Math.round(run.elapsedMs / 1000) : 0

  /**
   * 拿不到聊天模型时自动重探一次（与旧版行为一致：失败后立刻刷新那个 model chip）。
   */
  useEffect(() => {
    if (run.kind === 'error' && run.title === '拿不到当前聊天模型') refreshActiveModel()
  }, [run, refreshActiveModel])

  /**
   * 这里**故意没有**「消费模型推荐卡片」的 effect（2026-11-22 删）。
   *
   * 旧行为：反推结束后把模型/本地推断推荐的卡片自动塞进参数（等于替用户勾选）。
   * 老板要求「启动去掉默认，需要时我自己勾选」——现在建议行不预选任何卡，
   * 卡片只来自用户自己点；推荐 id 仍随响应回来，但界面不再消费。
   */

  /** 选主体（人物 / 非人物）：两套参数互不混用，切换只改 subject。 */
  const chooseSubject = useCallback((subject: SubjectKind) => {
    setOptions((current) => ({ ...current, subject }))
  }, [])

  /** 改某个部位的来源（保留原图 / 参考图 / 自填）。 */
  const chooseSource = useCallback((id: PartId, source: PartOption['source']) => {
    setOptions((current) => {
      if (current.subject !== 'person') return current
      const previous = partOf(current, id)
      return { ...current, parts: { ...current.parts, [id]: { ...previous, source } } }
    })
  }, [])

  /** 改某个部位的自填文字。 */
  const setPartText = useCallback((id: PartId, text: string) => {
    setOptions((current) => {
      if (current.subject !== 'person') return current
      const previous = partOf(current, id)
      return { ...current, parts: { ...current.parts, [id]: { ...previous, text } } }
    })
  }, [])

  /** 勾 / 取消某个部位的「单独参考图」（仅 身材 / 服装 / 姿势 有）。 */
  const toggleOwnRef = useCallback((id: PartId) => {
    setOptions((current) => {
      if (current.subject !== 'person') return current
      const previous = partOf(current, id)
      return { ...current, parts: { ...current.parts, [id]: { ...previous, ownRef: !previous.ownRef } } }
    })
  }, [])

  /** NSFW 三档。 */
  const chooseNsfw = useCallback((tier: NsfwTier) => {
    setOptions((current) => ({ ...current, nsfw: tier }))
  }, [])

  /** 非人物：修改风格 / 部分内容的一条自由文本（空 = 纯复刻）。 */
  const setModifyText = useCallback((modifyText: string) => {
    setOptions((current) => ({ ...current, modifyText }))
  }, [])

  /**
   * 反推能接受的图片类型（2026-12-01 P2-R3）。
   *
   * 与宿主 `decodeDataUrl` 的白名单保持一致：以前 accept 写成 `image/*`，SVG / BMP /
   * AVIF 这类「小于 1536 就不会被 canvas 转码」的格式会原样上送，被宿主拒掉，
   * 而界面给的建议是「换一张更小的图（长边 ≤ 2048）」—— 方向完全指错。
   */
  const REVERSE_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

  /** 选图：读 → 缩 → 记尺寸。 */
  const acceptFile = useCallback(async (file: File) => {
    // `file.type` 为空（部分系统/剪贴板来源）时交给宿主白名单兜底，不在这里误杀。
    if (file.type !== '' && !REVERSE_IMAGE_TYPES.has(file.type)) {
      flash('err', '只支持 PNG / JPEG / WebP / GIF；SVG、BMP、AVIF 请先另存为 PNG 再拖进来')
      return
    }
    if (file.type === '' && !/\.(png|jpe?g|webp|gif)$/iu.test(file.name)) {
      flash('err', '只支持 PNG / JPEG / WebP / GIF；SVG、BMP、AVIF 请先另存为 PNG 再拖进来')
      return
    }
    try {
      const original = await readAsDataUrl(file)
      const reduced = await shrink(original)
      const size = await imageSize(reduced)
      setImage(reduced)
      setMeta({ width: size.width, height: size.height, aspect: aspectOf(size.width, size.height) })
      // 换图意味着上一条结果作废（它是旧图的），连中断标记一起清掉。
      clearRun()
      setNotice(undefined)
    } catch (error) {
      flash('err', `读取图片失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }, [flash])

  // 拖入 / 粘贴
  const onDrop = useCallback((event: React.DragEvent) => {
    event.preventDefault()
    const file = event.dataTransfer?.files?.[0]
    if (file !== undefined) void acceptFile(file)
  }, [acceptFile])

  useEffect(() => {
    const onPaste = (event: ClipboardEvent): void => {
      const items = event.clipboardData?.items
      if (items === undefined) return
      for (const item of items) {
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile()
          if (file !== null) { void acceptFile(file); return }
        }
      }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [acceptFile])

  /**
   * 反推前置条件：有图 + 不在跑 + 拿得到当前聊天模型 + 选了「自填」的部位都写了内容。
   *
   * 自填为空时不能反推：否则后台只能给它一句空话（旧实现是拼一个「需补充…」占位符）。
   * 非人物模式不需要参考图、也不看四部位。
   */
  const blankParts = useMemo(() => emptyTextParts(options), [options])
  const canReverse = image !== '' && run.kind !== 'running' && activeModel?.ok === true
    && blankParts.length === 0

  /**
   * 反推。
   *
   * 请求不在这里发，交给执行体（`startReverse`）：组件随时可能被卸载，
   * 而一次反推要跑 60–175 秒 —— 请求必须活得比面板久。
   *
   * 反推阶段只发一张原图：参考图是在生图阶段才贴的，这里只把「每个部位从哪来」的
   * 来源表（options）交给执行体。
   */
  const reverse = useCallback(() => {
    if (image === '' || run.kind === 'running') return
    setNotice(undefined)
    startReverse({ source: image }, options)
  }, [image, options, run])

  /** 取消在飞反推：这是唯一会中止上游（省 token）的入口。 */
  const cancel = useCallback(() => {
    cancelReverse()
    flash('err', '已取消')
  }, [flash])

  /** 正文（单版）。 */
  const currentText = run.kind === 'done' ? run.text : ''
  const sections = useMemo(() => parseSections(currentText), [currentText])

  /**
   * 提示词卡片 + 六段导航（2026-11-08 界面改版新增）。
   *
   * 六段正文动辄 3000 字，卡片要滚很久才看到第 5、6 段。导航条只做两件事：
   * 点一下跳到某段、滚动时告诉你在第几段。**不碰正文渲染** —— 解析失败时
   * `sections` 为空，导航整条不出现，正文照旧走纯文本兜底。
   */
  const cardRef = useRef<HTMLDivElement | null>(null)
  const [activeSection, setActiveSection] = useState(0)

  const jumpToSection = useCallback((index: number) => {
    const box = cardRef.current
    if (box === null) return
    const heading = box.querySelectorAll('h4').item(index)
    if (heading === null) return
    const delta = heading.getBoundingClientRect().top - box.getBoundingClientRect().top
    box.scrollTo({ top: box.scrollTop + delta - 8, behavior: 'smooth' })
    setActiveSection(index)
  }, [])

  const syncActiveSection = useCallback(() => {
    const box = cardRef.current
    if (box === null) return
    const headings = box.querySelectorAll('h4')
    const top = box.getBoundingClientRect().top
    let index = 0
    for (let i = 0; i < headings.length; i += 1) {
      const heading = headings.item(i)
      if (heading !== null && heading.getBoundingClientRect().top - top <= 32) index = i
    }
    setActiveSection(index)
  }, [])

  /**
   * 参考图计划（编号 / 分工 / 槽位提示同源）：由 `src/reverse/plan.ts` 从选项算出来。
   * 界面只负责把它显示在参数带底部；「参考图 N」的编号只有这一处定义。
   */
  const plan = useMemo(() => planReferences(options), [options])
  const referenceHint = referenceHintText(plan)
  const isPerson = options.subject === 'person'
  /** 「已改 N 项」：偏离默认的部位 + 非默认 NSFW（非人物是修改要求非空）。 */
  const selectedCount = changedCount(options)
  /** 技能就绪（未加载完不算异常，不染红）。 */
  const skillHealthy = skill !== undefined && skill.ok === true && skill.ready === true
  /** NSFW 当前档的说明：按钮悬停之外，选中那档在行尾也写清楚。 */
  const nsfwHint = NSFW_OPTIONS.find((item) => item.id === options.nsfw)?.hint ?? ''
  const subjectHint = SUBJECT_OPTIONS.find((item) => item.id === options.subject)?.hint ?? ''

  const copyPrompt = useCallback(async () => {
    if (currentText === '') return
    try {
      await navigator.clipboard.writeText(currentText)
      flash('ok', '提示词已复制')
    } catch {
      flash('err', '复制失败：浏览器拒绝了剪贴板权限')
    }
  }, [currentText, flash])

  return (
    <>
      {/* ------------------------------ 左：素材 ------------------------------ */}
      <div className={styles.left}>
        <div className={styles.rowLabel}>
          参考图
          <span className={styles.hint}>拖入 / Ctrl+V / 点击</span>
        </div>

        {/* 2026-12-01 P2-R2：拖入处理提到整个区域上 —— 旧实现只挂在「空态那个按钮」上，
            已经有图时再拖一张，浏览器会把图片打开、面板直接切走。 */}
        <div
          className={`${styles.imgZone} ${image === '' ? styles.imgZoneEmpty : ''}`}
          onDragOver={(event) => { event.preventDefault() }}
          onDrop={onDrop}
        >
          {image === '' ? (
            <>
              <button
                type="button"
                className={styles.imgDrop}
                onClick={() => document.getElementById('studio-reverse-file')?.click()}
                onDragOver={(event) => event.preventDefault()}
                onDrop={onDrop}
              >
                <span className={styles.dropIcon} aria-hidden="true"><ImageUpIcon size={22} /></span>
                <b className={styles.dropTitle}>把图片拖到这里</b>
                <span className={styles.dropSub}>或按 Ctrl+V 粘贴 · 或点击选择文件</span>
              </button>
              <div className={styles.tip}>
                <InfoIcon size={13} />
                <span>用清晰、光线自然的原图，反推会更准。</span>
              </div>
            </>
          ) : (
            <>
              <img className={styles.imgPreview} src={image} alt="反推源图" />
              {/* 右上角悬浮工具：更换 / 移除（SVG 图标，不再用 ✕ 字符） */}
              <div className={styles.imgTools}>
                <button
                  type="button"
                  className={styles.imgTool}
                  title="更换这张图"
                  onClick={() => document.getElementById('studio-reverse-file')?.click()}
                >
                  <ImageUpIcon size={13} />
                  更换
                </button>
                <button
                  type="button"
                  className={styles.imgTool}
                  title="移除这张图"
                  aria-label="移除这张图"
                  onClick={() => { setImage(''); setMeta({ width: 0, height: 0, aspect: '—' }); clearRun() }}
                >
                  <XIcon size={13} />
                  移除
                </button>
              </div>
              <div className={styles.metaBar}>
                <span className={styles.k}>{meta.width > 0 ? `${meta.width} × ${meta.height}` : '未选图'}</span>
                <span className={styles.k}>{meta.aspect}</span>
                {/* 反推成功后显示图片类型；来源只放进 title（悬停可见），默认行内保持干净 */}
                <span
                  className={styles.k}
                  title={
                    run.kind === 'done' && run.type !== ''
                      ? run.typeSource === 'inferred'
                        ? '模型没给类型，这是按正文关键词本地推断的'
                        : '由反推模型判定'
                      : undefined
                  }
                >
                  {run.kind === 'done' && run.type !== ''
                    ? run.type
                    : isPerson ? '人物' : '非人物'}
                </span>
                <span className={styles.metaState}>就绪</span>
              </div>
            </>
          )}
        </div>

        <input
          id="studio-reverse-file"
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif"
          style={{ display: 'none' }}
          onChange={(event) => {
            const file = event.target.files?.[0]
            if (file !== undefined) void acceptFile(file)
            event.target.value = ''
          }}
        />

        {/* 参数带（v0.7.1 参数区左移）：白卡，紧接参考图下方；标题 + 右侧纯文本状态（模型 / 技能 / 已改计数）；
            人物：主体 → 组头 → 四部位 → NSFW → 参考图提示；非人物：主体 → 修改要求 */}
        <div className={styles.band} data-act="reverse-params">
          <div className={styles.bandTop}>
            <span className={styles.bandTitle}>反推参数</span>
            {/* 状态区纯文本：模型 / 技能都可点一下重新检测，已改计数只在 N>0 时出现 */}
            <div className={styles.bandStatus}>
              <button
                type="button"
                className={styles.statusBtn}
                title={
                  activeModel === undefined
                    ? '正在读取 DSH 当前配置的聊天模型'
                    : activeModel.ok
                      ? `反推用的聊天模型：${activeModel.provider ?? '?'} / ${activeModel.model ?? '?'}（来自 DSH 当前配置，不是生图模型）。点一下可重新检测。`
                      : (activeModel.message ?? '读不到当前聊天模型')
                }
                onClick={refreshActiveModel}
              >
                {activeModel === undefined
                  ? '模型检测中…'
                  : activeModel.ok
                    ? `模型 ${activeModel.provider ?? '?'} / ${activeModel.model ?? '?'}`
                    : '⚠ 未检测到聊天模型'}
              </button>
              <button
                type="button"
                className={`${styles.statusBtn} ${skill === undefined || skillHealthy ? '' : styles.statusWarn}`}
                title={skill === undefined
                  ? '正在读取反推技能状态'
                  : skill.ok === true
                    ? `技能目录：${skill.dir ?? '?'}\n来源：${skill.source === 'config' ? '配置项' : '默认目录'}\n已加载：${(skill.files ?? []).map((file) => `${file.name}（${Math.round(file.bytes / 102.4) / 10} KB）`).join('、') || '无'}\n共 ${Math.round((skill.totalBytes ?? 0) / 102.4) / 10} KB，更新时间 ${skill.updatedAt === undefined || skill.updatedAt === 0 ? '未知' : new Date(skill.updatedAt).toLocaleString()}。点一下可重新检测。`
                    : (skill.message ?? '技能状态读取失败')}
                onClick={refreshSkill}
              >
                {skill === undefined
                  ? '技能检测中…'
                  : skill.ok !== true
                    ? '⚠ 技能状态读不到'
                    : skill.ready !== true
                      ? '⚠ 反推技能未找到（质量会退化）'
                      : `技能 ${(skill.files ?? []).length} 文件 · ${skill.updatedAt === undefined || skill.updatedAt === 0 ? '—' : new Date(skill.updatedAt).toLocaleDateString('zh-CN', { month: '2-digit', day: '2-digit' })}`}
              </button>
              {selectedCount > 0 && (
                <span className={styles.cnt} title="与默认参数相比的改动项数">已改 {selectedCount} 项</span>
              )}
            </div>
          </div>
          {activeModel !== undefined && !activeModel.ok && (
            <div className={styles.modelError} title={activeModel.message ?? ''}>
              拿不到 DSH 当前配置的聊天模型，反推已禁用（不会偷偷换用其它模型）。{activeModel.message ?? ''}
            </div>
          )}
          {skill !== undefined && skill.ok === true && skill.ready !== true && (
            <div className={styles.modelError}>
              没读到反推技能（{skill.dir ?? '默认目录'}）。反推仍能跑，但少了技能里的分类学/模板，质量会明显下降：
              在「连接配置 → 反推技能目录」里填技能路径，或把技能装到默认目录。
            </div>
          )}
          {/* 主体：手动二选一（默认人物）。不预判、不猜图。 */}
          <div className={styles.optRow} data-act="subject-row">
            <span className={styles.cl}>主体</span>
            <div className={styles.seg} role="group" aria-label="主体">
              {SUBJECT_OPTIONS.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  title={item.hint}
                  aria-pressed={options.subject === item.id}
                  className={`${styles.segBtn} ${options.subject === item.id ? styles.segOn : ''}`}
                  onClick={() => chooseSubject(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </div>
            <span className={styles.rowHint} title={subjectHint}>{subjectHint}</span>
          </div>

          {isPerson ? (
            <>
              <div className={`${styles.groupHead} ${styles.rowDivider}`}>
                <span className={styles.groupName}>要改的部位</span>
                <span className={styles.groupHint}>没点到的部位原样保留</span>
              </div>
              {PART_IDS.map((id) => {
                const spec = PART_SPECS[id]
                const part = partOf(options, id)
                const refIndex = part.source === 'reference' ? referenceIndexOf(plan, id) : undefined
                return (
                  <div key={id} className={styles.partBlock} data-part={id}>
                    <div className={styles.optRow}>
                      <span className={styles.cl}>{spec.label}</span>
                      <div className={styles.seg} role="group" aria-label={spec.label}>
                        {SOURCE_OPTIONS.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            title={item.hint}
                            aria-pressed={part.source === item.id}
                            className={`${styles.segBtn} ${part.source === item.id ? styles.segOn : ''}`}
                            onClick={() => chooseSource(id, item.id)}
                          >
                            {item.label}
                          </button>
                        ))}
                      </div>
                      {part.source === 'reference' && (
                        <>
                          {spec.canOwnRef && (
                            <label
                              className={styles.ownRef}
                              title="不勾：和别的部位共用主参考图；勾上：这个部位单独用一张参考图"
                            >
                              <input
                                type="checkbox"
                                checked={part.ownRef}
                                onChange={() => toggleOwnRef(id)}
                              />
                              单独参考图
                            </label>
                          )}
                          {refIndex !== undefined && (
                            <span
                              className={styles.refNo}
                              title="生图时贴第几张参考图；与最终提示词开头分工表的编号一致"
                            >
                              参考图 {refIndex}
                            </span>
                          )}
                        </>
                      )}
                    </div>
                    {part.source === 'text' && (
                      <div className={styles.textRow}>
                        <span className={styles.cl} aria-hidden="true" />
                        <input
                          className={`${styles.textInput} ${part.text.trim() === '' ? styles.textInputEmpty : ''}`}
                          aria-label={`${spec.label}的自填描述`}
                          placeholder={spec.placeholder}
                          value={part.text}
                          maxLength={1000}
                          onChange={(event) => setPartText(id, event.target.value)}
                        />
                        {part.text.trim() === '' ? (
                          <span className={styles.warnText}>写一句描述，才能反推</span>
                        ) : null}
                      </div>
                    )}
                  </div>
                )
              })}

              {/* NSFW 三档（次要设置，放末尾）：不处理（默认）/ 轻度 / 中度 */}
              <div className={`${styles.optRow} ${styles.rowDivider}`} data-act="nsfw-row">
                <span className={styles.cl}>NSFW</span>
                <div className={styles.seg} role="group" aria-label="NSFW 优化">
                  {NSFW_OPTIONS.map((item) => (
                    <button
                      key={item.id === '' ? 'none' : item.id}
                      type="button"
                      title={item.hint}
                      aria-pressed={options.nsfw === item.id}
                      className={`${styles.segBtn} ${options.nsfw === item.id ? styles.segOn : ''}`}
                      onClick={() => chooseNsfw(item.id)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                <span className={styles.rowHint} title={nsfwHint}>{nsfwHint}</span>
              </div>

              {/*
                生图时要贴几张、各是什么角色。由 `plan.ts` 的参考图计划生成，
                与最终提示词开头的分工表、生图面板槽位标签同源。计划为空时也会明确写
                「不需要贴参考图」——让「现在不贴图」成为一个看得见的状态。
              */}
              <div className={styles.refHint} data-act="reference-hint" title={referenceHint}>
                <ImageGenIcon size={14} />
                <span>{referenceHint}</span>
              </div>
            </>
          ) : (
            <>
              <div className={`${styles.modifyHead} ${styles.rowDivider}`}>
                <span className={styles.cl}>修改要求</span>
                <span className={styles.hintText} title="留空 = 原样复刻；只改你写到的部分，没提到的照原图">留空 = 原样复刻；只改你写到的部分，没提到的照原图</span>
              </div>
              <textarea
                className={styles.textArea}
                aria-label="修改要求"
                placeholder="例如：改成油画风格，背景换成海边黄昏，主色调压成暖橙"
                value={options.modifyText}
                maxLength={2000}
                onChange={(event) => setModifyText(event.target.value)}
              />
            </>
          )}
        </div>

        <div className={styles.leftFoot}>
          {/*
            「反推 + 用这段去生图」并排（老板 2026-11-16 截图 ①）。
            原来「用这段去生图」钉在右栏最底部的动作条上，提示词一长就得滚到底才点得到；
            现在紧跟反推按钮 —— 与生图面板「生成 + 清空」同一套排法：主按钮 flex:1 占剩余，
            次级按钮自动宽、两者等高 40px。
          */}
          <div className={styles.actRow} data-act="reverse-row">
            {run.kind === 'running' ? (
              <button type="button" className={styles.reverseBtn} onClick={cancel}>
                <span className={styles.spin} aria-hidden="true" />
                反推中 {elapsed}s · 点此取消
              </button>
            ) : (
              <button type="button" className={styles.reverseBtn} disabled={!canReverse} onClick={() => void reverse()}>
                <SparkIcon size={15} />
                {run.kind === 'done' ? '重新反推' : '反推'}
              </button>
            )}
            <button
              type="button"
              className={styles.goBtn}
              disabled={currentText === ''}
              title={currentText === '' ? '先反推出一段提示词，再送去生图' : '把这段提示词带进「词 → 图」'}
              onClick={() => { if (currentText !== '') onUsePrompt(currentText, run.kind === 'done' ? run.referenceSlots : []) }}
            >
              用这段去生图
              <ArrowRightIcon size={15} />
            </button>
          </div>
          <div className={styles.footNote}>
            {run.kind === 'done' ? `上次 ${(run.elapsedMs / 1000).toFixed(1)}s · 失败不计费` : '六段结构 · 失败不计费'}
          </div>
          {notice !== undefined && (
            <div className={`${styles.notice} ${notice.kind === 'ok' ? styles.noticeOk : styles.noticeErr}`} title={notice.text}>
              {notice.text}
            </div>
          )}
        </div>
      </div>

      {/* ------------------------------ 右：产物 ------------------------------ */}
      <div className={styles.right}>
        {/* 提示词白卡：头部（标题 + 写法 + 参数已改提醒 + 重反推）→ 六段导航 → 正文/空态 → 卡脚动作条 */}
        <div className={styles.promptPanel}>
          <div className={styles.promptHead}>
            <span className={styles.label}>提示词</span>
            {run.kind === 'done' && (
              <span className={styles.hintText}>GPT Image 写法</span>
            )}
            {run.kind === 'done' && !optionsEquivalent(run.options, options) && (
              <span className={styles.staleTag} title="改完参数要点「重反推」，正文才会按新参数重写">
                参数已改，正文是上一次的
              </span>
            )}
            <span className={styles.headSpacer} />
            {run.kind === 'done' && (
              <button
                type="button"
                className={styles.mini}
                /* 2026-12-01 P2-R5：与主按钮同一条判据 —— 模型不可用/B3C3 未填时别让它可点
                   （一点就会清掉上次结果再失败一次）。 */
                disabled={!canReverse}
                title={canReverse ? '按当前参数重新反推' : '当前条件不满足，无法重反推'}
                onClick={() => void reverse()}
              >
                <RetryIcon size={13} />
                重反推
              </button>
            )}
          </div>

          {/* 六段导航：只在正文真的解析出结构时出现，解析失败不占位 */}
          {run.kind === 'done' && sections.length > 0 && (
            <div className={styles.nav}>
              {sections.map((section, index) => {
                const label = section.title.replace(/^#\s*\d+\s*-\s*/, '')
                return (
                  <button
                    key={index}
                    type="button"
                    className={`${styles.navPill} ${activeSection === index ? styles.navPillOn : ''}`}
                    title={`跳到第 ${index} 段：${label}`}
                    onClick={() => jumpToSection(index)}
                  >
                    {index} {label}
                  </button>
                )
              })}
            </div>
          )}

          {/* 提示词正文：四种态都在卡内；空态是六段结构模板（不放示例提示词 / 最近作品） */}
          <div className={styles.promptCard} ref={cardRef} onScroll={syncActiveSection}>
            {run.kind === 'running' ? (
              <div className={styles.stateBox}>
                <div className={styles.skelWrap}>
                  <div className={styles.skelLine} style={{ height: 13 }} />
                  <div className={styles.skelLine} />
                  <div className={styles.skelLine} />
                  <div className={styles.skelLine} />
                  <div className={styles.skelLine} style={{ height: 13, marginTop: 6 }} />
                  <div className={styles.skelLine} />
                  <div className={styles.skelLine} />
                </div>
                <div className={styles.stateStatus}>
                  <span className={styles.spinDark} aria-hidden="true" />
                  正在读图并生成提示词… {elapsed}s
                </div>
              </div>
            ) : run.kind === 'error' ? (
              <div className={`${styles.stateBox} ${styles.stateBoxErr}`}>
                <div className={styles.errTitle}><ErrorGlyphIcon size={18} /> {run.title}</div>
                {run.detail !== undefined && <div className={styles.errRaw}>{run.detail}</div>}
                {run.hint !== undefined && <div className={styles.errHint}>{run.hint}</div>}
              </div>
            ) : run.kind === 'interrupted' ? (
              // 刷新 / 关窗会把浏览器那边一起打死（改不了），但必须如实说，不装成没跑过。
              <div className={styles.stateBox}>
                <ClockIcon size={22} />
                <div className={styles.stateTitle}>上次反推被中断（刷新或关窗时打断）</div>
                <div className={styles.errHint}>
                  已跑 {elapsed} 秒，结果没拿到；图和参数都还在，点「反推」重跑一次即可。
                </div>
              </div>
            ) : run.kind === 'done' ? (
              sections.length === 0 ? (
                // 模型没按六段输出：原样显示，不假装结构化
                <pre className={styles.promptPlain}>{currentText}</pre>
              ) : sections.map((section, index) => (
                <div key={index}>
                  <h4>
                    <span className={styles.secNo}>{index}</span>
                    {section.title.replace(/^#\s*\d+\s*-\s*/, '')}
                    {section.en !== undefined && <span className={styles.en}>{section.en}</span>}
                  </h4>
                  {section.lines.map((line, lineIndex) => (
                    <p key={lineIndex}>{renderInline(line)}</p>
                  ))}
                </div>
              ))
            ) : (
              <div className={`${styles.stateBox} ${styles.emptyBox}`}>
                <div className={styles.emptyTitle}>还没有提示词</div>
                <div className={styles.emptySub}>左边放一张图，点「反推」；参数在图片下方，改完直接生效</div>
                <ol className={styles.tplList} aria-label="六段结构模板">
                  {PROMPT_STRUCTURE.map((item, index) => (
                    <li key={item.name} className={styles.tplItem}>
                      <span className={styles.tplNo}>{index}</span>
                      <span className={styles.tplName}>{item.name}</span>
                      <span className={styles.tplDesc}>{item.desc}</span>
                    </li>
                  ))}
                </ol>
              </div>
            )}
          </div>

          {/* 卡脚动作条：复制 / 另存 / 统计。「用这段去生图」只在左栏反推按钮旁，
              这里不再放第二个入口（同一动作两个按钮只会让人犹豫点哪个）。 */}
          <div className={styles.actBar} data-act="prompt-actions">
            <button type="button" className={styles.mini} disabled={run.kind !== 'done'} onClick={() => void copyPrompt()}>
              <CopyIcon size={13} />
              复制
            </button>
            <button
              type="button"
              className={styles.mini}
              disabled={currentText === ''}
              onClick={() => {
                if (currentText === '') return
                const blob = new Blob([currentText], { type: 'text/plain;charset=utf-8' })
                const url = URL.createObjectURL(blob)
                const anchor = document.createElement('a')
                anchor.href = url
                anchor.download = `prompt-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '')}.txt`
                anchor.click()
                URL.revokeObjectURL(url)
              }}
            >
              <SaveIcon size={13} />
              另存 txt
            </button>
            {run.kind === 'done' && (
              <span className={styles.actMeta}>
                <span className={styles.actNum}>{currentText.length} 字</span>
                {run.type !== '' && <span className={styles.actTag}>{run.type}</span>}
                {run.model !== '' && (
                  <span className={styles.actNum}>{run.provider === '' ? run.model : `${run.provider}/${run.model}`}</span>
                )}
                <span className={styles.actNum}>{(run.elapsedMs / 1000).toFixed(1)}s</span>
              </span>
            )}
          </div>
        </div>

      </div>
    </>
  )
}

/** 供自检脚本使用：六段解析与画幅推断是纯函数，可以离线断言。 */
export { parseSections, aspectOf, shrink }
