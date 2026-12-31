/**
 * 右栏结果区：舞台（空 / 生成中 / 已出图 / 出错）+ 三行操作条 + 历史条。
 *
 * 三个刻意的决定：
 *  1. 舞台占满剩余高度，操作条与历史条 `flex: none` 钉在下面 —— 所以出图不会把
 *     下面的东西挤走，长宽比变化也不会让版面跳。
 *  2. 出图后**自动选中它**，同时它也会进历史；用户在历史里点别的图只换预览，
 *     不改变「刚生成的是哪张」这个语义（后者用于「重新生成」）。
 *     2026-10-11 起点历史图还会把该图的提示词与参数搬回工作区（上层负责），
 *     并在这里的**信息行**如实显示「这张当时用的是哪个模型、哪些参数」——
 *     因为设置区的模型不会被改（老板拍板），不写出来就没人知道。
 *  3. 出错时保留提示词与参数（上层负责），错误原文原样展示不做美化 ——
 *     提供商的话比我们的转述更有用。
 */
import { memo, useCallback, useEffect, useRef, useState } from 'react'
import { Art } from './art.tsx'
import { CheckIcon, ClockIcon, CoinIcon, CopyIcon, EmptyGlyphIcon, ErrorGlyphIcon, OpenIcon, RetryIcon, SaveIcon, WarnIcon } from './icons.tsx'
import { factListOf, factTextOf, type FieldFact } from './labels.ts'
import { generateNoticeOf, type GenerateNotice } from './api.ts'
import type { GeneratedImage, RunState } from './types.ts'
import css from './panel.module.css'

/**
 * 花费格式化：OpenRouter 的 usage.cost 是美元，位数不固定。
 *
 * 只在 `cost !== undefined` 时被调用：宿主 2026-11-29 起**批量只在首张带 cost**，
 * 拿 undefined 去推算整批总价是编数据，所以界面上干脆不显示（而不是显示 `—`）。
 */
function formatCost(cost: number): string {
  return `$${cost.toFixed(4)}`
}

/** 时间戳格式化为 `2026-10-09 21:14`。 */
function formatTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/**
 * 缩略图边长（px）：与 `.historyStrip` 的 `grid-auto-columns: 76px`、`.histItem` 的
 * 76×76 逐字对齐。写进 `<img width/height>` 是为了让浏览器在图片解码前就占好位置，
 * 避免加载时格子跳动（布局位移），而不是用它决定显示尺寸（显示尺寸仍由 CSS 定）。
 */
const THUMB_SIZE = 76

/**
 * 缩略图的加载提示（原生属性，用展开写）。
 *
 * `fetchpriority` 还没进 `@types/react@18` 的 `ImgHTMLAttributes`，直接写成 JSX 属性
 * 会是一个「类型上没有的属性」；用展开对象表达既能拿到原生的 `fetchpriority="low"`
 * （历史条不是首屏关键内容，别和舞台那张大图抢带宽），又不必为了一个属性去改依赖。
 */
const THUMB_HINTS: Record<string, string> = { fetchpriority: 'low' }

/**
 * 有真图就渲染真图，否则退回占位插画。
 *
 * `onError` 那条路是必要的：图挂在宿主路由上（`/dsh-creative/image/<id>`），
 * 那条路由要是没挂上（宿主半边没重启、文件被删），`<img>` 会显示成裂图 ——
 * 一个碎图标比一张占位插画糟糕得多。取不到就退回占位，并保留提示词等信息。
 */
function ImageOrArt(props: { image: GeneratedImage; variant: 'stage' | 'thumb'; alt?: string }): React.JSX.Element {
  const { image, variant, alt } = props
  const [failed, setFailed] = useState(false)
  if (image.imageUrl === undefined || failed) return <Art artKey={image.art} />
  /*
   * 缩略图走 `?thumb=1`：宿主回 160px 小图（约 8 KB），原图平均 1.9 MB（2026-11-17 实测
   * 146 张共 283 MB）——这是「生图页图片加载慢」的根因。宿主没生成好缩略图时会**回原图**，
   * 所以这里不会因为 `?thumb=1` 而看不到图。
   *
   * `alt` 只放短描述：原来塞的是整段提示词（最长 4000 字），146 张图的 DOM 文本白胖一圈。
   * 历史条现在传「序号 · 模型 · 日期」（见 `thumbnailAltOf`），读屏与排障都用得上。
   */
  const isThumb = variant === 'thumb'
  const src = isThumb ? `${image.imageUrl}?thumb=1` : image.imageUrl
  return (
    <img
      className={variant === 'stage' ? css.realImage : css.realThumb}
      src={src}
      alt={alt ?? (isThumb ? `历史图 ${image.id}` : image.prompt.slice(0, 120))}
      {...isThumb ? { width: THUMB_SIZE, height: THUMB_SIZE } : {}}
      loading={isThumb ? 'lazy' : 'eager'}
      decoding="async"
      {...isThumb ? THUMB_HINTS : {}}
      draggable={false}
      onError={() => { setFailed(true) }}
    />
  )
}

/**
 * 缩略图的 `alt`：序号 + 模型 + 日期。
 *
 * 为什么不是提示词：历史条有 80+ 张，每张塞一段几百字的提示词会让 DOM 文本量翻几倍，
 * 而且读屏软件会把整页念成一长串描述。序号/模型/日期是排障时真正要的三样东西。
 * @param index - 列表里的序号（1 起）。
 * @param image - 那张图。
 * @returns `第 3 张 · google/gemini-3-pro-image · 2026-11-29 15:20`。
 */
function thumbnailAltOf(index: number, image: GeneratedImage): string {
  const model = image.model === undefined || image.model === '' ? '模型未记录' : image.model
  return `第 ${index} 张 · ${model} · ${formatTime(image.createdAt)}`
}

/** 缩略图的 `title`（悬停看完整信息 + 提示右键菜单）。 */
function historyTitleOf(image: GeneratedImage): string {
  const cost = image.cost === undefined ? '' : ` · ${formatCost(image.cost)}`
  return `${formatTime(image.createdAt)}${cost}（右键更多操作）`
}

