/**
 * 反推工作区（图 → 词）。
 *
 * 版式取自已确认的细化原型：左栏素材 + 触发，右栏「参数带 + 提示词产物」。
 * 参数带放在**右栏顶部横排**（不是左栏折叠块）—— 这是老板 2026-11-03 明确要求
 * 改掉的布局，不能退回旧形态。
 *
 * 与旧反推插件的差别：
 *   · 结果不再「送往生图」跨插件跑，而是点一下直接切到本面板的「词 → 图」模式；
 *   · 失败态给模型原文 + 可操作建议（超时/拒绝/未配置），不再只显示一行红字；
 *   · 反推中显示骨架屏与已用时，可取消。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import styles from './reverse.module.css'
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
  DEFAULT_LOCKS,
  LOCK_DIMENSIONS,
  MAX_IMAGE_CHARS,
  MAX_IMAGE_SOFT_CHARS,
  loadReverseSnapshot,
  patchReverseSnapshot,
  saveReverseImage,
  type LoadedReverse,
} from '../reverse/persist.ts'
import type { ActiveModelResult, Backend, ReferenceSlotPlan, ReverseCard, ReverseCardGroup, ReverseOptions, ReverseSkillStatus } from './types.ts'
import { PARAM_NOTE_GROUPS, activeNotes, type ActiveNote, type ParamNoteGroupId } from '../shared/param-notes.ts'
import { clothingIssue, poseIssue, poseSelectable, optionsOf, defaultOf, personOf, clothingOf, poseOf, redrawOf, lockStrengthOf, nsfwOf, dialectOf } from '../reverse/spec.ts'
import { buildDelta, referenceHintText } from '../reverse/delta.ts'
import { advancedSummary, CARD_PREVIEW, optionsEquivalent, visibleSuggestedCards } from './reverse-ui.ts'

/** 后端单例（整个面板共用一份，避免每次渲染重建）。 */
const backend: Backend = createHttpBackend()

/** 上传前把图缩到长边 1536：反推只需要看清构图与光影，原图直传会让请求体膨胀。 */
const MAX_EDGE = 1536
/** JPEG 质量。 */
const JPEG_QUALITY = 0.85

/**
 * 档位表全部来自 `src/reverse/spec.ts`（单一事实源，2026-11-16 重构）。
 *
 * 以前这一块是「七处手抄」里的一处：`PERSON_MODES` / `CLOTHING_MODES` / `POSE_MODES` /
 * `REDRAW_MODES` / `LOCK_STRENGTHS` / `NSFW_TIERS` / `DIALECTS` 各自写一遍 label 与 hint，
 * 与 `rules.ts` 的正文、`param-notes.ts` 的说明、`persist.ts` 的枚举、自检断言全靠人工
 * 对齐 —— 改一处必漏一处。现在界面只是 spec 的一个视图，按钮文字与悬停说明都从它来。
 */
const DIALECTS = optionsOf('dialect')
const NSFW_TIERS = optionsOf('nsfw')
const PERSON_MODES = optionsOf('person')
const LOCK_STRENGTHS = optionsOf('lockStrength')
const CLOTHING_MODES = optionsOf('clothing')
const POSE_MODES = optionsOf('pose')
const REDRAW_MODES = optionsOf('redraw')

/** 运行态类型搬到了执行体（`./reverse-runner.ts`）：状态不再只属于这一次挂载。 */

