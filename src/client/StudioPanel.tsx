/**
 * 图像创作 · 面板外壳。
 *
 * 职责只有三件：
 *   1. 顶栏与模式切换（**图 → 词** / **词 → 图**）；
 *   2. 把两套工作区挂到正确的容器里（图→词是「左素材 / 右产物」两栏，词→图直接复用生图面板）；
 *   3. 两模式之间的交接：反推出提示词后点「用这段去生图」，先把提示词与参考图写进草稿，
 *      再切模式 —— 生图面板挂载时会读一次草稿，于是内容自动出现在输入框与参考图槽里。
 *
 * 为什么和旧的两个插件不一样：旧版是**两个独立面板**，靠一条跨插件 HTTP 接口
 * （`POST /dsh-imagegen/import`）传数据，坑多（面板已挂载时不生效、防抖回写会覆盖、
 * 参考图超限静默丢弃…）。合并后两半在同一个面板里，交接退化成一次草稿写入 + 一次 setState。
 *
 * 图→图 并入词→图：两者左栏元素完全相同，只是参考图必选，单列一档只是多一次点击。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import styles from './studio.module.css'
import { ImageGenPanel } from './ImageGenPanel.tsx'
import { ReversePane } from './ReversePane.tsx'
import { apiPath, createHttpBackend } from './api.ts'
import { loadStudioMode, saveStudioMode } from '../reverse/persist.ts'
import { PLUGIN_VERSION } from '../shared/version.ts'
import type { Backend, ReferenceSlotPlan } from './types.ts'

/** 宿主健康检查路径。与 `src/index.ts` 的 `API.health` 必须字面一致。 */
const HEALTH_PATH = 'dsh-creative/health'

/**
 * 面板高度下限（px）。
 *
 * 窗口被压到极矮时也别把面板压成一条缝：320 是根节点、200 是内容区。
 * OCR 评审（2026-11-17 low）要求把这类魔法数提成命名常量。
 */
const MIN_ROOT_HEIGHT = 320
const MIN_BODY_HEIGHT = 200
/** 根节点实测高度 ≤ 此值时进入紧凑高度模式（由 data-studio-compact 控制，不看视口高度）。 */
const COMPACT_ROOT_HEIGHT = 940

/**
 * 后端单例。
 *
 * `apiPath` 不再在本文件另写一份：它与 `api.ts` 那份逐行相同，两处并存时极易只改一边
 * （2026-11-21 评审 CL-09；CL-01 修 query 时第一版就差点漏掉这里）。统一从 `api.ts` 导入，
 * 末尾仍 `export { apiPath }` 保持 `index.tsx` 的对外导出不变。
 */
const backend: Backend = createHttpBackend()

/** 模式：图 → 词 / 词 → 图。 */
type Mode = 'word' | 'image'
/** 宿主自检状态。 */
type HostState =
  | { kind: 'checking' }
  | { kind: 'ok'; stage: string; routes: string[] }
  | { kind: 'error'; message: string }