/**
 * 预览图宽度 = min(舞台宽, 720px, 预览高度上限 × 宽高比)。
 *
 * 老板 2026-11-16 Q1-B：「预览按图片比例自适应，但最大 420px 高」——所以**先定高再算宽**：
 * 竖图（9:16）压成约 236×420，横图（16:9）由 720px 宽度上限管住、高约 405px。
 *
 * 高度上限本身放在 CSS 变量 `--stage-max-h`（`.result` 上定义 + 窗口变矮时用媒体查询下调，
 * 见 `panel.module.css`）—— 这里只负责把它换算成宽度上限，保证「宽度×比例 = 高度上限」，
 * 窗口矮的时候图会跟着缩，而不是被 `.stage` 裁掉或和历史条打架。
 */
const PREVIEW_RATIO_PROP = '--art-ratio'

/** 已出图的舞台内容。 */
function ArtStage(props: { image: GeneratedImage; onOpen: () => void }): React.JSX.Element {
  const { image } = props
  // 保持图片原始宽高比，并限制在舞台内 —— 用 aspect-ratio 而不是写死高度。
  const ratio = image.aspectRatio === 'auto' ? '1 / 1' : image.aspectRatio.replace(':', ' / ')
  const [wRatio, hRatio] = ratio.split(' / ').map((part) => Number(part.trim()))
  const numericRatio = Number.isFinite(wRatio) && Number.isFinite(hRatio) && hRatio > 0 ? wRatio / hRatio : 1
  const style = {
    aspectRatio: ratio,
    /*
     * 2026-11-21 批三 §3.1：**删掉**这里的内联宽度。
     *
     * 原来宽度由 JS 写死 `min(100%, 720px, 高 × 比例)`，于是 1440 与 1920 下图片尺寸完全
     * 相同（宽出来的部分白留着）。现在交给 CSS 的 `min(100cqw, 100cqh × --art-ratio)`：
     * 舞台内层是尺寸容器，按「这块画布实际多大」算，横图才跟着面板变宽。
     * `--art-ratio` 仍然下发，CSS 读它。
     */
    [PREVIEW_RATIO_PROP]: String(numericRatio),
  } as React.CSSProperties
  return (
    <div
      className={css.artFrame}
      style={style}
      /*
       * 双击大图 = 用系统默认程序打开这张图的**本地原图**（老板 2026-10-18 需求）。
       *
       * 走的是结果条那颗「打开」按钮**同一个** `onOpen` —— 不另开一条路，
       * 免得两处行为分叉（比如哪天加了「只能打开已保存的图」的判定）。
       * `title` 必须写：双击是个隐藏手势，不说没人会去试。
       */
      onDoubleClick={props.onOpen}
      title="双击用系统默认程序打开原图"
    >
      {/*
        舞台侧必须给 `ImageOrArt` 一个随图片变化的 `key`。
        `ImageOrArt` 的 `failed` 是组件内部 state，只在**挂载**时初始化为 false，
        从来不跟 `image.imageUrl` 走 —— 于是只要有一张图的 `<img>` 报过 error
        （宿主路由没挂上 / 文件被删，见下面 `ImageOrArt` 的注释），这颗 state 就
        一直是 true，而舞台这个位置**始终是同一个组件实例**：之后点任何历史图、
        生成出任何新图，都会一直显示占位插画，只有重挂载面板才恢复。用户看到的是
        「生成了但不显示图」，比裂图更能骗人。
        用 key 换实例而不是 `useEffect(() => setFailed(false), [imageUrl])`：
        1) 直接让 state 跟着图片一起重建，不会出现「新图先闪一帧占位插画」；
        2) 少一条 effect 与一次多余的重渲染，也不会漏掉「换图且新图仍失败」的时序；
        3) 键取 `id` 就够 —— 图址是由 id 拼出来的（`/dsh-creative/image/<id>`），
           同一个 id 的 `imageUrl` 不会变；换了图就是换了 id。
        历史条那边不受影响：它的外层按钮本来就按 `item.id` 做 key。
      */}
      <ImageOrArt key={image.id} image={image} variant="stage" />
      {/*
        花费角标**只在真的拿到 cost 时**出现（2026-11-29）。
        宿主改成「批量只有首张带 cost」之后，其余张上那个 `$—` 会让人以为「这张没计费」；
        而按首张推算整批总价是编数据（上游按张计费但价格可能不同档）。没有就不说。
      */}
      {image.cost !== undefined && (
        <span className={css.costBadge}>
          <CoinIcon />
          {formatCost(image.cost)} <span className={css.ok}>· 已计费</span>
        </span>
      )}
      <span className={css.sizeBadge}>
        {image.size === '' ? image.resolution : `${image.size} · ${image.resolution}`}
        {image.count !== undefined && image.count > 1 ? ` · ${image.count} 张` : ''}
      </span>
    </div>
  )
}

/** {@link ResultStage} 的 props。 */
export interface ResultStageProps {
  run: RunState
  /**
   * 舞台上正在展示的图。
   *
   * 它同时是结果条（保存 / 另存为 / 复制 / 重新生成）的操作对象 ——
   * 从历史里点出来的图也应该能保存与重新生成，所以这里不区分
   * 「刚生成的」与「翻出来的」，只认「当前看的是哪张」。
   */
  preview: GeneratedImage | undefined
  elapsedSec: number
  onCancel: () => void
  onRetry: () => void
  onViewLog: () => void
  onSave: () => void
  onSaveAs: () => void
  onCopy: () => void
  /** 用系统默认程序打开舞台上这张图的**本地原图**（由宿主交给桌面 shell）。 */
  onOpen: () => void
  onRegenerate: () => void
  history: GeneratedImage[]
  onSelectHistory: (image: GeneratedImage) => void
  onClearHistory: () => void
  /** 设置区当前选中的模型 —— 结果行用它标出「这张不是它生成的」。 */
  currentModel?: string
  /**
   * 一句行内提示（成功 / 警告 / 失败）。
   *
   * 它以前是浮在面板底部的一块 `.toast`：盖在大图上。2026-10-18 老板要求搬到
   * 「历史记录 · 最近 N 张」右边，做成一行小字。
   *
   * 说清楚**没变**的那部分：消息仍然会自己消失（成功 1.8s、失败 6s，见
   * `ImageGenPanel.tsx` 里那个定时器）—— 这次改的是**位置**（固定、不遮图、
   * 失败是红色），不是停留时间。
   */
  notice?: { text: string; kind?: 'ok' | 'err' }
  /** 右键历史图（菜单由上层渲染）。 */
  onHistoryContextMenu?: (image: GeneratedImage, position: { x: number; y: number }) => void
}

