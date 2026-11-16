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
import { createHttpBackend } from './api.ts'
import { loadStudioMode, saveStudioMode } from '../reverse/persist.ts'
import type { Backend, ReferenceSlotPlan } from './types.ts'
import { PLUGIN_VERSION } from '../shared/version.ts'

/** 宿主健康检查路径。与 `src/index.ts` 的 `API.health` 必须字面一致。 */
const HEALTH_PATH = 'dsh-creative/health'

/** 后端单例。 */
const backend: Backend = createHttpBackend()

/**
 * 解析宿主路由的绝对路径。
 *
 * 锚点必须是 `document.baseURI` 而不是 `location.pathname`：反代挂前缀时
 * 后者会把前缀吃掉，导致 404（与 `api.ts` 的 `apiPath()` 同一套逻辑）。
 */
function apiPath(relative: string): string {
  const trimmed = relative.replace(/^\/+/, '')
  if (typeof document === 'undefined') return `/${trimmed}`
  const base = document.baseURI
  if (typeof base !== 'string' || base === '') return `/${trimmed}`
  try {
    return new URL(trimmed, base).pathname
  } catch {
    return `/${trimmed}`
  }
}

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
   * 插件根节点：**固定定位顶格到自己的槽位区域**（视口高度兜底）。
   *
   * 2026-11-16 老板连报三次「底部被切 / 模型行不见了」，根因不在面板内部：
   * DSH 外壳给这个槽位的容器是**内容高度**，插件根节点的 `height: 100%` 于是退化成 auto，
   * `max-height` 用百分比也救不回来（百分比参照的父级高度同样没有定值）—— 内容一高，
   * 整块面板比窗口还高，超出部分被窗口边缘切掉，里面的 flex / overflow 全部失效。
   *
   * 所以改用**固定定位**：从父槽位量出 left/top/width（这三个值不受父级「高度塌陷」影响，
   * 始终是对的），高度用 `window.innerHeight - top`（可视内高度，任务栏已扣掉）。
   * 这样面板被钉死在自己的槽位里，里面所有 flex / overflow 立刻恢复正常。
   */
  const rootRef = useRef<HTMLDivElement | null>(null)
  /** 实测到的可用高度（临时诊断用，显示在顶栏小字里）。 */
  const [availHeight, setAvailHeight] = useState(0)
  useEffect(() => {
    const apply = (): void => {
      const element = rootRef.current
      if (element === null) return
      const slot = element.parentElement
      const rect = (slot ?? element).getBoundingClientRect()
      const top = Math.round(rect.top)
      const height = Math.max(320, Math.round(window.innerHeight - top))
      element.style.position = 'fixed'
      element.style.left = `${Math.round(rect.left)}px`
      element.style.top = `${top}px`
      element.style.width = `${Math.round(rect.width)}px`
      element.style.height = `${height}px`
      element.style.zIndex = '1'
      setAvailHeight(height)
    }
    apply()
    window.addEventListener('resize', apply)
    // 外壳侧栏折叠 / 切模式也会改变槽位位置与宽度，跟着重算。
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(apply)
    if (observer !== undefined) {
      observer.observe(document.body)
      const parent = rootRef.current?.parentElement
      if (parent !== null && parent !== undefined) observer.observe(parent)
    }
    return () => {
      window.removeEventListener('resize', apply)
      observer?.disconnect()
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
       * 顶栏：标题 · 一句话说明 · 模式切换（2026-11-16 老板截图 ①：模式切换从右上角
       * 挪到「成品图」右边）。理由：那两颗按钮是**整块面板的导航**，不是右侧预览区的
       * 工具栏；与标题排在一起，视线从左到右一条线读完，右上角留白也不再悬着两个控件。
       */}
      <div className={styles.topBar}>
        <span className={styles.title}>图像创作</span>
        <span className={styles.sub}>
          {mode === 'word' ? '参考图 → 六段提示词' : '提示词 → 成品图'}
        </span>
        <div className={styles.modeSeg}>
          <button
            type="button"
            className={`${styles.modeBtn} ${mode === 'word' ? styles.modeOn : ''}`}
            onClick={() => setMode('word')}
          >
            图 → 词
          </button>
          <button
            type="button"
            className={`${styles.modeBtn} ${mode === 'image' ? styles.modeOn : ''}`}
            onClick={() => setMode('image')}
          >
            词 → 图
          </button>
        </div>
        <span className={styles.spacer} />
        {/*
          临时诊断小字（2026-11-16）：连续几轮「改了界面没变化」，无法判断跑的是哪一版、
          量到的可用高度是多少。这行把两个数直接印在界面上 —— 老板截图即可完成核对。
          布局问题确认修好后**必须删掉**（老板不喜欢界面留调试元素）。
        */}
        <span className={styles.buildChip} title="临时诊断：插件版本 · 实测可用高度">
          v{PLUGIN_VERSION} · {availHeight > 0 ? `${availHeight}px` : '测量中'}
        </span>
      </div>

      {mode === 'word' ? (
        <div className={styles.wordBody}>
          <ReversePane onUsePrompt={(text, slots) => void usePrompt(text, slots)} />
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