/** 面板根组件。 */
export function StudioPanel(): React.JSX.Element {
  /**
   * 上次停在哪一模式。
   *
   * 切会话会把面板卸载，切回来不该无故退回「图 → 词」—— 老板 2026-11-08 报的
   * 「切走再切回内容消失」同一个根因，顺手一起记住。
   */
  const [mode, setMode] = useState<Mode>(() => loadStudioMode())
  const [host, setHost] = useState<HostState>({ kind: 'checking' })
  /**
   * 交接用的「待生效」标记。
   *
   * 生图面板只在**挂载时**读一次草稿，所以顺序必须是「先写草稿 → 再切模式」。
   * 这里保存一次递增的 key，切过去时用它当 React key 强制重挂 —— 面板若已经
   * 挂着（用户从词→图切回图→词再切回来），没有这一步就不会重读草稿。
   */
  const [handoff, setHandoff] = useState(0)

  /** 模式一变就记住（下次挂载恢复，见上面的 lazy initializer）。 */
  useEffect(() => {
    saveStudioMode(mode)
  }, [mode])

  useEffect(() => {
    let cancelled = false
    fetch(apiPath(HEALTH_PATH), { headers: { accept: 'application/json' } })
      .then(async (response) => {
        const body = await response.json().catch(() => ({}))
        if (cancelled) return
        if (!response.ok || body?.ok !== true) {
          setHost({ kind: 'error', message: `HTTP ${response.status}` })
          return
        }
        setHost({ kind: 'ok', stage: String(body.stage ?? '?'), routes: Array.isArray(body.routes) ? body.routes : [] })
      })
      .catch((cause: unknown) => {
        if (!cancelled) setHost({ kind: 'error', message: String(cause) })
      })
    return () => { cancelled = true }
  }, [])

  /**
   * 把反推结果交给生图面板：写草稿 → 切模式。
   *
   * **只交接提示词，不交接图**（老板 2026-11-08 拍板）：
   * 反推那张图只是「被反推的素材」，不是要拿去生图的参考图。生图阶段真正要贴的是
   * 目标人物图，由他手动贴；自动塞进去等于把「原始画面」当成「要换的人」，正是
   * `person-replace-spec.md` §0 铁律 1 禁止的做法。
   *
   * 但**角色标签要交接**（需求 FR-9.2）：提示词里写着「参考图 2（服装图）」，生图面板
   * 必须把第 2 张槽标成「2 服装」，否则用户只能靠数顺序猜。
   */
  const usePrompt = useCallback(async (text: string, referenceSlots: ReferenceSlotPlan[]) => {
    try {
      await backend.importDraft({
        prompt: text,
        references: [],
        referenceSlots,
        // 注意：**不要**传 lastGeneratedPrompt。传了与 prompt 相同的值会让生图面板
        // 判定「上次生成过」而显示空输入框，交接等于白做（IMPORT-API.md §6.1）。
      })
    } catch (error) {
      // 写草稿失败不该阻断切换 —— 退化成「模式切了但输入框是空的」，
      // 至少用户还能手动粘贴；这里把原因丢到控制台供排查。
      console.warn('[dsh-creative-studio] 交接写草稿失败：', error)
    }
    setHandoff((value) => value + 1)
    setMode('image')
  }, [])


  /**
   * 插件根节点：**留在正常流里**，但用实测像素高度把面板钉在「可视区以内」。
   *
   * 2026-11-16 两版错法的教训（别再犯）：
   *  - `height: 100%` / `max-height: 100%` / CSS 变量全部无效：外壳给的槽位是**内容高度**，
   *    百分比高度在 auto 父级下按规范退化成 auto，面板于是比窗口还高、底部被切。
   *  - `position: fixed` 钉位置更糟：量错了参照（拿到整窗矩形），面板跳到 (0,0) 把侧栏和
   *    标题栏全盖住；而且元素一旦脱离文档流，外壳槽位塌成 0 高，**再没有自我修正的机会**。
   *
   * 现在：先退回 `height: auto` 量出**流内自然位置** top（与高度无关，值准确），
   * 再把高度写成 `innerHeight - top` 的**像素值**（像素高度永远生效，不依赖父级定高），
   * 最后自校正：仍越界就按超出量再收 —— 三步之后面板必然落在可视区内，且仍是流内元素，
   * 侧栏、标题栏、页面滚动全都照常。
   */
  const rootRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    /**
     * 量一次并写回。
     *
     * 性能纪律（OCR 评审 2026-11-17 的 M1）：这个函数会先写 `height: auto` 再读几何，
     * 属于「强制同步布局」，所以：
     *  - 结果与上一次相同就**不再写样式**（避免父级 ResizeObserver 被反复触发）；
     *  - 多个触发源合并到一帧里跑（rAF 去重），不在回调里连锁重排。
     */
    let frame = 0
    let lastHeight = 0
    let lastBody = 0
    const apply = (): void => {
      const element = rootRef.current
      if (element === null) return
      // ① 退回 auto，量「流内自然位置」：top 与高度无关，这一步拿到的才是真值。
      element.style.height = 'auto'
      const naturalTop = element.getBoundingClientRect().top
      // ② 写像素高度：像素值不依赖父级是否定高，所以里面的 flex / overflow 会真正生效。
      let height = Math.max(MIN_ROOT_HEIGHT, Math.round(window.innerHeight - naturalTop))
      element.style.height = `${height}px`
      // ③ 自校正：外壳可能有底部留白或缩放，仍越界就按超出量再收。
      const overflow = Math.round(element.getBoundingClientRect().bottom - window.innerHeight)
      if (overflow > 0) {
        height = Math.max(MIN_ROOT_HEIGHT, height - overflow)
        element.style.height = `${height}px`
      }
      if (height !== lastHeight) {
        lastHeight = height
      }
      const compact = height <= COMPACT_ROOT_HEIGHT
      const compactAttr = compact ? 'true' : 'false'
      if (element.dataset.studioCompact !== compactAttr) {
        element.dataset.studioCompact = compactAttr
      }
      /*
       * 再把「内容区高度」算成像素变量下发。
       *
       * 真机实测（2026-11-17）暴露出一个反直觉现象：根节点已经 872px 定高，
       * 里面的 `.body2` 却是 912px（= 整窗高度）—— 说明 `height: 100%` 这条链在
       * 外壳的 flex 环境里没有像预期那样解析成父级高度。与其继续赌百分比，
       * 不如把每一层要的高度都算成像素值：`--studio-body-h` = 根高度 − 顶栏高度。
       *
       * 顶栏用 `data-studio-topbar` 定位，**不用类名匹配**（OCR 评审 H1：类名一改，
       * 高度会静默算成 0，正好复现「底部被切」这个毛病）。
       */
      const topBar = element.querySelector('[data-studio-topbar]')
      const topBarHeight = topBar === null ? 0 : topBar.getBoundingClientRect().height
      const bodyHeight = Math.max(MIN_BODY_HEIGHT, Math.round(element.getBoundingClientRect().height - topBarHeight))
      if (bodyHeight !== lastBody) {
        lastBody = bodyHeight
        element.style.setProperty('--studio-body-h', `${bodyHeight}px`)
      }
    }
    /** 多触发源合并到一帧：resize / ResizeObserver 都会打到这里。 */
    const schedule = (): void => {
      if (frame !== 0) return
      frame = typeof requestAnimationFrame === 'undefined'
        ? 0
        : requestAnimationFrame(() => {
          frame = 0
          apply()
        })
      // 没有 rAF 的环境（极少）同步跑一次，保证不会永远不执行。
      if (frame === 0) apply()
    }
    apply()
    // 挂载瞬间外壳可能还没完成布局，下一帧再量一次。
    const firstFrame = typeof requestAnimationFrame === 'undefined' ? undefined : requestAnimationFrame(apply)
    window.addEventListener('resize', schedule)
    /*
     * 只观察父级槽位（侧栏折叠 / 切模式会改它的位置与宽度）。
     * **不观察 document.body**：我们自己的高度变化也会撑动 body，观察它等于把测量
     * 结果再喂回自己，容易变成每帧重排（OCR 评审 M1）。
     */
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule)
    const parent = rootRef.current?.parentElement
    if (observer !== undefined && parent !== null && parent !== undefined) observer.observe(parent)
    return () => {
      if (firstFrame !== undefined && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(firstFrame)
      if (frame !== 0 && typeof cancelAnimationFrame !== 'undefined') cancelAnimationFrame(frame)
      window.removeEventListener('resize', schedule)
      observer?.disconnect()
      // 卸载时把内联样式清掉，别把量出来的像素留在别人身上（OCR 评审 low）。
      const element = rootRef.current
      if (element !== null) {
        element.style.height = ''
        element.style.removeProperty('--studio-body-h')
      }
    }
  }, [])

  return (
    <div className={styles.root} ref={rootRef} data-studio-root>
      {host.kind === 'error' && (
        <div className={styles.hostWarn}>
          宿主路由不可用（{HEALTH_PATH}）：{host.message} —— 面板功能会大部分失效，请查看 DSH 日志。
        </div>
      )}

      {/*
       * 顶栏：标题 · 版本号 · 一句话说明 · 模式切换。
       * 2026-12-25 老板拍板方案 A：标题旁加只读版本胶囊，两模式共用，排查「界面跑的是哪一版」不用先开连接配置。
       * 2026-11-16 老板截图 ①：模式切换从右上角挪到「成品图」右边。理由：那两颗按钮是**整块面板的导航**，不是右侧预览区的
       * 工具栏；与标题排在一起，视线从左到右一条线读完，右上角留白也不再悬着两个控件。
       */}
      <div className={styles.topBar} data-studio-topbar>
        <span className={styles.title}>图像创作</span>
        <span
          className={styles.version}
          title={`当前加载的插件版本 v${PLUGIN_VERSION}`}
        >
          v{PLUGIN_VERSION}
        </span>
        <span className={styles.sub}>
          {mode === 'word' ? '参考图 → 六段提示词' : '提示词 → 成品图'}
        </span>
        <div className={styles.modeSeg} role="group" aria-label="工作模式">
          <button
            type="button"
            className={`${styles.modeBtn} ${mode === 'word' ? styles.modeOn : ''}`}
            aria-pressed={mode === 'word'}
            onClick={() => setMode('word')}
          >
            图 → 词
          </button>
          <button
            type="button"
            className={`${styles.modeBtn} ${mode === 'image' ? styles.modeOn : ''}`}
            aria-pressed={mode === 'image'}
            onClick={() => setMode('image')}
          >
            词 → 图
          </button>
        </div>
        <span className={styles.spacer} />
      </div>

      {mode === 'word' ? (
        /*
         * 两层结构（2026-11-22，见 studio.module.css `.wordBody` 的注释）：
         *   · `.wordBody`    —— 尺寸容器 + 撑满内容区高度，自身不换行；
         *   · `.wordBodyRow` —— 真正的两栏行，单行 flex。
         * 以前两栏直接挂在 `.wordBody` 下且带 `flex-wrap: wrap`，多行 flex 的行高按内容撑，
         * 于是「右边正文越长、左边图像区越高」，参数带和反推按钮被顶出屏幕。
         */
        <div className={styles.wordBody}>
          <div className={styles.wordBodyRow}>
            <ReversePane onUsePrompt={(text, slots) => void usePrompt(text, slots)} />
          </div>
        </div>
      ) : (
        <div className={styles.imageBody}>
          {/* key 变化即重挂：保证每次从反推过来都重读一次草稿 */}
          <ImageGenPanel key={`imagegen-${handoff}`} />
        </div>
      )}
    </div>
  )
}

export { apiPath }