/**
 * 「本次已忽略 / 已覆盖 / 未发出」摘要（P2-3）。
 *
 * 数据来自宿主 `/generate` 响应里的三份清单（`dropped` / `overridden` / `ignored`），
 * 由 `api.ts` 挂在生成结果那张图上。三条刻意的边界：
 *  1. **三份都空就不渲染**：面板值全部原样发出去了，多说一句都是噪音；
 *  2. **可折叠**：默认只有一行计数，展开才列明细 —— 明细是宿主给的原文
 *     （「output_format（该模型只支持 png/webp）」这种），长，但不该藏起来；
 *  3. **只在成功态出现**：失败路径保持原样（错误卡片里已经有诊断行）。
 * @param props - 三份清单。
 */
function PlanNoticeLine(props: { notice: GenerateNotice }): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const groups = [
    { key: 'ignored', label: '面板优先，配置里这些被忽略', items: props.notice.ignored },
    { key: 'overridden', label: '被配置覆盖', items: props.notice.overridden },
    { key: 'dropped', label: '模型不支持，没有发出', items: props.notice.dropped },
  ].filter((group) => group.items.length > 0)
  if (groups.length === 0) return null
  const total = groups.reduce((sum, group) => sum + group.items.length, 0)
  return (
    <>
      <div className={css.resultLine}>
        <span className={css.resultMeta} style={{ marginLeft: 0 }}>
          本次 {total} 项参数与面板上的设置不一致
        </span>
        <button className={css.factMore} type="button" onClick={() => { setOpen(!open) }}>
          {open ? '收起明细' : '展开明细'}
        </button>
      </div>
      {open && (
        <div className={css.resultLine} style={{ alignItems: 'flex-start' }}>
          <span
            style={{
              fontSize: '11.5px',
              lineHeight: '17px',
              color: 'var(--dsw-alias-label-secondary)',
              whiteSpace: 'normal',
              wordBreak: 'break-word',
            }}
          >
            {groups.map((group) => (
              <span key={group.key} style={{ display: 'block' }}>
                {group.label}：{group.items.join('、')}
              </span>
            ))}
          </span>
        </div>
      )}
    </>
  )
}

/**
 * 右栏结果区。
 *
 * `.result` 是三行网格（舞台 · 操作条 · 历史条）；历史条必须作为它的第三行渲染，
 * 否则 grid 的 `minmax(0,1fr)` 那一行就没有兄弟节点可以压缩，舞台高度会算错。
 */