/** 图片元信息（判定行的数据源）。 */
interface ImageMeta {
  width: number
  height: number
  aspect: string
}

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
  // 默认参数集中在持久化层：读不到存档时也要用同一份，避免两处各写一套。
  const [options, setOptions] = useState<ReverseOptions>(boot.options)
  /**
   * 运行态来自模块作用域的执行体（`./reverse-runner.ts`）。
   *
   * 这么做是为了让「切走」不再等于「取消」：请求挂在执行体上，组件卸载只是退订，
   * 跑完照样落盘；重新挂载时这里立刻拿到 running（带真实已用秒数）或 done。
   */
  const run: RunState = useSyncExternalStore(subscribeRunner, runnerState, runnerState)
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | undefined>(undefined)
  const [groups, setGroups] = useState<ReverseCardGroup[]>([])
  const [groupsNote, setGroupsNote] = useState<string | undefined>(undefined)
  const [groupIndex, setGroupIndex] = useState(0)
  /** 「建议」行是否展开这一套的全部卡片（默认只露前 {@link CARD_PREVIEW} 张）。 */
  const [cardsExpanded, setCardsExpanded] = useState(false)
  /**
   * 当前 DSH 配置的**聊天模型**（反推要用它做多模态读图）。
   * `undefined` = 还在探测；`ok:false` = 拿不到，此时反推按钮禁用并说明原因。
   */
  const [activeModel, setActiveModel] = useState<ActiveModelResult | undefined>(undefined)
  const [extraOpen, setExtraOpen] = useState(false)
  /** 「高级」折叠行是否展开（默认收起：锁脸强度 + 锁定维度不是每次都动）。 */
  const [advancedOpen, setAdvancedOpen] = useState(false)
  /** 反推技能状态（目录 / 文件数 / 更新时间），技能升级后能当场看到是否生效。 */
  const [skill, setSkill] = useState<ReverseSkillStatus | undefined>(undefined)

  const noticeTimer = useRef<number | undefined>(undefined)

  /* ------------------------------------------------------------ 跨卸载持久化

     切到别的会话时主区面板会被卸载，切回来是重新挂载。下面三段 effect 就是为这条
     生命周期写的：状态一变就写进 localStorage，挂载时（见上面的 bootRef）再读回来。
     参数 + 正文那条小，图那条大，分两条键各写各的。 */

  /**
   * 参数 + 尺寸落盘。
   *
   * 只写自己负责的字段（读-改-写）：结果、中断标记、待消费卡片由执行体写，
   * 而执行体可能在面板已经卸载之后才写 —— 两边整份覆盖会互相抹掉对方的字段。
   */
  useEffect(() => {
    patchReverseSnapshot({
      options,
      meta: meta.width > 0 && meta.height > 0 ? meta : null,
      hasImage: image !== '',
    })
  }, [options, meta, image])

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

  // 卡片库：进面板拉一次，失败只用提示，不影响反推
  useEffect(() => {
    const controller = new AbortController()
    backend.loadCards(controller.signal).then((result) => {
      setGroups(result.groups)
      setGroupsNote(result.message)
    }).catch(() => { /* loadCards 内部已兜底，这里只防未捕获拒绝 */ })
    return () => controller.abort()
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

  const setOpt = useCallback(<K extends keyof ReverseOptions>(key: K, value: ReverseOptions[K]) => {
    // 记一下「刚动了哪组」：参数影响条把它排到第一行 —— 选哪个就先看到哪个的解释。
    const touched: ParamNoteGroupId | undefined =
      key === 'person' ? 'person'
        : key === 'lockStrength' ? 'lock'
          : key === 'clothing' || key === 'clothingText' ? 'clothing'
            : key === 'pose' || key === 'poseText' ? 'pose'
              : key === 'redraw' ? 'redraw'
                : key === 'locks' ? 'locks'
                  : key === 'nsfw' ? 'nsfw'
                    : key === 'dialect' ? 'dialect'
                      : key === 'extra' ? 'extra'
                        : undefined
    if (touched !== undefined) setLastTouched(touched)
    setOptions((current) => ({ ...current, [key]: value }))
  }, [])

  const toggleLock = useCallback((dimension: string) => {
    setLastTouched('locks')
    setOptions((current) => {
      const locks = current.locks ?? []
      const next = locks.includes(dimension) ? locks.filter((item) => item !== dimension) : [...locks, dimension]
      return { ...current, locks: next }
    })
  }, [])

  const toggleCard = useCallback((card: ReverseCard) => {
    setLastTouched('cards')
    setOptions((current) => {
      const cards = current.cards ?? []
      const exists = cards.some((item) => item.name === card.name)
      const next = exists
        ? cards.filter((item) => item.name !== card.name)
        : [...cards, { name: card.name, why: card.why, ...card.promptFragment === undefined ? {} : { fragment: card.promptFragment } }]
      return { ...current, cards: next }
    })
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
   * 反推前置条件：有图 + 不在跑 + **拿得到当前聊天模型**。
   * 第三个条件是 2026-11-07 加的：以前读不到模型会静默回落到硬编码模型，
   * 现在宿主如实回 no-active-model，界面在反推前就禁用，不让用户白等。
   *
   * 2026-12-01 P2-R1：再加两条 —— B3「自填服装」/ C3「自填姿态」没填或填得不够时
   * **直接禁用反推**。旧实现只在按钮行尾渲染红字，`canReverse` 不看它，
   * 点下去会生成一份含「需补充…」占位符（B3）或静默回落「按原图」（C3）的提示词。
   */
  const clothingProblem = options.clothing === 'B3' ? clothingIssue(options.clothingText ?? '') : undefined
  const poseProblem = options.pose === 'C3' && poseSelectable(options) ? poseIssue(options.poseText ?? '') : undefined
  const canReverse = image !== '' && run.kind !== 'running' && activeModel?.ok === true
    && clothingProblem === undefined && poseProblem === undefined

  /**
   * 反推。
   *
   * 请求不在这里发，交给执行体（`startReverse`）：组件随时可能被卸载，
   * 而一次反推要跑 60–175 秒 —— 请求必须活得比面板久。
   *
   * 只发一张图（原图）：附加图已于 2026-11-16 删除，换脸 / 换衣 / 换姿势的图
   * 一律在生图阶段贴（需求 FR-1）。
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

  const selectedLocks = options.locks ?? []
  const selectedCards = options.cards ?? []
  const activeGroup = groups[groupIndex]
  /**
   * 建议行当前实际露出来的卡片（折叠 = 前 {@link CARD_PREVIEW} 张 + 已勾选的卡）。
   * 派生规则在 `reverse-ui.ts`，那边有离线断言。
   */
  const groupCards = activeGroup?.cards ?? []
  const shownCards = visibleSuggestedCards(groupCards, selectedCards, cardsExpanded)
  /** 折叠态下还没露出来的张数（「＋N」上的数字）。 */
  const moreCount = groupCards.length - shownCards.length

  /**
   * 参数影响说明（老板 2026-11-16 截图 ②）。
   *
   * 常驻条只讲「偏离默认的那几项」——默认值不占行，所以大多数时候 1–3 行；
   * 「全部档位说明」弹层展示全部档位，当前选中的那格高亮。
   * 文案与「哪些算当前生效」的推导都在 `src/shared/param-notes.ts`，
   * `scripts/rules-check.mjs` 离线断言防漂移。
   */
  /**
   * 本次要贴几张参考图、各是什么角色（与提示词开头的分工表同源）。
   *
   * 参数区底部那行小字就靠它：「生图需贴 2 张参考图：1 面部 · 2 服装」。
   * 抽成 Δ 派生而不是界面自己数，是因为编号顺序（面部 → 服装 → 姿态）只有一处定义。
   */
  const delta = useMemo(() => buildDelta(options), [options])
  const referenceHint = referenceHintText(delta)
  /**
   * 被档位冲突自动撤下的锁定维度（B2 锁服装 / A3·C2 锁姿态）。
   *
   * 界面上**必须看得见**：用户勾了「姿态」却因为选了 C2 被撤，不说明就是「我勾了怎么没生效」。
   * 与提示词里那句「已自动撤下」同源（都来自 Δ），不会一个说撤了一个没说。
   */
  const droppedLocks = delta.locks.dropped.map((item) => item.dimension)

  const [notesOpen, setNotesOpen] = useState(true)
  const [atlasOpen, setAtlasOpen] = useState(false)
  /**
   * 右栏滚动容器（「全部档位说明」弹层是绝对定位盖在它上面的）。
   *
   * 2026-11-17 OCR 评审 M6：右栏改成可滚动后，如果用户先滚到下面再开弹层，
   * 绝对定位的弹层会跟着滚走、顶部被裁。所以开弹层时把右栏滚回顶部，
   * 配合 CSS `.right[data-atlas-open] { overflow: hidden }` 保证弹层始终对齐可视区。
   */
  const rightRef = useRef<HTMLDivElement | null>(null)
  /** 最近改动过的参数组（「参数影响」条把它排到第一行）。 */
  const [lastTouched, setLastTouched] = useState<ParamNoteGroupId | undefined>(undefined)
  /**
   * 替换模式下常驻条**必须先说**「生图要贴几张、各是什么角色」（需求 FR-12.2）。
   *
   * 反推产出的正文里写着「参考图 1/2/3」，用户在生图时才第一次需要这些编号 ——
   * 等他在参数区底部找那行小字就太晚了（那行还可能在折叠区下面）。所以放进常驻条第一行。
   */
  const referenceNote = useMemo<ActiveNote[]>(() => {
    if (delta.referencePlan.length === 0) return []
    return [{
      key: 'refs:plan',
      label: `参考图 ${delta.referencePlan.length} 张`,
      where: '第 1 段归属句',
      change: referenceHint,
      effect: '生图时按参考图槽的标签逐张贴',
    }]
  }, [delta, referenceHint])
  const notes = useMemo(
    () => activeNotes(
      {
        person: options.person,
        lockStrength: options.lockStrength,
        clothing: options.clothing,
        pose: options.pose,
        redraw: options.redraw,
        nsfw: options.nsfw,
        dialect: options.dialect,
        locks: selectedLocks,
        cardNames: selectedCards.map((card) => card.name),
        extra: options.extra,
      },
      LOCK_DIMENSIONS,
      DEFAULT_LOCKS,
      referenceNote,
    ),
    [options, selectedLocks, selectedCards, referenceNote],
  )
  /**
   * 排序：最近改动那组排最前（选哪个就先看到哪个的解释），其余保持固定顺序。
   * 只影响展示，不改 `activeNotes` 的推导本身。
   */
  const orderedNotes = useMemo(() => {
    if (lastTouched === undefined) return notes
    const prefix = `${lastTouched}:`
    return [...notes.filter((note) => note.key.startsWith(prefix)), ...notes.filter((note) => !note.key.startsWith(prefix))]
  }, [notes, lastTouched])
  /** 常驻条最多 3 行，多出来的项数在标题行右侧显示「共 N 项」。 */
  const shownNotes = orderedNotes.slice(0, 3)

  /** 弹层里某个档位是不是当前选中的（高亮用）。 */
  const noteActive = (group: ParamNoteGroupId, id: string): boolean => {
    switch (group) {
      case 'person': return personOf(options) === id
      case 'lock': return lockStrengthOf(options) === id
      case 'clothing': return clothingOf(options) === id
      case 'pose': return poseOf(options) === id
      case 'redraw': return redrawOf(options) === id
      case 'locks': return selectedLocks.includes(id)
      case 'nsfw': return nsfwOf(options) === id
      case 'dialect': return dialectOf(options) === id
      case 'cards': return selectedCards.length > 0
      case 'extra': return (options.extra ?? '').trim() !== ''
      default: return false
    }
  }

  /** 是否在做身份替换（决定锁脸强度与姿态档是否可用）。 */
  const personActive = personOf(options) !== 'none'
  /**
   * 姿态档只在 A2 可选。
   *
   * A3 的名字就是「全身含姿态」——姿态取自参考图是档位自带的，再给一个「保持原图」
   * 的 C1 会让同一份提示词里同时出现「姿态取自参考图」和「姿态完全按原图」，
   * 模型只能随机听一句（2026-11-16 顺带修掉的既有矛盾）。
   */
  /** 姿态档只在 A2 可选（判断在 `spec.ts`，界面不手写依赖）。 */
  const poseAvailable = poseSelectable(options)
  /**
   * 「已选 N」= 勾了几项，不是「偏离默认几项」。
   *
   * 2026-11-18 默认改成只换脸 + 全锁之后，这里的判据必须和 `defaultOf()` 比：
   * 以前写死 `=== 'B1'` / `=== 'D2'`，默认一换就会把默认档也算成「已改」，计数虚高。
   */
  const selectedCount =
    selectedLocks.length
    + selectedCards.length
    + (personActive ? 1 : 0)
    + (poseAvailable && poseOf(options) !== defaultOf('pose') ? 1 : 0)
    + (clothingOf(options) !== defaultOf('clothing') ? 1 : 0)
    + (redrawOf(options) !== defaultOf('redraw') ? 1 : 0)
    + (nsfwOf(options) !== defaultOf('nsfw') ? 1 : 0)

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
          className={styles.imgZone}
          onDragOver={(event) => { event.preventDefault() }}
          onDrop={onDrop}
        >
          {image === '' ? (
            <button
              type="button"
              className={styles.imgDrop}
              onClick={() => document.getElementById('studio-reverse-file')?.click()}
              onDragOver={(event) => event.preventDefault()}
              onDrop={onDrop}
            >
              <b>把图片拖到这里</b>
              <span>或按 Ctrl+V 粘贴 · 或点击选择文件</span>
            </button>
          ) : (
            <>
              <img className={styles.imgPreview} src={image} alt="反推源图" />
              <button
                type="button"
                className={styles.imgClear}
                title="移除这张图"
                onClick={() => { setImage(''); setMeta({ width: 0, height: 0, aspect: '—' }); clearRun() }}
              >
                ✕
              </button>
            </>
          )}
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
                : DIALECTS.find((item) => item.id === dialectOf(options))?.label}
            </span>
            <span style={{ marginLeft: 'auto' }}>{image === '' ? '等待图片' : '就绪'}</span>
          </div>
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

        <div className={styles.leftFoot}>
          {/*
            「反推 + 用这段去生图」并排（老板 2026-11-16 截图 ①）。
            原来「用这段去生图」钉在右栏最底部的动作条上，提示词一长就得滚到底才点得到；
            现在紧跟反推按钮 —— 与生图面板「生成 + 清空」同一套排法：主按钮 flex:1 占剩余，
            次级按钮自动宽、两者等高 38px。
          */}
          <div className={styles.actRow} data-act="reverse-row">
            {run.kind === 'running' ? (
              <button type="button" className={styles.reverseBtn} onClick={cancel}>
                ◐ 反推中 {elapsed}s · 点此取消
              </button>
            ) : (
              <button type="button" className={styles.reverseBtn} disabled={!canReverse} onClick={() => void reverse()}>
                ✦ {run.kind === 'done' ? '重新反推' : '反推'}
              </button>
            )}
            <button
              type="button"
              className={styles.goBtn}
              disabled={currentText === ''}
              title={currentText === '' ? '先反推出一段提示词，再送去生图' : '把这段提示词带进「词 → 图」'}
              onClick={() => { if (currentText !== '') onUsePrompt(currentText, run.kind === 'done' ? run.referenceSlots : []) }}
            >
              用这段去生图 →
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
      <div className={styles.right} ref={rightRef} {...atlasOpen ? { 'data-atlas-open': '' } : {}}>
        {/* 参数带：4 行横排 */}
        <div className={styles.band}>
          <div className={styles.bandTop}>
            反推参数
            <span className={styles.cnt}>已选 {selectedCount}</span>
            {/* 当前聊天模型：反推前就显示，让老板确认「现在用哪个模型反推」 */}
            <span
              className={styles.modelChip}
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
            </span>
            <span className={styles.right1}>{groupsNote ?? '悬停卡片看推荐理由'}</span>
          </div>
          {activeModel !== undefined && !activeModel.ok && (
            <div className={styles.modelError} title={activeModel.message ?? ''}>
              拿不到 DSH 当前配置的聊天模型，反推已禁用（不会偷偷换用其它模型）。{activeModel.message ?? ''}
            </div>
          )}
          {/*
            反推技能角标（老板 2026-11-16：技能可配置、且要看得见）。
            技能升级 / 换目录后，这里能确认「这次反推到底读了几份文件、什么时候的」。
          */}
          <div className={styles.skillRow}>
            <span
              className={`${styles.skillChip} ${skill !== undefined && skill.ok && skill.ready === true ? '' : styles.skillWarn}`}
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
            </span>
          </div>
          {skill !== undefined && skill.ok === true && skill.ready !== true && (
            <div className={styles.modelError}>
              没读到反推技能（{skill.dir ?? '默认目录'}）。反推仍能跑，但少了技能里的分类学/模板，质量会明显下降：
              在「连接配置 → 反推技能目录」里填技能路径，或把技能装到默认目录。
            </div>
          )}

          {/* 换人四档（互斥；规范里不存在「只换身材不换脸」） */}
          <div className={styles.optRow}>
            <span className={styles.cl}>换人</span>
            {PERSON_MODES.map((mode) => (
              <button
                key={mode.id}
                type="button"
                title={mode.hint}
                className={`${styles.ck} ${personOf(options) === mode.id ? styles.ckOn : ''}`}
                onClick={() => setOpt('person', mode.id)}
              >
                <i />{mode.label}
              </button>
            ))}
          </div>

          {/* 服装三档（B1 保留原图 / B2 跟参考图 / B3 自填，单态：跟参考图时生图阶段贴） */}
          <div className={styles.optRow}>
            <span className={styles.cl}>服装</span>
            {CLOTHING_MODES.map((mode) => (
              <button
                key={mode.id}
                type="button"
                title={mode.hint}
                className={`${styles.ck} ${clothingOf(options) === mode.id ? styles.ckOn : ''}`}
                onClick={() => setOpt('clothing', mode.id)}
              >
                <i />{mode.label}
              </button>
            ))}
            {options.clothing === 'B3' && clothingProblem !== undefined && (
              <span className={styles.warnText}>{clothingProblem}</span>
            )}
          </div>

          {/* B2 单态：没有附加图槽，服装图在生图阶段贴（2026-11-16 重构，需求 FR-1.2） */}

          {options.clothing === 'B3' && (
            <div className={styles.optRow}>
              <span className={styles.cl}>自填</span>
              <input
                className={styles.textInput}
                placeholder="款式 / 颜色 / 面料 / 领型 / 下摆，例如：米白细针织长袖圆领，下摆及髋"
                value={options.clothingText ?? ''}
                onChange={(event) => setOpt('clothingText', event.target.value)}
              />
            </div>
          )}

          {/* 姿态三档（仅 A2 可选；A3 的姿态由档位自带）+ 重绘强度 */}
          <div className={styles.optRow}>
            <span className={styles.cl} style={{ opacity: poseAvailable ? 1 : 0.4 }}>姿态</span>
            {POSE_MODES.map((mode) => (
              <button
                key={mode.id}
                type="button"
                disabled={!poseAvailable}
                title={poseAvailable ? mode.hint : '姿态档只在 A2 换脸+身材 时可选；A3 的姿态已固定为「取自参考图」'}
                className={`${styles.ck} ${poseAvailable && poseOf(options) === mode.id ? styles.ckOn : ''}`}
                onClick={() => setOpt('pose', mode.id)}
              >
                <i />{mode.label}
              </button>
            ))}
            <span className={styles.cl} style={{ marginLeft: 8 }}>重绘</span>
            {REDRAW_MODES.map((mode) => (
              <button
                key={mode.id}
                type="button"
                title={mode.hint}
                className={`${styles.ck} ${redrawOf(options) === mode.id ? styles.ckOn : ''}`}
                onClick={() => setOpt('redraw', mode.id)}
              >
                {mode.label}
              </button>
            ))}
          </div>

          {poseAvailable && options.pose === 'C3' && (
            <div className={styles.optRow}>
              <span className={styles.cl}>姿态描述</span>
              <input
                className={styles.textInput}
                placeholder="重心 / 躯干朝向 / 双臂动作 / 视线，例如：重心落左脚，躯干侧 45°，双臂自然垂落，看向镜头"
                value={options.poseText ?? ''}
                onChange={(event) => setOpt('poseText', event.target.value)}
              />
              {/* 2026-12-01 P2-R1：空着/太短时给红字并禁用反推，不再静默回落「按原图姿态」。 */}
              {poseProblem !== undefined && <span className={styles.warnText}>{poseProblem}</span>}
            </div>
          )}

          {/*
            姿态图槽已于 2026-11-16 删除：姿态跟参考图时，那张图在**生图阶段**贴，
            反推只写归属句（需求 FR-1.2 / FR-7）。
          */}

          {/*
            高级（老板 2026-11-16 拍板：锁脸强度 + 锁定维度收进来，默认收起）。
            收起时右侧常驻一句现状（`锁脸 强 · 锁 6 项`），所以不展开也知道有没有动过。
          */}
          <div className={styles.advRow} data-act="advanced">
            <button
              type="button"
              className={`${styles.advHead} ${advancedOpen ? styles.advHeadOn : ''}`}
              title="锁脸强度与锁定维度：不换人时用不到，默认收起"
              onClick={() => setAdvancedOpen((open) => !open)}
            >
              <span className={styles.advCaret}>{advancedOpen ? '▾' : '▸'}</span>
              高级
            </button>
            <span className={styles.advSummary}>{advancedSummary(options)}</span>
            {!advancedOpen && droppedLocks.length > 0 && (
              <span className={styles.advNote}>已自动撤下 {droppedLocks.join('/')}</span>
            )}
          </div>

          {advancedOpen && (
            <div className={styles.advBody} data-act="advanced-body">
              {/*
                锁脸强度：只在换人时可用（不换人时没有「脸」可锁）。
                以前它跟在「换人」那一行尾巴上，换人一多按钮就把整行撑满 —— 收进高级更清爽。
              */}
              <div className={styles.optRow} style={{ opacity: personActive ? 1 : 0.45 }}>
                <span className={styles.cl}>锁脸</span>
                {LOCK_STRENGTHS.map((strength) => (
                  <button
                    key={strength.id}
                    type="button"
                    disabled={!personActive}
                    title={personActive ? strength.hint : '锁脸强度只在「换人」时生效：先选 A1/A2/A3'}
                    className={`${styles.ck} ${personActive && lockStrengthOf(options) === strength.id ? styles.ckOn : ''}`}
                    onClick={() => setOpt('lockStrength', strength.id)}
                  >
                    {strength.label}
                  </button>
                ))}
              </div>

              <div className={styles.optRow}>
                <span className={styles.cl}>锁定</span>
                {LOCK_DIMENSIONS.map((dimension) => (
                  <button
                    key={dimension}
                    type="button"
                    className={`${styles.ck} ${selectedLocks.includes(dimension) ? styles.ckOn : ''}`}
                    onClick={() => toggleLock(dimension)}
                  >
                    <i />{dimension}
                  </button>
                ))}
                {droppedLocks.length > 0 && (
                  <span className={styles.warnText}>
                    与档位冲突，已自动撤下：{droppedLocks.join('、')}
                  </span>
                )}
              </div>
            </div>
          )}

          <div className={styles.optRow}>
            <span className={styles.cl}>建议</span>
            {groups.length > 1 && (
              <span className={styles.sel}>
                <select
                  value={groupIndex}
                  onChange={(event) => {
                    setGroupIndex(Number(event.target.value))
                    // 换套组就收起：新一套的「＋N」是另一个数字，留着展开状态反而更乱。
                    setCardsExpanded(false)
                  }}
                >
                  {groups.map((group, index) => (
                    <option key={group.type} value={index}>{group.label}</option>
                  ))}
                </select>
              </span>
            )}
            {shownCards.map((card) => (
              <button
                key={card.id}
                type="button"
                title={card.why}
                className={`${styles.cc} ${selectedCards.some((item) => item.name === card.name) ? styles.ccOn : ''}`}
                onClick={() => toggleCard(card)}
              >
                {card.name}
              </button>
            ))}
            {(moreCount > 0 || cardsExpanded) && (
              <button
                type="button"
                className={`${styles.cc} ${styles.ccMore}`}
                title={cardsExpanded ? '只留前 5 张' : `展开这一套全部 ${groupCards.length} 张`}
                onClick={() => setCardsExpanded((open) => !open)}
              >
                {cardsExpanded ? '收起' : `＋${moreCount}`}
              </button>
            )}
            {groups.length === 0 && (
              <span className={styles.hintText}>
                {groupsNote ?? '卡片库加载中…'}
              </span>
            )}
          </div>

          <div className={styles.optRow}>
            <span className={styles.cl}>NSFW</span>
            {NSFW_TIERS.map((tier) => (
              <button
                key={tier.id === '' ? 'none' : tier.id}
                type="button"
                className={`${styles.ck} ${nsfwOf(options) === tier.id ? styles.ckOn : ''}`}
                onClick={() => setOpt('nsfw', tier.id)}
              >
                {tier.label}
              </button>
            ))}
            <span className={styles.cl} style={{ marginLeft: 8 }}>方言</span>
            <span className={styles.sel}>
              <select
                value={dialectOf(options)}
                onChange={(event) => setOpt('dialect', event.target.value as ReverseOptions['dialect'])}
              >
                {DIALECTS.map((dialect) => (
                  <option key={dialect.id} value={dialect.id}>{dialect.label}</option>
                ))}
              </select>
            </span>
            <button
              type="button"
              className={styles.ck}
              onClick={() => setExtraOpen((open) => !open)}
              title="追加一句临时要求"
            >
              {extraOpen ? '收起追加' : '＋追加要求'}
            </button>
          </div>

          {extraOpen && (
            <div className={styles.optRow}>
              <textarea
                className={styles.textArea}
                placeholder="例如：换成夜景 / 保持五官不变 / 衣服改成米色针织"
                value={options.extra ?? ''}
                onChange={(event) => setOpt('extra', event.target.value)}
              />
            </div>
          )}

          {/*
            替换模式下必须提前说清「生图要贴几张、各是什么角色」（需求 FR-6.1 / FR-12.2）。
            这行字由 Δ 的 referencePlan 生成，与提示词开头的分工表、生图面板的槽位标签同源。
          */}
          {referenceHint !== '' && (
            <div className={styles.refHint} data-act="reference-hint">{referenceHint}</div>
          )}
        </div>

        {/* 提示词标题行（单版：老板 2026-11-07 决定不再出三版） */}
        <div className={styles.promptHead}>
          <span className={styles.label}>提示词</span>
          {run.kind === 'done' && (
            <span className={styles.hintText}>
              {/* 2026-12-01 P2-R4：标签按**结果用的方言**，不是当前参数带。 */}
              {DIALECTS.find((item) => item.id === dialectOf(run.options ?? options))?.label} 写法
            </span>
          )}
          {run.kind === 'done' && !optionsEquivalent(run.options, options) && (
            <span className={styles.staleTag} title="改完参数要点「重反推」，正文才会按新参数重写">
              参数已改，正文是上一次的
            </span>
          )}
          <span style={{ marginLeft: 'auto' }} />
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
              ⟳ 重反推
            </button>
          )}
        </div>

        {/*
          参数影响常驻说明条（老板 2026-11-16 截图 ②）。
          选参数时最容易发懵的是「这一档到底改了提示词的什么」——这里常驻 1–3 行讲清楚：
          「改哪段 → 提示词怎么变 → 看到什么效果」。只讲偏离默认的项，所以不占太多高度；
          「全部档位说明」打开全表弹层（含默认档），点「收起」可让位给提示词正文。
        */}
        <div className={styles.noteBar} data-act="param-notes">
          <div className={styles.noteHead}>
            <span className={styles.noteTitle}>参数影响</span>
            {notes.length > shownNotes.length && (
              <span className={styles.noteCount}>共 {notes.length} 项</span>
            )}
            <span style={{ marginLeft: 'auto' }} />
            <button
                type="button"
                className={styles.mini}
                onClick={() => {
                  // 开弹层前把右栏滚回顶部，否则绝对定位的弹层会对不齐（见 rightRef 注释）。
                  if (rightRef.current !== null) rightRef.current.scrollTop = 0
                  setAtlasOpen(true)
                }}
              >
                全部档位说明
              </button>
            <button
              type="button"
              className={styles.mini}
              onClick={() => setNotesOpen((open) => !open)}
              title={notesOpen ? '收起说明，把高度让给提示词' : '展开说明'}
            >
              {notesOpen ? '收起' : '展开'}
            </button>
          </div>
          {notesOpen && shownNotes.length > 0 && (
            <div className={styles.noteLines}>
              {shownNotes.map((note) => (
                <div key={note.key} className={styles.noteLine} title={`${note.where}：${note.change} → ${note.effect}`}>
                  <b className={styles.noteLabel}>{note.label}</b>
                  <span className={styles.noteWhere}>{note.where}</span>
                  <span className={styles.noteChange}>{note.change}</span>
                  <span className={styles.noteArrow}>→</span>
                  <span className={styles.noteEffect}>{note.effect}</span>
                </div>
              ))}
            </div>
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

        {/* 提示词正文：四种态 */}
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
            <div style={{ marginTop: 10 }}>◐ 正在读图并生成提示词… {elapsed}s</div>
          </div>
        ) : run.kind === 'error' ? (
          <div className={`${styles.stateBox} ${styles.stateBoxErr}`}>
            <div className={styles.errTitle}>✕ {run.title}</div>
            {run.detail !== undefined && <div className={styles.errRaw}>{run.detail}</div>}
            {run.hint !== undefined && <div className={styles.errHint}>{run.hint}</div>}
          </div>
        ) : run.kind === 'interrupted' ? (
          // 刷新 / 关窗会把浏览器那边一起打死（改不了），但必须如实说，不装成没跑过。
          <div className={styles.stateBox}>
            <div style={{ fontSize: 20, opacity: 0.6 }}>◷</div>
            <div>上次反推被中断（刷新或关窗时打断）</div>
            <div className={styles.errHint}>
              已跑 {elapsed} 秒，结果没拿到；图和参数都还在，点「反推」重跑一次即可。
            </div>
          </div>
        ) : run.kind === 'done' ? (
          <div className={styles.promptCard} ref={cardRef} onScroll={syncActiveSection}>
            {sections.length === 0 ? (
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
            ))}
          </div>
        ) : (
          <div className={styles.stateBox}>
            <div style={{ fontSize: 22, opacity: 0.5 }}>✦</div>
            <div>还没有提示词</div>
            <div style={{ fontSize: 11.5 }}>左边放一张图，点「反推」；参数在右上方，改完直接生效</div>
          </div>
        )}

        {/* 动作条：只剩复制 / 另存 / 统计。「用这段去生图」已挪到左栏反推按钮旁，
            这里不再放第二个入口（同一动作两个按钮只会让人犹豫点哪个）。 */}
        <div className={styles.actBar} data-act="prompt-actions">
          <button type="button" className={styles.mini} disabled={run.kind !== 'done'} onClick={() => void copyPrompt()}>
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

        {/* 全部档位说明弹层：盖住右栏而不是挤占布局，关掉就回到提示词。
            点遮罩也能关 —— 这是只读说明，不该逼人找关闭按钮。 */}
        {atlasOpen && (
          <div className={styles.atlasMask} role="presentation" onClick={() => setAtlasOpen(false)}>
            <div
              className={styles.atlas}
              role="dialog"
              aria-label="全部档位说明"
              onClick={(event) => event.stopPropagation()}
            >
              <div className={styles.atlasHead}>
                <b>全部档位说明</b>
                <span className={styles.atlasHint}>每条：改哪段 → 提示词怎么变 → 看到什么效果</span>
                <span style={{ marginLeft: 'auto' }} />
                <button type="button" className={styles.mini} onClick={() => setAtlasOpen(false)}>关闭</button>
              </div>
              <div className={styles.atlasBody}>
                {PARAM_NOTE_GROUPS.map((group) => (
                  <section key={group.group} className={styles.atlasGroup}>
                    <h5>{group.title}</h5>
                    <p className={styles.atlasSummary}>{group.summary}</p>
                    {group.entries.map((entry) => {
                      const on = noteActive(group.group, entry.id)
                      return (
                        <div key={`${group.group}:${entry.id}`} className={`${styles.atlasRow} ${on ? styles.atlasRowOn : ''}`}>
                          <span className={styles.atlasLabel}>{entry.label}</span>
                          <span className={styles.atlasWhere}>{entry.where}</span>
                          <span className={styles.atlasChange}>{entry.change}</span>
                          <span className={styles.atlasArrow}>→</span>
                          <span className={styles.atlasEffect}>{entry.effect}</span>
                          {on && <span className={styles.atlasOnTag}>当前</span>}
                        </div>
                      )
                    })}
                  </section>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </>
  )
}

/** 供自检脚本使用：六段解析与画幅推断是纯函数，可以离线断言。 */
export { parseSections, aspectOf, shrink, LOCK_DIMENSIONS, DEFAULT_LOCKS }