export function ResultStage(props: ResultStageProps): React.JSX.Element {
  const { run, preview } = props
  /** 「复制报错」刚点过（给一秒反馈，省得用户怀疑没生效）。 */
  const [copied, setCopied] = useState(false)
  /**
   * 本次生成的三份清单（见 {@link PlanNoticeLine}）。
   *
   * 只看 `run.kind === 'done'`：它代表「最近一次成功的生成」，而 `run.image` 上挂着的
   * 那份清单生命周期与它同长 —— 切走再回来、点了历史图都还在，直到下一次生成 / 取消 /
   * 清空历史才会消失。刷新页面后状态来自快照，没有清单 → 不显示（那是另一次会话的事）。
   */
  const planNotice = run.kind === 'done' ? generateNoticeOf(run.image) : undefined
  /** 三份清单里有没有内容可讲（都空就整块不渲染，连包装层也不留）。 */
  const hasPlanNotice = planNotice !== undefined
    && planNotice.dropped.length + planNotice.overridden.length + planNotice.ignored.length > 0

  /**
   * 复制错误全文。
   *
   * 细节比「截图里那几行」重要得多：上游原话、code、我们实际发的参数都在里面，
   * 一键复制才能拿去搜或者贴给别人看。
   */
  const copyDetail = async (): Promise<void> => {
    if (run.kind !== 'error') return
    try {
      await navigator.clipboard.writeText(run.detail)
      setCopied(true)
      window.setTimeout(() => { setCopied(false) }, 1600)
    } catch {
      // 剪贴板被拒（某些环境需要用户手势）：文本就在屏幕上，可手动选中复制。
    }
  }

  /** 舞台是否正在展示一张图（B 方案：出图态画布透明、其余状态铺点阵底）。 */
  const hasImage = (run.kind === 'idle' || run.kind === 'done') && preview !== undefined

  return (
    <section className={css.result}>
      <div className={css.stageArea}>
      <div className={hasImage ? css.stage : `${css.stage} ${css.stageBlank}`}>
        {run.kind === 'running' && (
          <div className={css.stageInner}>
            <div className={css.spinner} />
            <div className={css.stageTitle}>正在生成…</div>
            <div className={css.stageDesc}>出图通常 30–120 秒，可以取消。</div>
            <div className={css.progressWrap}>
              <div className={css.progressTrack}><div className={css.progressBar} /></div>
            </div>
            <div className={css.elapsed}>已用时 {props.elapsedSec}s</div>
            <button className={`${css.btn} ${css.btnSm}`} type="button" onClick={props.onCancel}>取消生成</button>
          </div>
        )}

        {run.kind === 'error' && (
          /*
            错误态必须能滚。
            `.stage` 是 `overflow: hidden`（出图时靠它裁掉溢出的缩放），而错误详情
            一长就正好超出舞台高度 —— 以前的下半截直接被裁掉，且没有任何滚动条，
            用户看到的就是「报错看不全」。这里换成可滚动布局，长文本自己滚。
          */
          <div className={`${css.stageInner} ${css.stageInnerErr}`}>
            <div className={css.errGlyph}><ErrorGlyphIcon /></div>
            {/*
              标题与计费口径分两档（2026-11-15 复核指出）：
              「请求发出去了但没等到结果」不能说是「生成失败」也不能承诺未计费 ——
              上游很可能已经出图扣费，只是那张图没回到面板。
            */}
            <div className={css.stageTitle}>{run.billing === 'unknown' ? '这次没有拿到结果' : '生成失败'}</div>
            <div className={`${css.errCard} ${css.errCardWide}`}>{run.detail}</div>
            <div className={css.stageDesc}>
              {run.billing === 'unknown'
                ? '请求可能已经发出，上游可能已计费，以账单为准。提示词与参数已保留，可直接重试。'
                : '本次未计费。检查额度后可直接重试，提示词与参数已保留。'}
            </div>
            <div className={css.genRow} style={{ justifyContent: 'center' }}>
              <button className={css.btn} type="button" onClick={props.onViewLog}>查看日志</button>
              <button className={css.btn} type="button" onClick={() => { void copyDetail() }}>
                {copied ? '已复制' : '复制报错'}
              </button>
              <button className={`${css.btn} ${css.btnPrimary}`} type="button" onClick={props.onRetry}>重试</button>
            </div>
          </div>
        )}

        {(run.kind === 'idle' || run.kind === 'done') && (
          preview === undefined
            ? (
              <div className={css.stageInner}>
                <div className={css.emptyGlyph}><EmptyGlyphIcon /></div>
                <div className={css.stageTitle}>还没有图片</div>
                <div className={css.stageDesc}>
                  在左侧填写提示词，需要时加一张参考图，然后按「生成」。出图后可在面板内预览、保存，并保留在下方历史里。
                </div>
              </div>
            )
            : <div className={css.stageInner}><ArtStage image={preview} onOpen={props.onOpen} /></div>
        )}
      </div>
      </div>

      {/* 结果操作条：2026-11-16 起收成两行（老板截图 ②：节约纵向空间）。
          第一行 = 落盘状态 + 时间/尺寸/耗时；第二行 = 模型与参数 + 五个动作。
          原来三行（信息 / 参数 / 按钮）一行一件事，但每行之间还有 8px 间距，
          加起来 84px 从舞台高度里扣；并成两行后是 52px 左右，且信息一项没少。
          只要舞台上有图就出现；生成中与出错时不出现（那两种状态下没有可操作的成品）。 */}
      {preview !== undefined && (run.kind === 'idle' || run.kind === 'done') && (
        <div className={css.resultBar}>
          <div className={css.resultLine}>
            <span className={css.savedTag} title={preview.autoSavedPath ?? preview.savedPath ?? ''}>
              <CheckIcon />
              {preview.autoSavedPath !== undefined
                ? `已自动保存到 ${preview.autoSavedPath}`
                : preview.savedPath !== undefined
                  ? `已存到插件目录 ${preview.savedPath}`
                  : '未保存'}
            </span>
            <span className={css.resultMeta}>
              {formatTime(preview.createdAt)} · {preview.aspectRatio} · {preview.resolution} · {preview.seconds}s
            </span>
          </div>
          <div className={css.resultLine}>
            <HistoryFacts
              image={preview}
              {...props.currentModel === undefined ? {} : { currentModel: props.currentModel }}
            />
            <div className={css.resultActions}>
              <button className={`${css.btn} ${css.btnSm}`} type="button" onClick={props.onSave}><SaveIcon />保存</button>
              <button className={`${css.btn} ${css.btnSm}`} type="button" onClick={props.onSaveAs}>另存为…</button>
              <button className={`${css.btn} ${css.btnSm}`} type="button" onClick={props.onCopy}><CopyIcon />复制</button>
              <button className={`${css.btn} ${css.btnSm}`} type="button" onClick={props.onOpen}><OpenIcon />打开</button>
              <button className={`${css.btn} ${css.btnSm}`} type="button" onClick={props.onRegenerate}><RetryIcon />重新生成</button>
            </div>
          </div>
          {/*
            P2-3：摘要作为结果条自己的第三行（`.resultBar` 是 flex 纵向栈，行距 4px）。
            **不能**放在 `.resultBar` 外面当 `.result` 的第四个格子：`.result` 是
            `grid-template-rows: minmax(0,1fr) auto auto` 的三行网格，多出来的子节点会
            落到历史条**下面**的隐式行里，位置正好错。
            失败路径不进这里 —— 错误卡片自己带宿主的诊断行。
          */}
          {hasPlanNotice && planNotice !== undefined && <PlanNoticeLine notice={planNotice} />}
        </div>
      )}

      <HistoryStrip
        items={props.history}
        selectedId={preview?.id}
        onSelect={props.onSelectHistory}
        onClear={props.onClearHistory}
        {...props.notice === undefined ? {} : { notice: props.notice }}
        {...props.onHistoryContextMenu === undefined ? {} : { onContextMenu: props.onHistoryContextMenu }}
      />
    </section>
  )
}

/**
 * 一条历史记录「当时用的参数」，从哪来。
 *
 * `sent` = 实发字段（最可信）；`panel` = 退回面板快照（只有手改过索引的老数据才会走到）；
 * `none` = 两样都没有（升级前的记录）。
 */
type FactsSource = 'sent' | 'panel' | 'none'

/**
 * 取出一张图的参数列表。
 *
 * 优先用 `sentFields`（真正发给上游的字段）—— 面板值可能被配置里那段「额外参数」
 * JSON 覆盖过，显示面板值等于骗人。老记录没有它时退回面板快照，并在 tooltip 里说明。
 * @param image - 任意一张图。
 * @returns 参数列表与它的来源。
 */
function factsOf(image: GeneratedImage): { facts: FieldFact[]; source: FactsSource } {
  const sent = factListOf(image.sentFields)
  if (sent.length > 0) return { facts: sent, source: 'sent' }
  const snapshot = image.params
  if (snapshot === undefined) return { facts: [], source: 'none' }
  const synthetic: Record<string, string> = { ...snapshot.extra }
  if (snapshot.aspectRatio !== '') synthetic['aspect_ratio'] = snapshot.aspectRatio
  if (snapshot.resolution !== '') synthetic['resolution'] = snapshot.resolution
  if (snapshot.quality !== '') synthetic['quality'] = snapshot.quality
  synthetic['n'] = String(snapshot.count)
  return { facts: factListOf(synthetic), source: 'panel' }
}

/** {@link HistoryFacts} 的 props。 */
export interface HistoryFactsProps {
  /** 舞台上这张图。 */
  image: GeneratedImage
  /** 设置区当前选中的模型（用来标出「这张不是它生成的」）。 */
  currentModel?: string
}

/** 一行里先显示几条参数，剩下的折成 `+N`（老板特意提过「注意长度和显示问题」）。 */
const FACTS_VISIBLE = 4

/**
 * 结果行第二行：**这张图当时用的模型与参数**。
 *
 * 位置就是老板截图里红线标出的那一处（「已自动保存到 …」下面）。
 * 三个要点：
 *  1. 点历史记录**不会**改设置区的模型，所以「这张是哪个模型生的」只能在这里说；
 *     与设置区不一致时高亮并明说当前是什么，免得用户拿另一个模型去「重新生成」还
 *     以为参数是对上的。
 *  2. 参数用实发值，不用面板值（见 {@link factsOf}）。
 *  3. 长度：默认一行、超出省略、hover 看全文，`+N` 展开成可换行的多行；
 *     升级前的老记录没有这些字段 —— 明说「未记录」，而不是留一片空白让人猜。
 * @param props - 图与当前模型。
 */
export function HistoryFacts(props: HistoryFactsProps): React.JSX.Element {
  const [expanded, setExpanded] = useState(false)
  const { image } = props
  const { facts, source } = factsOf(image)
  const list = image.referenceCount !== undefined && image.referenceCount > 0
    ? [...facts, { name: 'input_references', label: '参考图', value: `${image.referenceCount} 张` }]
    : facts

  const model = image.model ?? ''
  const differs = model !== '' && props.currentModel !== undefined && props.currentModel !== ''
    && model !== props.currentModel
  const shown = expanded ? list : list.slice(0, FACTS_VISIBLE)
  const rest = list.length - shown.length

  const modelTitle = model === ''
    ? '这张图生成时没有记录模型（升级前的记录）'
    : differs
      ? `生成这张图用的是 ${model}；设置区当前选中的是 ${props.currentModel}（点历史记录不会改设置区的模型）`
      : `生成这张图用的是 ${model}`
  const paramsTitle = list.length === 0
    ? '这张图生成于升级前，没有记录参数'
    : `${list.map(factTextOf).join(' · ')}${source === 'panel' ? '（这张没记录实发字段，显示的是当时面板上的值）' : ''}`

  return (
    <div className={expanded ? `${css.facts} ${css.factsExpanded}` : css.facts}>
      <span
        className={differs ? `${css.factModel} ${css.factModelDiff}` : css.factModel}
        title={modelTitle}
      >
        {model === '' ? '模型未记录' : `模型 ${model}`}
      </span>
      {differs && <span className={css.factDiffTag} title={modelTitle}>与设置区不同</span>}
      <span className={css.factParams} title={paramsTitle}>
        {list.length === 0 ? '参数未记录' : shown.map(factTextOf).join(' · ')}
      </span>
      {rest > 0 && (
        <button className={css.factMore} type="button" title={paramsTitle} onClick={() => { setExpanded(true) }}>
          +{rest}
        </button>
      )}
      {expanded && list.length > FACTS_VISIBLE && (
        <button className={css.factMore} type="button" onClick={() => { setExpanded(false) }}>收起</button>
      )}
    </div>
  )
}

/** {@link HistoryStrip} 的 props。 */
export interface HistoryStripProps {
  items: GeneratedImage[]
  /** 当前在舞台上展示的那张的 id。 */
  selectedId: string | undefined
  onSelect: (image: GeneratedImage) => void
  onClear: () => void
  /**
   * 一句行内提示，显示在「历史记录 · 最近 N 张」右边。
   *
   * 2026-10-18 老板要求：底部那块浮层提示条搬到这行来，字体与颜色按「成功 / 失败」
   * 分档（成功 = 次级灰，失败 = 错误红）。长消息单行省略、全文进 `title`；
   * 消失时机没改（成功 1.8s / 失败 6s），改的是位置。
   */
  notice?: { text: string; kind?: 'ok' | 'err' }
  /**
   * 右键某张历史图（鼠标位置是**视口坐标**）。
   *
   * 菜单本身由上层渲染：它才知道「还能不能再加参考图」「保存到哪儿」这些状态，
   * 历史条只负责把事件连同位置递上去。
   */
  onContextMenu?: (image: GeneratedImage, position: { x: number; y: number }) => void
}

/** 自绘拇指的最小宽度（px）：几百张图时按比例算出来只有几像素，抓不住。 */
const THUMB_MIN_WIDTH = 40
/** 拖动平移的启动阈值（px）：小于它算「点一下换预览」，大于它才算拖动。 */
const PAN_THRESHOLD = 4

/**
 * 常显横向滚动条（自绘）+ 缩略图区拖拽平移。
 *
 * 老板 2026-11-16 截图 ④：「左右拉动选择，同时底部带有横向滚动条」。
 * Windows / Chromium 的原生横条是**覆盖式**的 —— 不悬停就看不见（实测滚动条厚度 0px），
 * 用户以为拖不动、找不到滚动条。所以这里自己画一条：8px 轨道 + 可拖拇指，常驻可见。
 *
 * 2026-11-18 老板报「滚动条拖不动，一直停最左边」「小图区想左右拖动」。旧实现有两个硬伤：
 *
 *  1. 把 `setPointerCapture` 挂在拇指上、靠 React 的 `onPointerMove` 跟手。捕获一旦抛错
 *     （元素被重渲染换掉、pointerId 失效都会抛），后面那行 `drag.current = …` 就永远不执行，
 *     拖动**静默失效** —— 界面没有任何报错，只有「拖不动」。现在改成 pointerdown 记起点、
 *     move/up 挂在 window 上，最坏情况只是不再捕获，跟手不丢。
 *  2. 只有拇指能拖，而拇指最短 40px、轨道 8px 高，按偏一点就等于没按到。现在整条轨道都能
 *     按下拖动：按在拇指上从当前位置接着拖，按在空白处先跳到按点再跟手。
 *
 * 原生滚动仍然保留（`overflow-x: auto`），只是把原生条用 CSS 藏掉 —— 滚轮 / 触控板 /
 * shift+滚轮 照旧能用，自绘条只是多一条「看得见、抓得住」的入口。
 */
function HistoryScroller(props: { children: React.ReactNode; itemCount: number }): React.JSX.Element {
  const viewport = useRef<HTMLDivElement | null>(null)
  const thumbEl = useRef<HTMLDivElement | null>(null)
  const [thumb, setThumb] = useState({ width: 0, left: 0, track: 0 })
  const [panning, setPanning] = useState(false)
  /**
   * 拖动状态的唯一事实源。
   *
   * `kind: 'bar'` = 拖自绘滚动条；`kind: 'pan'` = 在缩略图区按住拖动。
   * 只记起点（按下时的 clientX 与 scrollLeft），每帧按位移重算目标位置 —— 这样即使
   * 中间有别的因素改了 scrollLeft（滚动事件、尺寸重算），拖动也不会累积漂移。
   */
  const drag = useRef<{ kind: 'bar' | 'pan'; startX: number; startScroll: number } | null>(null)
  /** 拇指最新几何：拖动回调里要读，放进 effect 依赖会让每次滚动都重挂监听。 */
  const thumbSize = useRef(thumb)
  useEffect(() => { thumbSize.current = thumb }, [thumb])
  /**
   * 这一次按下之后到底拖动过没有。
   *
   * 拖动结束浏览器仍会补一个 click（多半落在某张缩略图上），不吞掉它，老板「左右拖一下」
   * 就会顺手把预览换成松手位置那张图。
   */
  const dragged = useRef(false)

  const sync = useCallback((): void => {
    const el = viewport.current
    if (el === null) return
    const { scrollWidth, clientWidth, scrollLeft } = el
    if (scrollWidth <= clientWidth + 1) {
      setThumb((prev) => (prev.width === 0 && prev.track === clientWidth ? prev : { width: 0, left: 0, track: clientWidth }))
      return
    }
    const track = clientWidth
    const width = Math.max(THUMB_MIN_WIDTH, Math.round((clientWidth / scrollWidth) * track))
    const maxScroll = scrollWidth - clientWidth
    const left = Math.round((Math.min(Math.max(scrollLeft, 0), maxScroll) / maxScroll) * (track - width))
    setThumb((prev) => (prev.width === width && prev.left === left && prev.track === track ? prev : { width, left, track }))
  }, [])

  // 首次渲染后、条目变化后、容器尺寸变化后都要重算拇指。
  useEffect(() => {
    sync()
    const el = viewport.current
    if (el === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => { sync() })
    observer.observe(el)
    return () => { observer.disconnect() }
  }, [sync, props.itemCount])

  /** 写滚动位置，夹在 [0, max] 内；越界值浏览器会自己处（这里先夹一次更可预测）。 */
  const scrollTo = useCallback((el: HTMLDivElement, next: number): void => {
    const max = Math.max(0, el.scrollWidth - el.clientWidth)
    el.scrollLeft = Math.min(Math.max(next, 0), max)
  }, [])

  /*
   * move / up 挂在 window 上，而不是拇指自己身上。
   *
   * 三个理由：
   *  1. 不依赖 `setPointerCapture` —— 它抛错就会让整段拖动静默失效（旧实现的坑）；
   *  2. 指针移出 8px 高的拇指、甚至移出面板，拖动都不断；
   *  3. 缩略图区的「按住拖动平移」和滚动条拖动共用同一套状态，不会两条逻辑打架。
   */
  useEffect(() => {
    const onMove = (event: PointerEvent): void => {
      const el = viewport.current
      const start = drag.current
      if (el === null || start === null) return
      const dx = event.clientX - start.startX
      if (start.kind === 'bar') {
        const { track, width } = thumbSize.current
        const span = track - width
        if (span <= 0) return
        if (Math.abs(dx) > 1) dragged.current = true
        scrollTo(el, start.startScroll + (dx / span) * (el.scrollWidth - el.clientWidth))
        return
      }
      // 平移：超过阈值才真拖，否则保留「点一下选图」。
      if (!dragged.current && Math.abs(dx) < PAN_THRESHOLD) return
      dragged.current = true
      setPanning((prev) => (prev ? prev : true))
      scrollTo(el, start.startScroll - dx)
    }
    const onUp = (): void => {
      drag.current = null
      setPanning((prev) => (prev ? false : prev))
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [scrollTo])

  /*
   * 竖向滚轮也横向滚。
   *
   * 历史条只有横向一维，鼠标滚轮默认什么都没发生，老板会以为「滚不动」。这里把 deltaY
   * 映射成横向位移；`ctrl`（捏合缩放）和 `shift`（系统会把竖滚转成横滚）留给浏览器。
   * 必须用原生监听 + `passive: false` —— React 的 onWheel 是 passive 的，preventDefault 无效。
   */
  useEffect(() => {
    const el = viewport.current
    if (el === null) return
    const onWheel = (event: WheelEvent): void => {
      if (event.ctrlKey || event.shiftKey) return
      if (el.scrollWidth <= el.clientWidth + 1) return
      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX
      if (delta === 0) return
      event.preventDefault()
      el.scrollLeft += delta
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => { el.removeEventListener('wheel', onWheel) }
  }, [])

  /**
   * 轨道上按下 = 开始拖。整条轨道都是命中区，不用瞄准 40px 的拇指。
   *
   * 按在拇指上从当前位置接着拖；按在轨道空白处先把拇指中心对齐到按点（等价于原来的
   * 「点轨道跳转」），随后继续移动仍然是跟手的连续拖动。
   */
  const onBarDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    const el = viewport.current
    const { track, width } = thumbSize.current
    if (el === null || width === 0 || track <= width) return
    event.preventDefault()
    dragged.current = false
    let startScroll = el.scrollLeft
    if (event.target !== thumbEl.current) {
      const rect = event.currentTarget.getBoundingClientRect()
      const ratio = (event.clientX - rect.left - width / 2) / (track - width)
      startScroll = Math.min(Math.max(ratio, 0), 1) * (el.scrollWidth - el.clientWidth)
      scrollTo(el, startScroll)
    }
    drag.current = { kind: 'bar', startX: event.clientX, startScroll }
  }

  /** 缩略图区按下 = 准备拖拽平移（不在 pointerdown 里 preventDefault，否则 click 没了）。 */
  const onViewportDown = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return
    const el = viewport.current
    if (el === null || el.scrollWidth <= el.clientWidth + 1) return
    dragged.current = false
    drag.current = { kind: 'pan', startX: event.clientX, startScroll: el.scrollLeft }
  }

  /** 拖动之后补发的那个 click 要吞掉，见 `dragged` 的注释。 */
  const onClickCapture = (event: React.MouseEvent<HTMLDivElement>): void => {
    if (!dragged.current) return
    dragged.current = false
    event.preventDefault()
    event.stopPropagation()
  }

  /**
   * 键盘浏览历史（2026-12-01 P1-7）。
   *
   * 之前只有鼠标能横向滚：视口不可聚焦、自绘滚动条是 `div`，从第 28 张起的历史图
   * 键盘根本到不了。这里让视口成为 Tab 停靠点，方向键按列宽步进（Home/End 到两端）。
   * 注意不要吃掉上下键 —— 那是页面滚动，用户还在用它。
   */
  const onViewportKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const el = viewport.current
    if (el === null) return
    const max = el.scrollWidth - el.clientWidth
    if (max <= 1) return
    const step = THUMB_SIZE + 8
    const moves: Record<string, number> = {
      ArrowLeft: el.scrollLeft - step,
      ArrowRight: el.scrollLeft + step,
      Home: 0,
      End: max,
    }
    const target = moves[event.key]
    if (target === undefined) return
    event.preventDefault()
    scrollTo(el, Math.min(Math.max(target, 0), max))
  }

  return (
    <div className={css.historyScroller}>
      <div
        ref={viewport}
        className={panning ? `${css.historyViewport} ${css.panning}` : css.historyViewport}
        onScroll={sync}
        onPointerDown={onViewportDown}
        onClickCapture={onClickCapture}
        onKeyDown={onViewportKeyDown}
        tabIndex={0}
        role="group"
        aria-label="历史缩略图，左右方向键滚动"
        data-act="history-viewport"
      >
        {props.children}
      </div>
      {thumb.width > 0 && (
        <div className={css.scrollTrack} onPointerDown={onBarDown} data-act="history-scrollbar">
          <div
            ref={thumbEl}
            className={css.scrollThumb}
            style={{ width: `${thumb.width}px`, transform: `translateX(${thumb.left}px)` }}
            role="presentation"
          />
        </div>
      )}
    </div>
  )
}

/**
 * 历史条首屏最多渲染几张缩略图（老板 2026-11-29 性能项）。
 *
 * 依据：一台机器上实测历史到 165 张时，一次挂载会生成 165 个 `<button>` + 165 个
 * `<img src=…?thumb=1>`。`loading="lazy"` 只让**远在视口外**的不发请求，但元素、
 * 样式计算、`contain: layout paint` 层与 React 的协调成本仍按 165 份算。
 * 80 张 ≈ 两行 × 40 列，横向约 3.2 屏（每屏约 10–11 列），足够「扫一眼最近生成」，
 * 剩下的走「查看全部（共 N 张）」按需加载。
 */
const HISTORY_INITIAL = 80

/** {@link HistoryItem} 的 props（刻意只有图片本身 + 两个布尔/回调，见 memo 的说明）。 */
export interface HistoryItemProps {
  /** 这个历史条目。 */
  image: GeneratedImage
  /** 它在列表里的序号（1 起，只用于 `alt`）。 */
  index: number
  /** 是不是舞台上正在展示的那张。 */
  selected: boolean
  /** 点它 → 换预览（**必须是稳定回调**，见 `HistoryStrip` 里的 ref 转发）。 */
  onSelect: (image: GeneratedImage) => void
  /** 右键它 → 交给上层开菜单（同上，必须稳定）。 */
  onContextMenu?: (image: GeneratedImage, position: { x: number; y: number }) => void
}

/**
 * 一个历史缩略图（`React.memo`）。
 *
 * 为什么要单独抽出来并 memo（P3 性能项）：历史条挂在 `ImageGenPanel` 里，而生图计时
 * （每秒一次的 `elapsedSec`）、轻提示、优化中状态全在同一个组件上 —— 不 memo 的话
 * 「生成中每秒一次」的重渲染会把 165 个缩略图（连同它们的 `<img>`）全部重新协调一遍。
 *
 * memo 的边界（什么情况下会重渲染）：
 *  - `image` 引用变了（历史列表被宿主重读替换 / 某张的详情覆盖回来）；
 *  - `selected` 翻转（只会影响「上一张」与「这一张」，共 2 个）；
 *  - `index` 变了（列表顺序变了，只影响被挪动的那几个）；
 *  - 回调引用变了 —— 所以 `HistoryStrip` 用 ref 转发把 `onSelect` / `onContextMenu`
 *    做成**恒定引用**；否则外面每渲染一次都是新函数，memo 等于没做。
 *
 * 反过来说，`elapsedSec`、`toast`、`optimizing`、`preview.seconds` 这些**不在 props 里**
 * 的状态怎么变都不会让这 80 个条目重渲染。
 * @param props - 见 {@link HistoryItemProps}。
 */
const HistoryItem = memo(function HistoryItem(props: HistoryItemProps): React.JSX.Element {
  const { image, index, selected, onSelect, onContextMenu } = props
  return (
    <button
      type="button"
      className={css.histItem}
      aria-current={selected}
      title={historyTitleOf(image)}
      onClick={() => { onSelect(image) }}
      onContextMenu={(event) => {
        if (onContextMenu === undefined) return
        // 接管浏览器默认菜单：历史图的右键菜单是本插件的功能位。
        event.preventDefault()
        onContextMenu(image, { x: event.clientX, y: event.clientY })
      }}
    >
      <ImageOrArt image={image} variant="thumb" alt={thumbnailAltOf(index, image)} />
      {/* 花费只在真的拿到 cost 时显示（批量只有首张带 cost，不推算、不占位）。 */}
      {image.cost !== undefined && <span className={css.hcost}>{formatCost(image.cost)}</span>}
    </button>
  )
})

/** 底部历史条。 */
export function HistoryStrip(props: HistoryStripProps): React.JSX.Element {
  /** 当前渲染到第几张（「查看全部」之后 = 全部）。 */
  const [limit, setLimit] = useState(HISTORY_INITIAL)
  /**
   * 稳定回调：外面（`ImageGenPanel`）每次渲染都会给一个新的箭头函数，直接传给
   * `memo(HistoryItem)` 会让所有条目每次都重渲染。这里用 ref 转发成恒定引用。
   */
  const selectRef = useRef(props.onSelect)
  const menuRef = useRef(props.onContextMenu)
  useEffect(() => { selectRef.current = props.onSelect }, [props.onSelect])
  useEffect(() => { menuRef.current = props.onContextMenu }, [props.onContextMenu])
  const selectItem = useCallback((image: GeneratedImage): void => { selectRef.current(image) }, [])
  const openMenu = useCallback((image: GeneratedImage, position: { x: number; y: number }): void => {
    menuRef.current?.(image, position)
  }, [])
  // 上层根本没有右键菜单时传 undefined（传一个空函数会让 `props.onContextMenu === undefined`
  // 的那个「什么都没发生」语义失守，也会让 memo 的 props 形状随上层变化）。
  const contextMenu = props.onContextMenu === undefined ? undefined : openMenu
  /*
   * 列表被清空后回到首屏上限：清空 → 再生成几十张 → 不该因为上一轮点过「查看全部」
   * 而一次渲染一整批。面板卸载 / 切模式的场景由组件重挂（`useState` 初值）自然重置。
   */
  useEffect(() => { if (props.items.length === 0) setLimit(HISTORY_INITIAL) }, [props.items.length])
  const shown = props.items.length <= limit ? props.items : props.items.slice(0, limit)
  const hidden = props.items.length - shown.length

  return (
    <div className={css.history}>
      <div className={css.historyHead}>
        <ClockIcon />
        <span className={css.historyTitle}>历史记录</span>
        {/* 2026-12-01 P1-6：数字必须说清「显示了几张」，否则「最近 138 张」配 80 个缩略图
            看起来就像数据丢了。 */}
        <span className={css.historyCount}>
          最近 {props.items.length} 张
          {hidden > 0 ? ` · 已显示 ${shown.length}` : ''}
        </span>
        {/*
          行内提示（原来是浮在面板底部的 `.toast`）。
          `role="status"` 让读屏软件也能播报；`title` 兜住单行省略掉的长消息。
        */}
        {props.notice !== undefined && (
          <span
            className={props.notice.kind === 'err' ? `${css.notice} ${css.noticeErr}` : css.notice}
            title={props.notice.text}
            role="status"
          >
            {props.notice.kind === 'err' && <WarnIcon size={12} />}
            <span className={css.noticeText}>{props.notice.text}</span>
          </span>
        )}
        {/*
          2026-12-01 P1-6：「查看全部」原来排在横向列表末尾（第 41 列、约 3 屏外），
          首屏根本看不见。挪到标题行常驻 —— 它是这一行唯一需要「继续加载」的动作。
        */}
        {hidden > 0 && (
          <button
            className={css.more}
            type="button"
            title={`还有 ${hidden} 张没渲染，点一下全部加载`}
            onClick={() => { setLimit(props.items.length) }}
          >
            查看全部
          </button>
        )}
        <button className={css.clear} type="button" onClick={props.onClear}>清空</button>
      </div>
      <HistoryScroller itemCount={shown.length}>
        <div className={css.historyStrip} data-empty={props.items.length === 0 ? '' : undefined}>
          {props.items.length === 0 && (
            <span className={css.stageDesc}>还没有历史记录。</span>
          )}
          {shown.map((item, index) => (
            <HistoryItem
              key={item.id}
              image={item}
              index={index + 1}
              selected={item.id === props.selectedId}
              onSelect={selectItem}
              {...contextMenu === undefined ? {} : { onContextMenu: contextMenu }}
            />
          ))}
        </div>
      </HistoryScroller>
    </div>
  )
}

/** {@link HistoryMenu} 的 props。 */
export interface HistoryMenuProps {
  image: GeneratedImage
  /** 视口坐标（右键时的鼠标位置）。 */
  x: number
  y: number
  /** 这张已经在参考图槽里了。 */
  alreadyReference: boolean
  /** 参考图槽已满。 */
  atLimit: boolean
  /** 正在忙（取图 / 保存中），此时菜单项禁用。 */
  busy: boolean
  onUseAsReference: () => void
  onSaveToWorkspace: () => void
  onCopy: () => void
  /** 用系统默认程序打开这张历史图的**本地原图**。 */
  onOpen: () => void
  onClose: () => void
}

/** 菜单宽度（用于贴边收口）。 */
const MENU_WIDTH = 216

/**
 * 历史图的右键菜单。
 *
 * 交互上的两个细节：
 *  1. 一层透明遮罩接管「点别处就关」——比在 document 上挂监听干净，也不会漏掉点击。
 *  2. 贴右/下边缘时把菜单往回收，别让它跑到屏幕外（历史条在最底部，这个很容易踩）。
 */
export function HistoryMenu(props: HistoryMenuProps): React.JSX.Element {
  const hasViewport = typeof window !== 'undefined' && typeof window.innerWidth === 'number'
  const left = hasViewport ? Math.max(8, Math.min(props.x, window.innerWidth - MENU_WIDTH - 8)) : props.x
  // 208 ≈ 四个菜单项（打开 / 作为参考图 / 保存到工作区 / 复制图片）+ 内边距的实高。
  const top = hasViewport ? Math.max(8, Math.min(props.y, window.innerHeight - 208)) : props.y

  /** 「作为参考图」为什么点不了 —— 说清楚原因，而不是给个灰按钮。 */
  const referenceHint = props.alreadyReference
    ? '已经在参考图里了'
    : props.atLimit
      ? '参考图已满（最多 4 张）'
      : '把这张图作为图生图的底图'

  return (
    <>
      <div className={css.ctxBackdrop} onClick={props.onClose} onContextMenu={(event) => { event.preventDefault(); props.onClose() }} />
      <div className={css.ctxMenu} style={{ left, top }} role="menu" aria-label="历史图操作">
        <button
          className={css.ctxItem}
          type="button"
          role="menuitem"
          onClick={props.onOpen}
        >
          打开
          <span className={css.ctxHint}>用系统默认程序打开原图</span>
        </button>
        <button
          className={css.ctxItem}
          type="button"
          role="menuitem"
          disabled={props.busy || props.alreadyReference || props.atLimit}
          onClick={props.onUseAsReference}
        >
          作为参考图
          <span className={css.ctxHint}>{referenceHint}</span>
        </button>
        <button
          className={css.ctxItem}
          type="button"
          role="menuitem"
          disabled={props.busy}
          onClick={props.onSaveToWorkspace}
        >
          保存到工作区
          <span className={css.ctxHint}>复制一份到「自动保存目录」</span>
        </button>
        <button
          className={css.ctxItem}
          type="button"
          role="menuitem"
          disabled={props.busy}
          onClick={props.onCopy}
        >
          复制图片
          <span className={css.ctxHint}>写进系统剪贴板</span>
        </button>
      </div>
    </>
  )
}
