/**
 * 生图面板根组件。
 *
 * 它是 `main` 槽位里 `key: "imagegen"` 那一个 cell 的内容 —— 也就是点侧栏
 * 「生图」后主区显示的东西。
 *
 * 状态与生命周期的几条约定：
 *  - **持久状态放模块作用域**（`panelStore`）。`main` 槽位在切换面板时可能卸载
 *    本组件，但用户回到「生图」时提示词、参数、历史都应当还在（与真插件的预期一致）。
 *  - **跨 DSH 重启的只有草稿**（宿主 `draft.json`，见 `src/draft-store.ts`）。
 *    模块作用域撑不过一次重启，而「我上次写了一半的提示词」必须撑过去。
 *  - **进面板的初始态**（2026-10-11 定，2026-10-18 改了第 3 条）：
 *      1. 上一次是**成功生成** → 提示词区是空的；
 *      2. 有一份**没生成过**的草稿（提示词 ≠ 最后一次成功生成用的那句）→ 提示词留着；
 *      3. 图像展示区恢复**最后一次成功生成的那张图**（老板 2026-10-18 拍板）。
 *         起因：点「新会话」再点回「生图」，面板是重新挂载的，舞台按老规则一律为空 ——
 *         老板看到的就是「刚才那张图不见了，非得再生成一次才又能看到图」。
 *         现在判据是草稿里的 `lastImageId`（跨 DSH 重启也活），恢复逻辑见
 *         {@link stageImageIdFor}。
 *         **仍然不认「历史列表里的第一张」** —— 进面板就当头看到一张别人写的、
 *         或者更早的图，正是 2026-10-11 要避免的那件事；这里只认那根明确的引用。
 *  - **点历史记录**（2026-10-11）：提示词与该图的参数搬回工作区、图像上舞台；
 *    **设置区的模型不动** —— 那张图当时的模型与参数在结果行里如实显示。
 *  - **回归历史**：进面板时只看那一根引用，所以「点了一张老图 → 切走 → 回来」会回到
 *    **最后一次成功生成的那张**（不是刚才点开看的那张老图）。这是有意的：老板要的是
 *    「刚才生成的图还在」，而把「随手上翻的一张老图」也记成进面板的落点会让语义变糊。
 *  - **组件卸载 ≠ 取消生成**（2026-11-15 修）：请求与运行态都在 `generate-runner.ts`
 *    （模块作用域）。切会话 / 切模式 / 重新挂载一律不打断，跑完与失败都写 localStorage，
 *    回来时从运行态读到「还在跑 / 回来了 / 上次报什么错」。只有用户点「取消」才 abort
 *    （阶段 4 一次生成可能要 90 秒，取消必须真取消，不能只是不看结果）。
 *  - 未配置时不给生成，但**提示词与参数仍然可编辑** —— 用户可以先写好再配。
 *  - **宿主路由不可用**（宿主半边没加载 / 端口不对）是一种独立状态：这时既不显示
 *    「还没配置」（那是误导），也不静默降级成假数据，而是明说哪里断了。
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createHttpBackend, hasFullDetail, touchedFieldsOf, type DraftTouched } from './api.ts'
import { cancelGenerate, clearGeneratedStage, dismissGenerateError, runnerState, startGenerate, subscribeRunner } from './generate-runner.ts'
import { ArtDefs } from './art.tsx'
import { Composer, GLOBAL_MAX_REFERENCES, isHiddenParam, LEGACY_FIELDS, MAX_REFERENCES_TOTAL_CHARS, prepareReference, referenceLimit, referencesRequired, type ParamState, type Reference } from './Composer.tsx'
import { ConfigModal } from './ConfigModal.tsx'
import { WarnIcon } from './icons.tsx'
import { fieldLabelOf } from './labels.ts'
import { DEFAULT_CONFIG } from './defaults.ts'
import { HistoryMenu, ResultStage } from './ResultStage.tsx'
import { LogViewer } from './LogViewer.tsx'
import { fetchForgePreset, optimizePrompt } from './optimize.ts'
import { type Backend, type GeneratedImage, type ImageParams, type ModelCapabilities, type ModelOption, type PanelConfig, type PanelDraft, type ParameterField, type ReferenceSlotPlan, type RunState } from './types.ts'
import css from './panel.module.css'

/**
 * 后端实现。
 *
 * 阶段 3 起是**真实现**：打宿主 `/dsh-creative/*` 路由（`src/client/api.ts`）。
 * UI 只依赖 `Backend` 接口，所以换实现没有改任何组件代码。
 */
const backend: Backend = createHttpBackend()

/** 两个候选值表取并集（取长的那个，避免「能力接口比列表窄」把选项变少）。 */
function widerOptions(a: string[], b: string[]): string[] {
  return b.length > a.length ? b : a
}

/** 时间戳 → `21:14`（历史图当参考图时的角标名）。 */
function shortTime(ms: number): string {
  const date = new Date(ms)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/**
 * 把字符数说成人话（参考图预算提示用）。
 *
 * 与 `Composer.tsx` 里那个同名 `formatChars()` 口径一致，但**故意不改成导出复用**：
 * 本轮是并行修复，`Composer.tsx` 不在本次写入范围里，为一行格式化函数去动别人的文件
 * 收益不抵冲突风险。以后真要合并成一处，删掉这里、导出那边即可。
 * @param chars - data URL 字符数。
 * @returns 例如 `12.3 MB` / `640 KB`。
 */
function formatChars(chars: number): string {
  const mb = chars / (1024 * 1024)
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.round(chars / 1024)} KB`
}

/**
 * 打一次**幂等的读**，失败就退避重试。
 *
 * 为什么需要它（2026-10-18）：挂载时那几跳是**并行**发出的，而面板完全可能正好落在
 * 「宿主半边还没挂上路由」「上一跳被 abort」这类窗口里。原来的写法是读失败静默吞掉、
 * **永不重试** —— 于是「历史是空的、舞台也是空的」这件事在用户眼里要等到**下一次
 * 成功出图**（那条路径会无条件重读一次历史）才自愈，也就是老板报的那个现象。
 *
 * 只用于读接口（它们幂等，重试没有副作用）；**绝不用于生成** —— 那会变成一次点击
 * 扣两次钱。目前只有挂载时的**历史**这一跳用它：配置读失败会明确显示「宿主路由不可用」，
 * 草稿读失败保持内存状态，两者的失败都已经有看得见的落点，不需要靠重试去遮。
 * @param read - 发起一次读。
 * @param attempts - 总尝试次数（含第一次）。
 * @param delays - 每次失败后的等待毫秒数（比尝试次数少一个）。
 * @returns 第一次成功的结果。
 * @throws 最后一次失败的原因。
 */
async function retryRead<T>(read: () => Promise<T>, attempts = 3, delays: number[] = [350, 900]): Promise<T> {
  let last: unknown
  for (let index = 0; index < attempts; index += 1) {
    try {
      return await read()
    } catch (error) {
      last = error
      if (index < delays.length) await new Promise((resolve) => { setTimeout(resolve, delays[index]) })
    }
  }
  throw last
}

/**
 * 进面板时舞台上该摆哪张图（**纯函数，自检直接测它**）。
 *
 * 输入是「候选的那根引用」（草稿/模块作用域里的 `lastImageId`）与已经拿到的历史列表：
 *  - 候选是空串 → 不给图（第一次用、或者用户点过「清空」）；
 *  - 候选不在历史列表里 → 也不给图。**不硬塞**：id 失效（索引被轮转掉、图被删了）
 *    时宁可给一块空舞台，也不要渲染一个必然裂掉的 `<img>`。
 * @param candidate - 最后一次成功生成的那张图的 id。
 * @param history - 当前已知的历史列表。
 * @returns 该推上舞台的 id；没有就 undefined。
 */
export function stageImageIdFor(candidate: string, history: GeneratedImage[]): string | undefined {
  if (candidate === '') return undefined
  return history.some((item) => item.id === candidate) ? candidate : undefined
}

/**
 * 把当前参数值收敛到候选值里。
 *
 * 为什么必要：面板的默认质量是中文「高」，而 OpenRouter 只认 `auto/low/medium/high`。
 * 如果用户不手动改就点生成，会把「高」原样发上去换回一个 400。选中模型后拿到
 * 真实候选值，就把不合法的那一项换成第一个候选 —— 静默修正，但方向是「变成合法的」。
 * @param current - 当前参数。
 * @param options - 该模型的候选值。
 * @returns 收敛后的参数；没有变化时**返回原对象**（避免无谓的重渲染）。
 */
function snapParams(current: ParamState, options: ModelOption['options']): ParamState {
  const keys: (keyof ParamState)[] = ['aspectRatio', 'resolution', 'count', 'quality']
  let next: ParamState | undefined
  for (const key of keys) {
    const candidates = options[key]
    if (candidates.length === 0) continue
    if (candidates.includes(current[key])) continue
    next = { ...(next ?? current), [key]: candidates[0]! }
  }
  return next ?? current
}

/**
 * 进面板时提示词该显示什么（**纯函数，自检直接测它**）。
 *
 * 规则就是老板拍板的那两条：
 *  - 有一份**没生成过**的草稿（提示词 ≠ 最后一次成功生成用的那句）→ 留着；
 *  - 上次是成功生成（两者相等）、或者压根没有草稿 → 空。
 *
 * 比较用 `trim()`：提示词首尾的换行/空格是手滑，不该被当成「我改了内容」。
 * @param draft - 宿主的草稿、或模块作用域里那份；undefined = 还没有草稿。
 * @returns 提示词框里该显示的内容。
 */
export function promptForEntry(draft: { prompt: string; lastGeneratedPrompt: string } | undefined): string {
  if (draft === undefined) return ''
  const current = draft.prompt.trim()
  if (current === '') return ''
  return current === draft.lastGeneratedPrompt.trim() ? '' : draft.prompt
}

/** 点历史记录后，参数区该变成什么样。 */
export interface HistoryParamApply {
  params: ParamState
  extra: Record<string, string>
  /** 真正写进去的字段（中文标签）。 */
  applied: string[]
  /** 当前模型不认、**没有**写进去的字段（中文标签）。 */
  skipped: string[]
}

/**
 * 把一张历史图的参数算成参数区的落点（**纯函数，自检直接测它**）。
 *
 * 为什么不能直接照搬：那张图可能是**另一个模型**生的，它的取值放到当前模型上未必
 * 合法（A 有 `transparent` 背景、B 的枚举里没有）。硬塞进去的后果是下拉框显示成空、
 * 或者用户以为设上了其实发不出去 —— 所以逐个字段判一道，不合格的不写、如实点名。
 *
 * 没有能力表（OpenAI / Gemini / 自定义协议，或老宿主）时不判合法性：那时界面上的
 * 四项本来就是官方全局枚举，照搬比「一项都不写」有用。
 * @param snapshot - 历史图当时的参数（老记录没有）。
 * @param current - 当前的面板状态与当前模型的参数表。
 * @returns 新的参数取值 + 写入/跳过的字段清单。
 */
export function paramsFromHistory(
  snapshot: ImageParams | undefined,
  current: { params: ParamState; extra: Record<string, string>; parameters: ParameterField[] },
): HistoryParamApply {
  if (snapshot === undefined) {
    return { params: current.params, extra: current.extra, applied: [], skipped: [] }
  }
  const hasTable = current.parameters.length > 0
  const table = new Map(current.parameters.map((field) => [field.name, field]))
  const applied: string[] = []
  const skipped: string[] = []

  const params: ParamState = { ...current.params }
  for (const item of HISTORY_CORE_SLOTS) {
    const value = String(snapshot[item.slot] ?? '')
    if (value === '') continue
    if (hasTable && !fieldAccepts(table.get(item.name), value)) { skipped.push(item.label); continue }
    if (params[item.slot] === value) continue
    params[item.slot] = value
    applied.push(item.label)
  }

  const extra: Record<string, string> = { ...current.extra }
  for (const [name, value] of Object.entries(snapshot.extra)) {
    if (value === '') continue
    // 已下线的字段（压缩 / 流式预览 / 种子）不再搬回来：界面上没有它们的输入口，
    // 写进 `extra` 只会在下次收敛时被清掉，不如不进 —— 免得提示里说「已写入 3 项」
    // 而用户只看到 2 项变化。
    if (isHiddenParam(name)) continue
    if (hasTable && !fieldAccepts(table.get(name), value)) { skipped.push(fieldLabelOf(name)); continue }
    if (extra[name] === value) continue
    extra[name] = value
    applied.push(fieldLabelOf(name))
  }

  return { params, extra, applied, skipped }
}

/**
 * 有专属状态槽的字段名。
 *
 * 这四个走 {@link ParamState}（`GenerateRequest` 的一等字段），其余走 `extra`。
 * 与 `Composer.tsx` 的 `CORE_SLOTS` 是同一份约定 —— 那边管渲染，这边管收敛。
 */
const CORE_FIELD_NAMES = new Set(['aspect_ratio', 'resolution', 'n', 'quality'])

/**
 * 历史记录里的核心四项 → 面板参数槽（点历史图回填参数时用）。
 *
 * 顺序就是结果行里「参数」的显示顺序：比例 / 分辨率 / 张数 / 质量。
 */
const HISTORY_CORE_SLOTS: ReadonlyArray<{ name: string; slot: keyof ParamState; label: string }> = [
  { name: 'aspect_ratio', slot: 'aspectRatio', label: '比例' },
  { name: 'resolution', slot: 'resolution', label: '分辨率' },
  { name: 'n', slot: 'count', label: '张数' },
  { name: 'quality', slot: 'quality', label: '质量' },
]

/**
 * 核心四项的「请求体字段名 → 面板参数槽」反查表。
 *
 * 用途是把「用户动了哪个下拉」翻译成 `touchedFields` 里的键（P2-4）：核心四项走
 * `ParamState`、其余走 `extra`，两种来源必须落到**同一份**字段名口径上，否则
 * 「手改过 比例」这条信息在收敛时找不到对应字段。
 */
const CORE_SLOT_BY_NAME: ReadonlyMap<string, keyof ParamState> = new Map(
  HISTORY_CORE_SLOTS.map((item) => [item.name, item.slot]),
)

/**
 * {@link CORE_SLOT_BY_NAME} 的反向表（参数槽 → 请求体字段名）。
 *
 * `Composer` 的 `onParamChange` 回的是参数槽名（`aspectRatio`），而 `touchedFields`
 * 统一用请求体字段名（`aspect_ratio`）—— 两种来源必须落到同一份口径上，
 * 否则「手改过比例」这条信息在 `snapExtra()` 与配置比对里都查不到。
 */
const CORE_SLOT_NAME_BY_SLOT: ReadonlyMap<keyof ParamState, string> = new Map(
  HISTORY_CORE_SLOTS.map((item) => [item.slot, item.name]),
)

/**
 * 把一个字段值归一成可直接比较的字符串（配置 JSON 的值 ↔ 面板的值）。
 *
 * 两边形状天生不同：配置里是 JSON（`90` / `true` / `"opaque"`），面板上一律是字符串
 * （`'90'` / `'true'` / `'opaque'`）。不归一就永远「不等」，警告会变成常驻噪音。
 * 顺带忽略大小写与首尾空白 —— 配置里写 `Opaque`、面板列出 `opaque`，对上游是同一个值。
 * @param value - 任意一侧的取值。
 * @returns 归一化字符串；`null` / `undefined` → `''`；
 *   **对象 / 数组 → `undefined`**（面板上不可能有等价的取值，不参与比较，
 *   否则 `{"provider":{...}}` 这种请求级配置会对每个模型都冒一条假警告）。
 */
function normalizeFieldValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value.trim().toLowerCase()
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : ''
  if (typeof value === 'boolean') return String(value)
  return undefined
}

/**
 * 面板上某个字段**现在**是什么值（「配置值 vs 面板值」比较的右侧）。
 *
 * 核心四项走 `ParamState`，其余走 `extra` —— 与 `Composer` 的取值来源一一对应，
 * 这样比较的才是「用户眼前看到的那个值」，而不是某个中间态。
 * @param name - 请求体字段名。
 * @param params - 核心四项。
 * @param extra - 模型驱动表单的其余字段。
 * @returns 面板值；没有这一格时 `''`。
 */
function panelFieldValue(name: string, params: ParamState, extra: Record<string, string>): string {
  const slot = CORE_SLOT_BY_NAME.get(name)
  if (slot !== undefined) return params[slot]
  return extra[name] ?? ''
}

/**
 * 配置里那段「额外参数」JSON 中，哪些**面板上看得见**的字段与面板当前值不同（**纯函数**）。
 *
 * A 方案落地后**面板本次提交的字段优先**，配置里同名字段不再生效（宿主会把它记进
 * 响应里的 `ignored`）。用户看不出这件事 —— 他以为在连接配置里写的 `background`
 * 还有用，所以要在生成之前把「配置不生效」摆到台面上。
 *
 * 判据是**值不同才提示**（2026-11-29 改，旧判据只看「配置里有没有这个键」）：
 * 出厂默认配置只含 `provider`，不再有任何面板可见字段，所以默认状态下永远不打扰；
 * 用户真的把 `background` 写成与面板不同的值时才会出现一条。
 *
 * 三条不算冲突的情形：
 *  - 配置里没有这个键 / 值是空串（`''` 不是「用户写了别的值」）；
 *  - 值是对象或数组（`provider` 这类请求级配置，面板上不可能有等价取值）；
 *  - 归一化后与面板值逐字相等（`90` ↔ `'90'`、`true` ↔ `'true'`、大小写差异）。
 * @param extraJson - 配置弹层里那段 JSON 原文。
 * @param fields - 面板上真正渲染的字段（`visibleParameters`，已剔掉下线字段）。
 * @param params - 核心四项的当前取值。
 * @param extra - 其余字段的当前取值。
 * @returns 冲突字段的中文标签（`背景` / `质量` …）；没有冲突时 `[]`。
 */
export function planConfigConflicts(
  extraJson: string,
  fields: ParameterField[],
  params: ParamState,
  extra: Record<string, string>,
): string[] {
  const raw = extraJson.trim()
  if (raw === '' || fields.length === 0) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return []
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return []
  const configured = parsed as Record<string, unknown>
  const out: string[] = []
  for (const field of fields) {
    // 只提醒**面板上看得见**的字段：已下线的（压缩 / 流式）就算配置里写了，
    // 用户也没有对应的输入口可改，提醒只会变成噪音。
    if (!Object.prototype.hasOwnProperty.call(configured, field.name)) continue
    const wanted = normalizeFieldValue(configured[field.name])
    // 空值 / 对象与数组不参与比较（见 normalizeFieldValue 的注释）。
    if (wanted === undefined || wanted === '') continue
    const panelValue = normalizeFieldValue(panelFieldValue(field.name, params, extra)) ?? ''
    /*
     * 2026-12-01 P2-A5：**可留空字段留空 = 没设**，配置值会作为默认生效 —— 这不是冲突。
     * 旧判据把「面板空 vs 配置 2K」算成「配置不生效」，还写着「面板上选的值会原样发出」，
     * 方向正好反了：用户按提示去删配置，等于把自己想要的 2K 删掉。
     */
    if (field.clearable === true && panelValue === '') continue
    if (wanted === panelValue) continue
    out.push(field.label)
  }
  return out
}

/**
 * 当前模型的参数表接受这个取值吗。
 *
 * 用在「点历史图回填参数」上：那张图可能是**另一个模型**生的，它的参数值放到当前
 * 模型上未必合法（比如 A 有 `transparent` 背景、B 的枚举里没有）。硬塞进去的结果
 * 是下拉框显示成空、或者用户以为设上了其实发不出去 —— 所以先判一道，
 * 不合格的**不写入**，并在提示里如实点名。
 * @param field - 当前模型对该字段的规格；undefined = 该模型不声明这个字段。
 * @param value - 历史记录里的取值。
 * @returns 是否可以直接写进参数区。
 */
function fieldAccepts(field: ParameterField | undefined, value: string): boolean {
  if (field === undefined) return false
  if ((field.control === 'select' || field.control === 'count') && (field.values?.length ?? 0) > 0) {
    return field.values!.includes(value)
  }
  if (field.control === 'number') {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return false
    if (field.min !== undefined && parsed < field.min) return false
    if (field.max !== undefined && parsed > field.max) return false
    return true
  }
  return true
}

/**
 * 把「模型驱动表单」里的取值收敛到该模型的合法范围。
 *
 * 切模型时最容易出的错：A 模型给了 `background: transparent`，切到 B 模型后
 * B 的 `background` 枚举里没有 `transparent` —— 不收敛的话界面上会显示一个
 * 该模型不认的值（宿主会在发请求时裁掉它，但用户看到的是「我明明设了」）。
 *
 * 实现上**从新模型的参数表重建**整份 `extra`：新模型不再声明的键自然消失，
 * 也就不会在切回来时冒出一个上次的残留值。
 * @param current - 当前的 extra 取值。
 * @param fields - 新模型的参数表（空数组 = 没有能力表，保持原样）。
 * @param preferred - 配置里给的默认值（目前只有 `output_format`）。
 *   **只在字段还没被用户动过时生效**，且仍要落在该模型的枚举内 ——
 *   否则配置弹层里选的那个格式会因为「字段有自己的默认值」而被无声忽略。
 * @param touched - 用户手改过哪些字段（键 = 请求体字段名，见 {@link DraftTouched}）。
 *   这里就是 P2-4 的判据：**改过 → 面板值优先；没改过 → 配置值优先**
 *   （配置没给值时才退回面板当前值 / 字段默认值）。切模型时不看它 ——
 *   收敛永远按新模型的枚举走，否则会留下一个该模型不认的残留值。
 * @returns 收敛后的 extra；无变化时返回原对象（避免无谓重渲染）。
 */
export function snapExtra(
  current: Record<string, string>,
  fields: ParameterField[],
  preferred: Record<string, string> = {},
  touched: DraftTouched = {},
): Record<string, string> {
  // 没有能力表（OpenAI / Gemini / 自定义协议）：这套收敛无从谈起，别动用户的值。
  if (fields.length === 0) return current
  const next: Record<string, string> = {}
  for (const field of fields) {
    if (CORE_FIELD_NAMES.has(field.name)) continue
    /*
     * 取值优先级（P2-4）：
     *   1. 用户手改过这个字段 → 面板值说了算（配置里的默认值不再参与）；
     *   2. 没改过且配置给了**非空**值 → 配置值（这是「输出格式跟随」的那条）；
     *   3. 否则退回面板当前值，最后才落到字段自己的默认值。
     *
     * 第 2 步必须判「非空」：配置里没选输出格式时 `preferred` 是空串，空串不是
     * 「把格式清掉」的指令（`output_format` 不可留空），拿它顶掉面板值会让下拉框变空。
     */
    const configured = preferred[field.name] ?? ''
    const preferredValue = touched[field.name] === true
      ? current[field.name]
      : configured !== '' ? configured : current[field.name]
    const value = preferredValue ?? field.default
    if (value === '') {
      // 留空 = 不发这个字段，这是合法状态（`seed` / `size` / `output_compression`）。
      // 不可留空的字段（格式 / 背景）由它自己的默认值补上。
      if (!field.clearable && field.default !== '') next[field.name] = field.default
      continue
    }
    if ((field.control === 'select' || field.control === 'count') && (field.values?.length ?? 0) > 0) {
      next[field.name] = field.values!.includes(value) ? value : field.values![0]!
      continue
    }
    if (field.control === 'number') {
      const parsed = Number(value)
      if (!Number.isFinite(parsed)) continue
      const min = field.min ?? Number.NEGATIVE_INFINITY
      const max = field.max ?? Number.POSITIVE_INFINITY
      next[field.name] = String(Math.min(max, Math.max(min, parsed)))
      continue
    }
    next[field.name] = value
  }
  const changed = Object.keys(next).length !== Object.keys(current).length
    || Object.entries(next).some(([name, value]) => current[name] !== value)
  return changed ? next : current
}

/**
 * 从参数表里取出核心四项的候选值（给 {@link snapParams} 用）。
 *
 * 为什么要放到参数表上算：收敛原来只在 `/capabilities` 回来时跑一次，
 * 而**模型列表比能力接口先到** —— 那段窗口里「质量」会显示成中文「高」，
 * 混在一个候选值是 `auto/low/medium/high` 的下拉里（宿主会把它归一化成
 * `high`、再按模型枚举裁一次，所以不会发错，但界面看着不对）。
 * 拿参数表兜一道，模型列表一到就能收敛。
 * @param fields - 该模型的参数表。
 * @param fallback - 列表接口那份候选值（参数表里没有的项用它兜底）。
 * @returns 与 `ModelOption['options']` 同形的候选值表。
 */
function coreOptionsOf(fields: ParameterField[], fallback: ModelOption['options']): ModelOption['options'] {
  const valuesOf = (name: string): string[] => fields.find((field) => field.name === name)?.values ?? []
  const pick = (name: string, other: string[]): string[] => {
    const own = valuesOf(name)
    return own.length > 0 ? own : other
  }
  return {
    aspectRatio: pick('aspect_ratio', fallback.aspectRatio),
    resolution: pick('resolution', fallback.resolution),
    count: pick('n', fallback.count),
    quality: pick('quality', fallback.quality),
    outputFormat: fallback.outputFormat,
  }
}

/** 跨面板卸载保留的状态（**撑不过 DSH 重启**，跨重启的那份在宿主 `draft.json`）。 */
interface PanelStore {
  prompt: string
  /** 最后一次**成功生成**用的提示词（判「草稿是不是没生成过」用）。 */
  lastGeneratedPrompt: string
  params: ParamState
  /**
   * 模型驱动表单里「非核心四项」的取值（键 = 请求体字段名）。
   *
   * 它的键集合随所选模型变 —— 切模型时由 `snapExtra()` 重建。
   */
  extra: Record<string, string>
  references: Reference[]
  /**
   * 反推交接过来的参考图角色标签（需求 FR-7.3）。
   *
   * 与 `references` 一起放在模块作用域：切模式会让面板卸载重挂，标签不能跟着丢；
   * 用户手动改参考图时标签不动（它描述的是提示词要什么，不是槽里现在有什么）。
   */
  referenceSlots: ReferenceSlotPlan[]
  history: GeneratedImage[]
  /**
   * 最后一次**成功生成**的那张图的 id（`''` = 还没有 / 已清空）。
   *
   * 它是「切走再回来时舞台摆哪张」的**内存里那一份**。磁盘上的那份在宿主 `draft.json`
   * （字段同名），两者分工：内存这份撑住同一次运行里的重新挂载，磁盘那份撑住重启 ——
   * 出图后 400 ms 的防抖窗口里可能还没来得及落盘，所以**内存优先**。
   */
  lastImageId: string
  config: PanelConfig | undefined
  models: ModelOption[]
  /**
   * 用户手改过哪些字段（键 = 请求体字段名；P2-4）。
   *
   * 与 `extra` 一起放模块作用域：切模式会让面板卸载重挂，而「这个字段是我自己选的、
   * 别再让配置值盖回来」这件事必须在重新挂载后仍然成立 —— 否则用户改过的输出格式
   * 会在切走再回来时被配置值悄悄顶掉，看起来像设置不生效。
   */
  touchedFields: DraftTouched
}

const panelStore: PanelStore = {
  /**
   * 提示词**默认是空的**。
   *
   * 这里原来写着一句演示用的「戴耳机的柴犬」，于是每次重启 DSH 进面板都会看到一句
   * 自己没写过的话 —— 与「上次生成成功就给我一块空面板」直接冲突。面板的初始态由
   * 草稿决定（见文件头），不再有硬编码的示例文案。
   */
  prompt: '',
  lastGeneratedPrompt: '',
  params: { aspectRatio: '16:9', resolution: '1K', count: '1', quality: '高' },
  extra: {},
  references: [],
  referenceSlots: [],
  history: [],
  // 空 = 还没有成功生成过（或用户清空过）。舞台恢复的候选就是它。
  lastImageId: '',
  // 用默认配置打底，而不是留 undefined。
  // 否则首帧（配置还没从宿主回来那几十毫秒）页头会闪一下「模型 未选择」。
  // 默认配置的 hasKey 是 false，所以这一帧仍然按「未配置」渲染 ——
  // 行为不变，只是不再闪。**它只是首帧占位**：宿主配置一回来就会被接管
  // （见下面的挂载 effect；别把这里改成「有值就不覆盖」，那会让存好的配置永远读不进来）。
  config: { ...DEFAULT_CONFIG },
  models: [],
  touchedFields: {},
}

/**
 * 「清空历史」发生在什么时候（毫秒时间戳；`0` = 没清过）。
 *
 * 为什么需要它（P3-6）：「清空」是**只影响界面**的操作（不删磁盘），所以历史列表
 * 迟早会从宿主再读回来 —— 读回来那一刻，用户刚清掉的那批图会整批复活，看起来像
 * 「清空根本没生效」。留一个时间戳当阈值：`createdAt <= clearedAt` 的条目永不进内存
 * 列表；清空之后生成的新图（`createdAt > clearedAt`）照常出现。
 *
 * 放模块作用域：清空后切走再回来，面板是重新挂载的，组件内 state 撑不住这条信息。
 */
let clearedAt = 0

/**
 * 按一个时间阈值过滤掉「清空前就已经存在」的历史条目（纯函数）。
 * @param list - 历史列表（宿主读回来的 / 模块作用域里那份）。
 * @param since - 清空发生的毫秒时间戳；`0` = 没清过（原样返回）。
 * @returns 过滤后的列表；没有变化时**返回原数组**（避免无谓重渲染）。
 */
export function filterClearedBefore(list: GeneratedImage[], since: number): GeneratedImage[] {
  if (since === 0) return list
  const kept = list.filter((item) => item.createdAt > since)
  return kept.length === list.length ? list : kept
}

/**
 * 按 {@link clearedAt} 过滤掉「清空前就已经存在」的历史条目。
 * @param list - 从宿主读回来的历史（或模块作用域里那份）。
 * @returns 界面上该看见的列表；没有变化时**返回原数组**（避免无谓重渲染）。
 */
function afterClear(list: GeneratedImage[]): GeneratedImage[] {
  return filterClearedBefore(list, clearedAt)
}

/**
 * 「点开过的那张图的完整字段」最多缓存几条（LRU，见 `rememberDetail`）。
 * 20 的依据：「来回翻看」一轮不会超过两屏缩略图（每屏 76×76 约 9–10 张）。
 */
const DETAIL_CACHE_LIMIT = 20

/**
 * 手填了模型 id、但列表里没有它时用的最小模型对象（P2-5）。
 *
 * 旧写法是 `find(...) ?? models[0]`：只要配置里的模型不在候选里（手填的 id、
 * 自定义协议、目录还没拉回来），面板就**假装选中的是列表第一个** —— 页头与参数表
 * 全按 A 渲染，而 `generate()` 发的是 `config.model`（B），属于「界面显示 A、请求发 B」。
 *
 * 现在退回一个只含 id 的最小对象，参数表 / 参考图上限 / 候选值一律走「没有能力表」
 * 的保守路径（`Composer` 展示固定四项，`referenceLimit()` 用全局默认上限）。
 * @param id - 手填的模型 id。
 * @returns 只带 id 的最小模型。
 */
export function bareModel(id: string): ModelOption {
  return {
    id,
    caps: [],
    price: '',
    supportsReferences: false,
    references: { min: 0, max: 0 },
    options: { aspectRatio: [], resolution: [], count: [], quality: [], outputFormat: [] },
    parameters: [],
    supportsStreaming: false,
  }
}

/** 运行态 → 已跑秒数（非 running 一律 0）。切回来时秒表接着数，不从 0 重来。 */
function runningElapsedSec(run: RunState): number {
  return run.kind === 'running' ? Math.max(0, Math.round((Date.now() - run.startedAt) / 1000)) : 0
}

/**
 * 轻提示。错误提示停留更久（见下面那个定时器）。
 *
 * 位置：2026-10-18 起显示在**「历史记录 · 最近 N 张」右边**（原来是浮在面板底部
 * 的一块 toast），所以这里只是数据，渲染在 `ResultStage` 的历史行里。
 */
interface Toast {
  text: string
  kind: 'ok' | 'err'
}

/** 生图面板。 */
export function ImageGenPanel(): React.JSX.Element {
  const [prompt, setPrompt] = useState(() => promptForEntry(panelStore))
  const [lastGeneratedPrompt, setLastGeneratedPrompt] = useState(panelStore.lastGeneratedPrompt)
  const [params, setParams] = useState(panelStore.params)
  const [extra, setExtra] = useState(panelStore.extra)
  const [references, setReferences] = useState<Reference[]>(panelStore.references)
  /** 参考图角色标签（反推交接过来才有；见 panelStore.referenceSlots 的注释）。 */
  const [referenceSlots, setReferenceSlots] = useState<ReferenceSlotPlan[]>(panelStore.referenceSlots)
  const [history, setHistory] = useState<GeneratedImage[]>(panelStore.history)
  /**
   * 「最后一次成功生成的那张图」的 id（舞台恢复的候选，见 {@link stageImageIdFor}）。
   *
   * 初始值取模块作用域里那份：同一次运行里切走再回来时，它是最新的（比磁盘新）。
   */
  const [lastImageId, setLastImageId] = useState(panelStore.lastImageId)
  /**
   * 舞台上展示的那张。
   *
   * 初始值 = **最后一次成功生成的那张**（老板 2026-10-18 拍板）：
   * 切到会话/新建会话会把面板卸载，回到「生图」是重新挂载 —— 这时舞台上应当还是
   * 刚才那张图，而不是一块空面板。
   *
   * 首帧就能拿到它靠两件事同时成立：模块作用域里的 `lastImageId` 与 `history` 都在
   * （`stageImageIdFor()` 只在候选确实在列表里时才给图）。所以「切走再回来」不会
   * 先闪一下「还没有图片」再蹦出图；磁盘那份（草稿里的 `lastImageId`）是重启后的兜底。
   *
   * 提示词的初始值则走 {@link promptForEntry}（同样的思路），宿主草稿回来后还会再判一次。
   */
  const [previewId, setPreviewId] = useState<string | undefined>(
    () => stageImageIdFor(panelStore.lastImageId, panelStore.history),
  )
  /** 点开历史图后取回的完整字段（提示词 / 参数 / 落盘路径），按 id 覆盖精简列表项。 */
  const [detailOverrides, setDetailOverrides] = useState<Record<string, GeneratedImage>>({})
  /**
   * 覆盖表上限：只留**最近装载过**的 20 张（LRU）。
   *
   * 原来上限是 64 且按「最早插入」删（OCR 评审 M4 的遗留），两个问题一起修：
   *  1. 20 张就够「来回翻看」的实际用法 —— 每张带提示词与参数，几 KB 起，几百张时
   *     这份内存是纯浪费（老板 2026-11-29 性能项）；
   *  2. 「最早插入」不是「最久没用」：反复看同一张老图，它仍会被当成最旧的丢掉，
   *     下次点开又要多跑一次 `/image-detail`。这里每次装载都**先删后插**，让键序
   *     等于「最近一次装载」的顺序，超出就丢队首（= 最久没装载的那张）。
   *
   * 读取（渲染舞台）不写 state：在渲染期 setState 会触发额外一轮渲染，而
   * 「最近装载」已经足够近似「最近使用」（看某张图必然先装载过它）。
   */
  const rememberDetail = useCallback((current: Record<string, GeneratedImage>, detail: GeneratedImage): Record<string, GeneratedImage> => {
    const next: Record<string, GeneratedImage> = { ...current }
    delete next[detail.id]
    next[detail.id] = detail
    const ids = Object.keys(next)
    for (let index = 0; index < ids.length - DETAIL_CACHE_LIMIT; index += 1) delete next[ids[index]!]
    return next
  }, [])
  /**
   * `previewId` 的镜像 ref。
   *
   * 点历史图是异步取详情，回来时可能用户已经点了另一张 —— 必须拿「当前」预览 id
   * 比对，而闭包里只有旧 state（OCR 评审 H2：连点会让提示词与预览错配）。
   */
  const previewIdRef = useRef<string | undefined>(previewId)
  useEffect(() => { previewIdRef.current = previewId }, [previewId])
  const [config, setConfig] = useState<PanelConfig | undefined>(panelStore.config)
  const [models, setModels] = useState<ModelOption[]>(panelStore.models)
  /**
   * 生图运行态：来自模块作用域的执行体（`generate-runner.ts`），**不是**本组件的 state。
   *
   * 2026-11-15 改造的全部理由都在这一行：面板卸载（切会话 / 切模式）后 request 仍在跑、
   * 状态仍在执行体里；重新挂载时读到的就是真实状态 —— 还在跑就接着显示进度，
   * 回来了就把那张图摆上舞台，失败了就还留着报错原文。
   *
   * 第三个参数是 SSR 快照（`render-check` 用 `renderToStaticMarkup` 直接渲染首帧）：
   * 服务端没有订阅，读当前值即可，否则 React 会因为没有 getServerSnapshot 而抛错。
   */
  const run = useSyncExternalStore(subscribeRunner, runnerState, runnerState)
  const [configOpen, setConfigOpen] = useState(false)
  /**
   * 配置弹层里的保存失败原因（2026-12-01 P1-1）。
   *
   * 必须走 props 画进弹层：`notify` 渲染在历史行，被 `.overlay`（z-index 50）整片盖住 ——
   * 用户在弹层里点「保存」，屏幕上什么都不会发生，然后带着旧配置去生成。
   * 上一版（0.5.0）加了 `ConfigModal.error` 通道却没有任何调用方传它，这条是补上接线。
   */
  const [configError, setConfigError] = useState<string | undefined>(undefined)
  const [pulling, setPulling] = useState(false)
  /** 阶段计时（秒）。初值按运行态的 `startedAt` 反推 —— 切回来时秒表不从 0 重数。 */
  const [elapsedSec, setElapsedSec] = useState(() => runningElapsedSec(run))
  const [toast, setToast] = useState<Toast | undefined>(undefined)
  /** 宿主路由不可用时的原因（不是「未配置」）。 */
  const [hostError, setHostError] = useState<string | undefined>(undefined)
  /** 出错时点「查看日志」打开的宿主日志抽屉。 */
  const [logOpen, setLogOpen] = useState(false)
  /** 历史图的右键菜单（含鼠标视口坐标）。 */
  const [historyMenu, setHistoryMenu] = useState<{ image: GeneratedImage; x: number; y: number } | undefined>(undefined)
  /** 菜单触发的动作正在跑（取图/保存中）——期间禁用菜单项，避免连点。 */
  const [menuBusy, setMenuBusy] = useState(false)
  /** 正在用 prompt-forge 优化提示词。 */
  const [optimizing, setOptimizing] = useState(false)
  /** 优化前的草稿（有值就显示「撤销」）。点历史图覆盖草稿时也会用它。 */
  const [undoPrompt, setUndoPrompt] = useState<string | undefined>(undefined)
  /** 在飞的优化请求（换面板/卸载时中止）。 */
  const optimizeAbort = useRef<AbortController | null>(null)

  /**
   * 草稿已经读回来了吗。
   *
   * 在它变成 true 之前**绝不回写草稿** —— 否则首帧那份空提示词会先把磁盘上
   * 真正的草稿覆盖掉，然后「上次写的东西」就永远回不来了。
   */
  const draftReady = useRef(false)

  /**
   * 防抖窗口里还没落盘的那份草稿。
   *
   * 存在的意义是卸载时能补一刀：用户敲完最后一个字就切走，那 400 ms 的定时器
   * 被清掉，改动就丢了 —— 这里留一份，卸载时补发一次。
   */
  const pendingDraft = useRef<PanelDraft | undefined>(undefined)

  /**
   * 用户在草稿回来**之前**就动过面板了吗。
   *
   * 挂载时三件事并行读（配置 / 历史 / 草稿），`applyDraft` 要等三件都落地才跑 ——
   * 这段时间里用户完全可能已经开始打字（尤其是一次 Ctrl+V 粘贴）。那种情况下
   * 铺草稿会把刚敲的内容**覆盖掉**，所以一旦动过，就只认用户手上的状态。
   */
  const touchedBeforeDraft = useRef(false)

  /**
   * 因「用户抢先动手」而**暂缓消费**的导入参考图。
   *
   * 它们必须原样带进每一次草稿回写：防抖那份草稿是**按面板状态重建**的（不含
   * `pendingReferences`），不带着就等于把待生效字段静默抹掉 —— 导入方收到 200、
   * 面板却永远收不到那批图。下次挂载会再消费一次。
   */
  const deferredImport = useRef<string[]>([])

  /** 记一笔「用户动过面板」。草稿已经回来之后再动就没有这层顾虑了。 */
  const markTouched = useCallback((): void => {
    if (!draftReady.current) touchedBeforeDraft.current = true
  }, [])

  /**
   * 用户手改过哪些字段（P2-4）。
   *
   * 用 ref 而不是 state：它**不渲染**任何东西，只改下一次 `snapExtra()` 的取值策略。
   * 放进 state 会让「改个下拉」多出一轮渲染，而且收敛 effect 的依赖里还得带上它
   * （它本身就是那个 effect 的输入之一，容易绕成死循环）。
   *
   * 初值取模块作用域那份：切走再回来时「我改过输出格式」必须还在。
   */
  const touchedFields = useRef<DraftTouched>({ ...panelStore.touchedFields })

  /**
   * 记下「这个字段是用户自己选的」。
   *
   * 只记不下结论：真正的判据在 `snapExtra()` 里 —— 改过 → 面板值优先；没改过 →
   * 配置值优先。核心四项（比例/分辨率/张数/质量）与 `extra` 里的字段用**同一份**
   * 字段名口径（请求体字段名），否则「改过比例」这条信息在收敛时对不上号。
   * @param name - 请求体字段名，如 `output_format`。
   */
  const markFieldTouched = useCallback((name: string): void => {
    if (name === '') return
    if (touchedFields.current[name] === true) return
    touchedFields.current = { ...touchedFields.current, [name]: true }
    panelStore.touchedFields = touchedFields.current
  }, [])

  /**
   * 「参数表变了就收敛一次」的额外触发计数。
   *
   * 草稿是异步回来的，可能在模型参数表**已经到位之后**才铺进面板 —— 那时
   * 收敛 effect 的依赖（参数表 / 模型）都没变，不会再跑一次，草稿里那些
   * 当前模型不认的取值就会一直挂在界面上。铺草稿时把计数加一，让它补跑。
   */
  const [snapEpoch, setSnapEpoch] = useState(0)

  /** 轻提示。 */
  const notify = useCallback((text: string, kind: Toast['kind'] = 'ok'): void => {
    setToast({ text, kind })
  }, [])

  /**
   * 从宿主重读历史。
   *
   * 出图后一定要重读一次：`n > 1` 时宿主把每张都落盘并进了索引，而 `generate()`
   * 只拿到第一张 —— 不重读的话，另外几张要等下次进面板才看得到。
   * 顺带也把宿主的 `autoSavedPath`（自动另存到工作区的那份）带回来。
   */
  const refreshHistory = useCallback(async (): Promise<void> => {
    try {
      const list = await backend.listHistory()
      // P3-6：清空过的历史不许因为「又读了一次宿主」而复活（见 afterClear 的注释）。
      // 清空之后生成的新图 createdAt 更大，照常进列表。
      setHistory(afterClear(list))
    } catch {
      // 读不到就保持现状：下一次生成或下次进面板会再试。
    }
  }, [])

  // 回写模块作用域，让面板在切换后回来还能接上（跨 DSH 重启的那份在宿主草稿里）。
  useEffect(() => { panelStore.prompt = prompt }, [prompt])
  useEffect(() => { panelStore.lastGeneratedPrompt = lastGeneratedPrompt }, [lastGeneratedPrompt])
  useEffect(() => { panelStore.params = params }, [params])
  useEffect(() => { panelStore.extra = extra }, [extra])
  useEffect(() => { panelStore.references = references }, [references])
  useEffect(() => { panelStore.referenceSlots = referenceSlots }, [referenceSlots])
  useEffect(() => { panelStore.history = history }, [history])
  useEffect(() => { panelStore.lastImageId = lastImageId }, [lastImageId])
  useEffect(() => { panelStore.config = config }, [config])
  useEffect(() => { panelStore.models = models }, [models])

  /**
   * 把读回来的草稿铺进面板。
   *
   * 规则集中在这一个函数里（对应文件头那三条）：
   *  - 提示词**只在「与最后一次成功生成用的那句不同」时才留下** —— 那正是
   *    「我写了、还没生成」；相等就意味着上次已经生成过了，给一块空面板。
   *  - 参数永远跟着草稿走：草稿就是「工作区最后一次的样子」。
   *  - `undefined` = 宿主明确回答「还没有草稿」（首次使用）。**读失败不算**
   *    —— 那种情况调用方直接跳过，保持内存里的状态不动，绝不能把用户手上的
   *    提示词当成「磁盘上没有」清掉。
   *
   * 另外它还负责**舞台恢复的候选**（`lastImageId`）：这一条**与用户有没有抢在草稿
   * 之前动过手无关** —— 打字不影响「刚才那张图是哪张」，所以放在最前面、三个分支都吃。
   * @param draft - 宿主回的草稿。
   */
  const applyDraft = useCallback((draft: PanelDraft | undefined): void => {
    // 只在内存里没有候选时才认磁盘那份：刚出图就切走时，磁盘上的草稿可能还在
    // 400 ms 防抖窗口里（甚至没写成功），而模块作用域里那份一定是最新的。
    if (panelStore.lastImageId === '') setLastImageId(draft?.lastImageId ?? '')
    // 用户抢在草稿之前动过手 → 只记「最后一次成功生成用的那句」（那是判据），
    // 提示词与参数一概不覆盖：他手上的东西比磁盘上那份新。
    if (touchedBeforeDraft.current) {
      setLastGeneratedPrompt(draft?.lastGeneratedPrompt ?? '')
      return
    }
    if (draft === undefined) {
      setLastGeneratedPrompt('')
      setPrompt('')
      setReferenceSlots([])
      return
    }
    setLastGeneratedPrompt(draft.lastGeneratedPrompt)
    setParams(draft.params)
    setExtra(draft.extra)
    setPrompt(promptForEntry(draft))
    /*
     * P2-4：草稿里那批「手改过的字段」一并接回来。
     *
     * **取并集而不是覆盖**：旧草稿没有这个键 → `touchedFieldsOf()` 给 `{}`（= 一个都
     * 没改过）；而宿主的 `coercePanelDraft()` 目前是按字段白名单重建草稿的，这个键
     * 还不会落盘。若直接覆盖，就会出现「刚改完输出格式 → 切走 → 回来」时内存里那条
     * 「我改过」被一次空草稿抹掉，配置值又把用户的选择顶回去（正是 P2-4 要修的现象）。
     * 并集是单调的：字段一旦被标记，本次会话内就不会被取消标记 —— 与本模块「用户
     * 手改过就是改过」的语义一致。
     */
    touchedFields.current = { ...touchedFieldsOf(draft), ...touchedFields.current }
    panelStore.touchedFields = touchedFields.current
    // 参考图角色标签：草稿里有就用它（反推交接过来的），没有就清掉 —— 老草稿不该继续
    // 沿用上一次的标签，否则「提示词要 2 张、标签还是上一轮的 3 张」比没标签更误导。
    setReferenceSlots(draft.referenceSlots ?? [])
    // 草稿里的取值可能来自另一个模型 —— 让收敛 effect 补跑一次（见 snapEpoch）。
    // 它也是「刚接回来的 touchedFields」生效的触发点。
    setSnapEpoch((epoch) => epoch + 1)
  }, [])

  /**
   * 消费「外部导入」留下的参考图（`pendingReferences`）。
   *
   * 背景：另一个插件（反推工作台）用 `POST /dsh-creative/import` 把提示词 + 参考图
   * 递进草稿；面板只在**挂载时**读一次草稿，所以参考图必须在这一跳搬进内存。
   *
   * 三条纪律：
   *  1. **一次性**：搬完立刻回写一份 `pendingReferences: []`，否则下次挂载会把同一批图
   *     再注一遍（用户会看到自己删掉的参考图又回来了）。
   *  2. **不抢用户的手**：他在草稿回来之前已经动过（`touchedBeforeDraft`）就整段跳过，
   *     待生效字段留在磁盘上 —— 下次挂载再消费，总比覆盖掉他正在写的东西好。
   *  3. **提示词照常显示**：宿主要求 `lastGeneratedPrompt ≠ prompt`（见 `IMPORT-API.md`），
   *     所以 `applyDraft` 的 `promptForEntry()` 本来就会留着；这里再显式写一次是兜底 ——
   *     万一调用方把两者传成相同值，「刚导进来的提示词被显示成空框」是最难解释的失败。
   * @param draft - 宿主回的草稿。
   */
  const applyPendingImport = useCallback((draft: PanelDraft | undefined): void => {
    const pending = draft?.pendingReferences ?? []
    if (draft === undefined || pending.length === 0) return
    if (touchedBeforeDraft.current) {
      // 用户已经在打字：提示词/参数一概不覆盖，但待生效参考图**不能因此丢掉** ——
      // 记下来让防抖回写原样带着，下次挂载再消费（摸掉的后果是导入方以为送达了、面板永远收不到）。
      deferredImport.current = pending
      return
    }
    deferredImport.current = []

    // 上限按网关硬限裁：导入是唯一能绕过界面 `referenceLimit` 的入口，
    // 多出来的张数上游会整单拒绝（`input_references.maxItems: 16`）。
    const imported: Reference[] = pending.slice(0, GLOBAL_MAX_REFERENCES).map((dataUrl, index) => ({
      id: `import-${Date.now().toString(36)}-${index}`,
      name: `导入参考图 ${index + 1}`,
      dataUrl,
    }))
    setReferences(imported)
    // 角色标签跟着导入一起消费（需求 FR-9.2）；随后回写草稿时清空。
    setReferenceSlots(draft.referenceSlots ?? [])
    setPrompt(draft.prompt)

    // 回写「已消费」的草稿。**不能**等 400 ms 防抖：它的依赖里没有 references，
    // 导入这批图如果不改提示词/参数，防抖根本不会触发，待生效字段就会一直留着。
    void backend.saveDraft({ ...draft, pendingReferences: [], referenceSlots: [] })
  }, [])

  // 首次挂载：读配置、历史与草稿。
  //
  // 刻意**不用** loading 门挡住首帧：配置还没回来时按「未配置」渲染完整骨架，
  // 用户看到的是稳定的版面而不是闪一下的空白。宿主配置一回来就直接接管 ——
  // 它是权威（磁盘文件），面板不跟它讨价还价。
  //
  // 三件事用 `Promise.allSettled` 而不是 `Promise.all`：草稿读不到（宿主还是旧构建、
  // 路由 404）不该让配置也判失败 —— 那是三个互不相干的接口。
  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    void (async () => {
      const [configOutcome, historyOutcome, draftOutcome] = await Promise.allSettled([
        backend.loadConfig(controller.signal),
        // 历史这一跳要**能重试**：它失败原来是静默吞掉且永不重试，于是「面板回来
        // 是空的」只能等下一次成功出图才自愈（见 retryRead 的注释）。
        retryRead(() => backend.listHistory(controller.signal)),
        backend.loadDraft(controller.signal),
      ])
      if (!alive) return

      if (configOutcome.status === 'fulfilled') {
        setConfig(configOutcome.value)
        setHostError(undefined)
      } else {
        setHostError(configOutcome.reason instanceof Error ? configOutcome.reason.message : String(configOutcome.reason))
      }

      // 历史：**无条件**灌一次。模块作用域那份只用来撑住首帧，不能拿它当真相 ——
      // 索引是宿主的磁盘文件，别的实例/上一轮都可能改过它（原来那句「模块缓存非空
      // 就不读宿主」会让「回来时看到的是旧列表」变成一个查不出的怪事）。
      // 读失败时保持现状：模块作用域那份还在，不会把已经画出来的缩略图抹掉。
      // P3-6：清空过的话，这里读回来的旧条目要先按时间戳滤掉，否则「清空」会在
      // 切走再回来时被这一跳整批推翻。
      if (historyOutcome.status === 'fulfilled') setHistory(afterClear(historyOutcome.value))

      // 草稿：读成功才动面板状态；读失败保持现状（见 applyDraft 的注释）。
      if (draftOutcome.status === 'fulfilled') {
        applyDraft(draftOutcome.value)
        // 紧接着消费「外部导入」的参考图（提示词已在 applyDraft 里铺好，这里兜底再写一次）。
        applyPendingImport(draftOutcome.value)
      }
      draftReady.current = true
    })()
    return () => {
      alive = false
      controller.abort()
    }
  }, [applyDraft, applyPendingImport])

  // 草稿自动落盘（防抖 400 ms）。**读完之前绝不回写**，理由见 draftReady 的注释。
  useEffect(() => {
    if (!draftReady.current) return undefined
    pendingDraft.current = {
      prompt, params, extra, lastGeneratedPrompt, lastImageId, updatedAt: 0,
      // 暂缓消费的导入参考图要原样带着（理由见 deferredImport 的注释）。
      ...deferredImport.current.length === 0 ? {} : { pendingReferences: deferredImport.current },
      // P2-4：「手改过哪些字段」随草稿一起落盘。类型上走断言是因为 `touchedFields`
      // 还没进 `types.ts` 的 `PanelDraft`（本轮别的写入方在改那边），而宿主的
      // `coercePanelDraft()` 是按字段白名单重建的 —— 它不会把这个键当成错误拒收，
      // 只是**当前也不落盘**：所以跨 DSH 重启这条信息会退化成「都没改过」
      // （= 配置值生效），同一次会话内的切走再回来则靠 `panelStore` 保住。
      ...Object.keys(touchedFields.current).length === 0
        ? {}
        : { touchedFields: touchedFields.current },
    } as PanelDraft
    const timer = window.setTimeout(() => {
      const draft = pendingDraft.current
      pendingDraft.current = undefined
      if (draft !== undefined) void backend.saveDraft(draft)
    }, 400)
    return () => { window.clearTimeout(timer) }
  }, [prompt, params, extra, lastGeneratedPrompt, lastImageId])

  // 卸载时把防抖窗口里那一份补上：敲完最后一个字就切走/关窗，改动不该丢。
  useEffect(() => () => {
    const draft = pendingDraft.current
    pendingDraft.current = undefined
    if (draft !== undefined) void backend.saveDraft(draft)
  }, [])

  // 卸载**不再** abort 在飞生成（2026-11-15）：请求与状态都在 `generate-runner.ts`，
  // 切会话 / 切模式只是卸载界面，不该让一次已经计费的生成白跑。只有「取消」会 abort。

  /**
   * 执行体完成一次生成 → 把结果搬进面板状态。
   *
   * 为什么不是 `generate()` 里直接 setState：执行体的寿命**长于本组件** —— 结果可能
   * 是在面板卸载期间回来的。挂载时这个 effect 的第一跑就会把「已经完成、还没人接」
   * 的那张图补上，所以切回来看到的是图，而不是一块空舞台。
   *
   * 按 `image.id` 去重：重挂载与宿主历史读回都可能带同一张图，重复合并会让历史里
   * 出现两个同样的条目。
   */
  const appliedRunImage = useRef('')
  useEffect(() => {
    if (run.kind !== 'done') return
    const image = run.image
    if (appliedRunImage.current === image.id) return
    appliedRunImage.current = image.id
    // 同步写一份模块作用域：`applyDraft` 异步回来时用它判断「内存那份比磁盘新」。
    panelStore.lastImageId = image.id
    panelStore.lastGeneratedPrompt = image.prompt
    const alreadyKnown = panelStore.history.some((item) => item.id === image.id)
    setHistory((current) => current.some((item) => item.id === image.id) ? current : [image, ...current])
    setPreviewId(image.id)
    setLastImageId(image.id)
    /**
     * 用 `image.prompt`（那次生成真正的提示词），不是输入框现在的值 ——
     * 生成途中用户可能已经改了草稿，拿当前值会把它错记成「上次成功生成用的那句」。
     */
    setLastGeneratedPrompt(image.prompt)
    if (!alreadyKnown && image.count !== undefined && image.count > 1) {
      notify(`已生成 ${image.count} 张，全部已保存（下方历史里可逐张查看）`)
    }
    // 重读一次历史：把 n>1 的其余几张、以及宿主的 autoSavedPath 一并带回来。
    void refreshHistory()
  }, [run, notify, refreshHistory])

  // 生成中每秒刷新计时。
  useEffect(() => {
    if (run.kind !== 'running') return undefined
    const timer = window.setInterval(() => {
      setElapsedSec(Math.max(0, Math.round((Date.now() - run.startedAt) / 1000)))
    }, 1000)
    return () => { window.clearInterval(timer) }
  }, [run])

  // 轻提示自动消失：报错留 6 秒（用户要读完那句原始报错），成功留 1.8 秒。
  useEffect(() => {
    if (toast === undefined) return undefined
    const timer = window.setTimeout(() => { setToast(undefined) }, toast.kind === 'err' ? 6000 : 1800)
    return () => { window.clearTimeout(timer) }
  }, [toast])

  /**
   * 当前选中的模型：列表里那份 → 手填 id 的最小对象 → 列表第一个（还没选过模型时）。
   *
   * 三档顺序是刻意的：**用户填的 id 永远压过「列表第一个」**，只有配置里根本没有
   * 模型（首次使用 / 还没拉目录）才拿列表第一个当展示对象。
   */
  const model = useMemo(() => {
    const id = config?.model ?? ''
    const found = models.find((item) => item.id === id)
    if (found !== undefined) return found
    if (id !== '') return bareModel(id)
    return models[0]
  }, [models, config?.model])

  /**
   * 所选模型的权威能力（`/capabilities`）；拉不到时 undefined，界面退回保守行为。
   *
   * **必须带着它的 model id 一起存。** 只存能力对象会有一个很难查的 bug：
   * 用户切模型的瞬间，新模型的请求还在飞、旧的能力对象还在 state 里，
   * 参数行会短暂地按**上一个模型**渲染 —— 甚至连参考图上限都用错的那个。
   * 带上 id 之后，能力对象只在「它所属的模型 == 当前选中的模型」时才算数。
   */
  const [capsState, setCapsState] = useState<{ id: string; caps: ModelCapabilities } | undefined>(undefined)
  const modelCaps = capsState !== undefined && capsState.id === config?.model ? capsState.caps : undefined

  /**
   * 界面上要渲染的参数表。
   *
   * 能力接口的（endpoint 级并集）优先；还没回来时用模型列表里那份（模型级），
   * 两者都没有就是空数组 —— 那时 `Composer` 退回固定的四项。
   */
  const parameters: ParameterField[] = useMemo(
    () => ((modelCaps?.parameters?.length ?? 0) > 0 ? modelCaps!.parameters : (model?.parameters ?? [])),
    [modelCaps, model],
  )

  /**
   * 真正会渲染、会发送的参数表：剔掉已下线的字段（见 `HIDDEN_PARAM_NAMES`）。
   *
   * 为什么要在这一层也过滤：`snapExtra()` 是按字段表**重建**整份 `extra` 的 ——
   * 字段表里还留着 `stream` / `output_compression`，它们就会被写回 `extra` 并随请求
   * 发出去，出现「界面上没有这一格，请求里却带着它」；草稿里上一版留下的
   * `stream:"false"` 也会一直活下来。界面隐藏与请求不发必须是同一份名单。
   */
  const visibleParameters: ParameterField[] = useMemo(
    () => parameters.filter((field) => !isHiddenParam(field.name)),
    [parameters],
  )

  // 参数表一变（切模型、或列表/能力接口刚到）就把取值收敛到该模型的合法范围。
  // 两个 `snap*()` 在无变化时都返回原对象，所以这次 setState 会直接 bail out，
  // 不会因为 effect 依赖了 state 而打转。
  //
  // `snapEpoch` 是「铺完草稿再收敛一次」的触发器：草稿异步回来时参数表可能早就
  // 到位了，不补跑这一趟，草稿里那些当前模型不认的取值就会一直挂在界面上。
  useEffect(() => {
    if (parameters.length === 0) return
    const options = coreOptionsOf(parameters, model?.options ?? {
      aspectRatio: [], resolution: [], count: [], quality: [], outputFormat: [],
    })
    setParams((state) => snapParams(state, options))
    // 配置弹层里那个「输出格式」是**默认值**，不是空话：字段还没被用户动过时，
    // 它优先于字段自己的默认值（仍要落在该模型枚举内 —— 收敛逻辑会兜住）。
    // 这里用 visibleParameters：已下线的字段连键都不该留在 extra 里。
    // `touchedFields` 是 ref：手改过的字段在这一轮就不会被配置值盖回去（P2-4）。
    setExtra((state) => snapExtra(
      state,
      visibleParameters,
      { output_format: config?.outputFormat ?? '' },
      touchedFields.current,
    ))
  }, [parameters, visibleParameters, model, config?.outputFormat, snapEpoch])

  /** 该模型允许的参考图上限（已按网关全局 `maxItems: 16` 收敛）。 */
  const refLimit = referenceLimit(model)
  /** 该模型是否必须给底图（改图专用模型）。 */
  const refRequired = referencesRequired(model)
  /** 模型声明但被全局上限压下来的那个数（`tencent/…` 声明 20、接口只收 16）。 */
  const referenceDeclaredMax = modelCaps?.referencesDeclaredMax ?? 0

  /**
   * 配置里那段「额外参数」JSON 里，哪些**面板上看得见**的字段与面板当前值不同（中文标签）。
   *
   * 判据与边界全在 {@link planConfigConflicts} 里（纯函数）；这里只负责把它接到当下的
   * 配置与面板值上。渲染在左栏底部（带「去改连接配置」按钮，见下面 return 里那一段）。
   */
  /**
   * 「配置 vs 面板」的比较字段（2026-12-01 P2-A4）。
   *
   * 有参数表时用 `visibleParameters`；openai / gemini / custom 三种协议的 `/models`
   * 恒为空，面板此时渲染的是 `LEGACY_FIELDS` 那四项 —— 判据必须跟**界面上真正显示的字段**
   * 同源，否则这三种协议下「配置不生效」提示永远不出现。
   */
  const conflictFields = visibleParameters.length > 0 ? visibleParameters : LEGACY_FIELDS
  const overriddenFields = useMemo(
    () => planConfigConflicts(config?.extraJson ?? '', [...conflictFields], params, extra),
    [config?.extraJson, conflictFields, params, extra],
  )

  const preview = useMemo(() => {
    const item = history.find((entry) => entry.id === previewId)
    if (item === undefined) return undefined
    /*
     * 列表是精简形状（没有提示词 / 参数 / 落盘路径），点开某张后会按需取完整字段。
     * 取回来的详情放这里覆盖，而不是往 history 里塞 —— history 是列表数据，
     * 每次 refreshHistory 都会被服务端覆盖，塞进去也没意义。
     */
    return detailOverrides[item.id] ?? item
  }, [history, previewId, detailOverrides])

  /**
   * 舞台上这张图如果是**精简列表项**，自动补一次详情。
   *
   * 为什么必须有（OCR 评审 H1，2026-11-17 实测复现）：`/history` 瘦身后列表项没有
   * `savedPath` / `autoSavedPath`，而舞台恢复（重启后、切走再回来）是**不经过点击**的，
   * 于是结果行会显示「未保存」—— 图明明已经落盘。用户看到的第一屏就说谎，比慢更糟。
   *
   * 只补一次：`detailRequests` 记下已申请过的 id，请求失败也不反复重试（不刷屏）。
   */
  const detailRequests = useRef(new Set<string>())
  useEffect(() => {
    if (previewId === undefined) return
    const item = history.find((entry) => entry.id === previewId)
    if (item === undefined || hasFullDetail(item)) return
    if (detailOverrides[previewId] !== undefined) return
    if (detailRequests.current.has(previewId)) return
    detailRequests.current.add(previewId)
    void (async () => {
      try {
        const detail = await backend.imageDetail(previewId)
        // 回来时可能已经换图了：只填还停在舞台上的那张。
        if (detail === undefined || previewIdRef.current !== detail.id) return
        setDetailOverrides((current) => rememberDetail(current, detail))
      } catch {
        // 静默：舞台照样有图，只是「已保存到 …」显示不出来。不打扰用户。
      }
    })()
  }, [previewId, history, detailOverrides, rememberDetail])

  /**
   * 舞台恢复：把「最后一次成功生成的那张」重新推上舞台。
   *
   * 为什么要有这个 effect（而不是挂载时算一次就完）：历史的到达**顺序不定** ——
   *  - 同一次运行里重新挂载：`useState` 的初值已经带上了（这里是空转）；
   *  - DSH 重启后：模块作用域是空的，历史要从宿主读回来、候选 id 要等草稿落地；
   *  - 出图后重读历史（`n > 1`）：整个列表会被替换。
   * 统一在这里补一刀，上面任何一种顺序都能收敛到「那张图在舞台上」。
   *
   * 三条刻意的边界：
   *  1. 用户自己选过图（`previewId` 有值）就不再抢 —— 他点哪张就是哪张；
   *  2. 点「清空」会把 `lastImageId` 一起清掉，所以清空之后不会在这里自己长回来；
   *  3. 候选不在历史里就什么都不做（见 {@link stageImageIdFor}），不硬塞一个必然裂掉的图。
   */
  useEffect(() => {
    if (previewId !== undefined) return
    const wanted = stageImageIdFor(lastImageId, history)
    if (wanted === undefined) return
    setPreviewId(wanted)
  }, [history, lastImageId, previewId])

  /**
   * 舞台上的那张已经从历史里消失了 → 把选择让回给恢复逻辑（P3-8）。
   *
   * 复现路径：点开一张老图（`previewId` = 它）→ 那张图在宿主侧被删 / 索引轮转 /
   * 点了「清空」→ 历史列表里已经没有它，而 `previewId` 还指着它。上一个 effect 只会
   * 在 `previewId === undefined` 时才接管，于是舞台**一直空着**（`preview` 算出来是
   * undefined），看起来像「图丢了」，其实只是引用悬空。
   *
   * 这里把它置空，紧接着上面那个 effect 就会按 `lastImageId` 重新选一张。
   * 只在**确实不在列表里**时才动手：历史刷新回来的那一刻列表可能短暂为空，
   * 那种情况由 `history.length === 0` 这半个条件兜住 —— 列表为空时不动，
   * 避免「刚清空又自己长回来」。
   */
  useEffect(() => {
    if (previewId === undefined) return
    if (history.length === 0) return
    if (history.some((item) => item.id === previewId)) return
    setPreviewId(undefined)
  }, [history, previewId])

  const notConfigured = config === undefined || !config.hasKey

  // --------------------------------------------------------------- 生成

  /**
   * 已下线的参数入口（`seed` / `output_compression` / `stream`）不再发送（2026-11-16）。
   *
   * 背景：`seed` 在 2026-11-15 下线时只做了界面隐藏，这里补了一刀「不发」；
   * 现在压缩与流式预览也下线，名单统一交给 `isHiddenParam()`。
   * 旧草稿 / 旧历史里可能还留着这些键，不清掉就会出现「界面上没有这一格，
   * 请求里却带着它」。只影响新请求；历史图的参数行仍照实显示当时的取值。
   */
  const sendExtra = useMemo((): Record<string, string> => {
    const drop = Object.keys(extra).filter((name) => isHiddenParam(name))
    if (drop.length === 0) return extra
    const rest: Record<string, string> = {}
    for (const [name, value] of Object.entries(extra)) {
      if (!isHiddenParam(name)) rest[name] = value
    }
    return rest
  }, [extra])

  const generate = useCallback((): void => {
    if (config === undefined) return
    // 本地先拦掉两类「必被上游拒」的请求 —— 让用户看一句人话，而不是等 90 秒换回 502。
    if (modelCaps?.available === false) {
      notify(`「${config.model}」当前没有可服务的上游通道（目录里有它，但一个 endpoint 都没有）`, 'err')
      return
    }
    const needRefs = model?.references?.min ?? 0
    if (needRefs >= 1 && references.length < needRefs) {
      notify(`「${config.model}」是改图专用模型，至少要给 ${needRefs} 张参考图`, 'err')
      return
    }
    /**
     * 反推的提示词里写了「参考图 N」时，生图阶段必须真有 N 张参考图（需求 FR-7.4 / NFR-7）。
     *
     * 为什么要在生成前拦：反推产出里只要启用替换维度，正文就会写「取自参考图 N」，
     * 那是留给生图时贴的图。忘了贴就点生成，模型会把「参考图 N」当成描述里的一句空话，
     * 于是脸/衣服/姿势全按文字走 —— 出来的就是原图那个人，看着像插件坏了
     * （老板 2026-11-16 反馈的正是这个观感）。
     *
     * 三段校验，每一段都给**能照着做**的那句话：
     *  1. 提示词要 N 张、槽里不够 → 点名「还差第几张（什么角色）」（角色来自反推交接的标签）；
     *  2. 当前模型最多 M 张 < 需要 N 张 → 说明上限，建议换模型或减少替换项；
     *  3. 单图模型（M = 1）要多项替换 → 明确说「只能贴 1 张，请减少替换项」。
     */
    const requiredRefs = ((): number => {
      let max = 0
      for (const match of prompt.matchAll(/参考图\s*(\d)/g)) max = Math.max(max, Number(match[1]))
      // 分工表也算依据：提示词若被用户改掉了归属句，标签里那份需求仍然成立。
      for (const slot of referenceSlots) max = Math.max(max, slot.index)
      return Number.isFinite(max) ? max : 0
    })()
    if (requiredRefs > references.length) {
      const missingIndex = references.length + 1
      const missingSlot = referenceSlots.find((slot) => slot.index === missingIndex)
      const label = missingSlot === undefined ? '参考图' : `${missingSlot.index} ${missingSlot.label}`
      const roleHint = missingSlot?.needFullBody === true ? '（这张要能看清全身）' : ''
      notify(
        `这条提示词要求 ${requiredRefs} 张参考图，还差第 ${missingIndex} 张（${label}）${roleHint}：先贴进参考图槽再生成`,
        'err',
      )
      return
    }
    if (requiredRefs > refLimit) {
      notify(
        refLimit <= 1
          ? `「${config.model}」是单图模型，只能贴 1 张参考图，这条提示词要 ${requiredRefs} 张：换一个支持多图的模型，或减少替换项（比如只换脸不换衣）`
          : `「${config.model}」最多贴 ${refLimit} 张参考图，这条提示词要 ${requiredRefs} 张：换模型或减少替换项`,
        'err',
      )
      return
    }
    /**
     * 请求交给执行体，不在本组件里 await（2026-11-15）。
     *
     * 执行体在模块作用域：面板卸载不打断、结果自己落盘、失败把原文留在存档里；
     * 本组件只负责「把这一帧的参数交出去」和「订阅状态」（见上面的 useSyncExternalStore
     * 与完成回灌 effect）。
     */
    startGenerate(config, {
      prompt,
      model: config.model,
      aspectRatio: params.aspectRatio,
      resolution: params.resolution,
      count: Number(params.count) || 1,
      quality: params.quality,
      references: references.map((item) => item.dataUrl),
      // 模型驱动表单收集的其它字段（`background` / `size` / `stream` …；`seed` 已下线）。
      // 宿主会按同一份能力表再裁一次：这里给什么，它都要过一遍「该模型是否声明」
      // 与「取值是否在枚举/区间内」，所以多给不会出错，只会被如实记进 `dropped`。
      ...Object.keys(sendExtra).length === 0 ? {} : { extra: sendExtra },
    })
    setElapsedSec(0)
  }, [config, modelCaps, model, references, prompt, params, sendExtra, notify])

  const cancel = useCallback((): void => {
    cancelGenerate()
    setElapsedSec(0)
    notify('已取消')
  }, [notify])

  // ---------------------------------------- 点历史记录：把提示词与参数搬回来

  /**
   * 点一条历史记录：该图的**提示词与参数**回到工作区，图本身推上舞台。
   *
   * 三条刻意的行为：
   *  1. **设置区的模型不动**（老板拍板）。那张图当时用的是哪个模型、哪些参数，
   *     由结果行如实显示 —— 否则「参数回来了、模型还是另一个」这件事根本看不见。
   *  2. **参数只写「当前模型也认」的那些**：历史图可能来自另一个模型，硬塞一个
   *     不合法取值会让下拉显示成空、或者让人以为设上了其实发不出去。认不下的
   *     如实点名，而不是静默改掉。
   *  3. 覆盖用户正在写的草稿之前，先把原草稿放进「撤销」——一句话就能找回来。
   * @param image - 被点中的历史图。
   */
  const applyHistoryImage = useCallback((image: GeneratedImage): void => {
    setPreviewId(image.id)
    // 上一次是报错时，舞台正显示着错误卡片 —— 点了历史图却什么都没变，看着像坏了。
    // 报错态让位给「看这张图」；**生成中不动**（那会儿进度和「取消」比看图重要）。
    // 运行态在模块作用域的执行体里，所以走 dismissGenerateError()，不能直接 setState。
    dismissGenerateError()
    /*
     * 历史列表是**精简形状**（2026-11-17 为提速：只留 id / 缩略图 / 尺寸 / 花费），
     * 提示词与参数不在列表里。所以：
     *  - 预览立即切过去（有 imageUrl 就能显示，不用等）；
     *  - 回填用的完整字段按需向宿主取（`/image-detail/<id>`），取到再填。
     * 取不到就只切预览并如实提示，不假装「已载入」。
     */
    const applyDetail = (detail: GeneratedImage): void => {
      setDetailOverrides((current) => rememberDetail(current, detail))
      if (prompt.trim() !== '' && prompt !== detail.prompt) setUndoPrompt(prompt)
      setPrompt(detail.prompt)

      if (detail.params === undefined) {
        notify('已载入该图的提示词（这张生成于升级前，没有参数记录）')
        return
      }

      const result = paramsFromHistory(detail.params, { params, extra, parameters })
      setParams(result.params)
      setExtra(result.extra)
      // 与铺草稿同理：参数表这会儿可能早就到位了，补跑一次收敛（幂等）。
      setSnapEpoch((epoch) => epoch + 1)

      if (result.skipped.length > 0) {
        notify(
          `已载入该图的提示词与参数；${result.skipped.length} 项与当前模型不符、没有写入：${[...new Set(result.skipped)].join('、')}`,
          'err',
        )
        return
      }
      notify(result.applied.length > 0 ? `已载入该图的提示词与参数（${result.applied.length} 项）` : '已载入该图的提示词与参数')
    }

    // 已经是完整形状（本次会话刚生成的那张 / 已经取过详情）就不必再跑一趟。
    if (hasFullDetail(image)) {
      applyDetail(image)
      return
    }

    void (async () => {
      try {
        const detail = await backend.imageDetail(image.id)
        /*
         * 回来的路上用户又点了别的图：这次结果作废。
         * 不比对就会「预览停在 A、提示词却是 B」（OCR 评审 H2）。
         */
        if (previewIdRef.current !== image.id) return
        if (detail === undefined) {
          notify('已切到这张图，但取它的提示词失败（记录可能已被清空）', 'err')
          return
        }
        applyDetail(detail)
      } catch (error) {
        if (previewIdRef.current !== image.id) return
        notify(`已切到这张图，但取它的提示词失败：${error instanceof Error ? error.message : String(error)}`, 'err')
      }
    })()
  }, [prompt, params, extra, parameters, notify, rememberDetail])

  // ------------------------------------------------- 保存 / 另存为 / 复制

  /** 把某张图另存一份到工作区目录（「保存」按钮与历史右键菜单共用）。 */
  const saveImageToWorkspace = useCallback(async (image: GeneratedImage): Promise<void> => {
    try {
      const path = await backend.saveImage(image.id)
      notify(`已保存到 ${path}`)
      void refreshHistory()
    } catch (error) {
      notify(`保存失败：${error instanceof Error ? error.message : String(error)}`, 'err')
    }
  }, [notify, refreshHistory])

  /** 把某张图写进系统剪贴板。 */
  const copyImage = useCallback(async (image: GeneratedImage): Promise<void> => {
    if (image.imageUrl === undefined) return
    try {
      const response = await fetch(image.imageUrl)
      const blob = await response.blob()
      await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })])
      notify('图片已复制到剪贴板')
    } catch (error) {
      // 剪贴板写入在部分环境会被拒；这不是致命错误，提示改走「另存为…」。
      notify(`复制失败：${error instanceof Error ? error.message : String(error)}（可改用「另存为…」）`, 'err')
    }
  }, [notify])

  /**
   * 用系统默认程序打开某张图的**本地原图**。
   *
   * 这件事只能宿主做（浏览器起不来看图工具），所以走 `/dsh-creative/open`。
   * 提示里只放**文件名**（不是完整路径）：出问题时要能说出是哪一张，而完整路径
   * 有一百多个字符，单行 toast 放不下会被裁掉；打开的一律是 `out/` 里那份，
   * 也不存在两份同名图要区分的歧义。
   */
  const openImage = useCallback(async (image: GeneratedImage): Promise<void> => {
    try {
      const path = await backend.openImage(image.id)
      const name = path.split(/[\\/]/u).pop() ?? ''
      notify(name === '' ? '已交给系统默认程序打开' : `已用系统默认程序打开 ${name}`)
    } catch (error) {
      notify(`打开失败：${error instanceof Error ? error.message : String(error)}`, 'err')
    }
  }, [notify])

  /** 「保存」：把舞台上那张存到工作区。 */
  const saveCurrent = useCallback((): void => {
    if (preview !== undefined) void saveImageToWorkspace(preview)
  }, [preview, saveImageToWorkspace])

  /** 「复制」：把舞台上那张写进剪贴板。 */
  const copyCurrent = useCallback((): void => {
    if (preview !== undefined) void copyImage(preview)
  }, [preview, copyImage])

  /** 「另存为…」：交给浏览器下载 —— 系统会弹真正的保存对话框。 */
  const saveAsCurrent = useCallback((): void => {
    if (preview?.imageUrl === undefined) return
    const fileName = preview.savedPath?.split(/[\\/]/u).pop() ?? `${preview.id}.png`
    const anchor = document.createElement('a')
    anchor.href = preview.imageUrl
    anchor.download = fileName
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    notify('已交给系统的保存对话框')
  }, [preview, notify])

  // ------------------------------------------------- 历史图右键菜单

  /**
   * 把一张历史图变成参考图。
   *
   * 链路：历史缩略图 →（宿主 `/image/<id>`）→ Blob → data URL → 参考图槽。
   * 之所以要绕一圈 data URL：生成时参考图是随请求体一起发的（`input_references`），
   * 不是给宿主一个 URL 让它自己去取 —— 那样等于让宿主去访问一个它自己的路由。
   */
  const useAsReference = useCallback(async (image: GeneratedImage): Promise<void> => {
    if (image.imageUrl === undefined) {
      notify('这张图没有可取回的地址（可能是旧索引数据）', 'err')
      return
    }
    if (references.some((item) => item.sourceId === image.id)) {
      notify('这张已经在参考图里了')
      return
    }
    if (references.length >= refLimit) {
      notify(`参考图最多 ${refLimit} 张`, 'err')
      return
    }
    /*
     * 只判张数不够 —— 请求体是按**体积**超限的。
     *
     * 参考图是随 `/generate` 请求体一起 base64 发上去的，而宿主那条路上限是 32 MB：
     * 超了只回一句「请求体不是合法 JSON，或超过了大小上限」。一个 4K PNG 转 data URL
     * 就是十几 MB，连加两三张就顶过去了，而用户拿到的报错指向 JSON —— 完全没法定位。
     * 「选文件」那条路（`Composer.tsx` 的 `pickFile`）早就按总量卡了，这里是漏网的一处。
     *
     * 口径完全复用：总预算 `MAX_REFERENCES_TOTAL_CHARS` 减掉已有的 `usedChars`，
     * 把「本轮还能用多少」交给 `prepareReference()` 去下采样，回来后**再复核一次**
     * 实际占用（下采样失败会原样返回，不能只信它）。
     */
    const usedChars = references.reduce((sum, item) => sum + item.dataUrl.length, 0)
    const budgetLeft = Math.max(0, MAX_REFERENCES_TOTAL_CHARS - usedChars)
    if (budgetLeft <= 0) {
      notify(`参考图总预算已满（${formatChars(MAX_REFERENCES_TOTAL_CHARS)}），先移除一张再加`, 'err')
      return
    }

    setMenuBusy(true)
    try {
      const response = await fetch(image.imageUrl)
      if (!response.ok) throw new Error(`取图失败 HTTP ${response.status}`)
      // 走的和「选文件」同一条准备链路：历史图也可能很大（4K PNG 动辄几 MB），
      // 图生图时同样会撞 413。
      const prepared = await prepareReference(await response.blob(), budgetLeft)
      if (prepared.chars > budgetLeft) {
        notify(
          `「历史 ${shortTime(image.createdAt)}」压到最小仍有 ${formatChars(prepared.chars)}，`
          + `加上已有的会超过参考图总预算 ${formatChars(MAX_REFERENCES_TOTAL_CHARS)}，先移除一张再加`,
          'err',
        )
        return
      }
      const dataUrl = prepared.dataUrl
      setReferences((current) => {
        // 再查一次：等图的这段时间里用户可能自己又加了一张。
        if (current.some((item) => item.sourceId === image.id) || current.length >= refLimit) return current
        return [...current, {
          id: `ref-hist-${image.id}`,
          name: `历史 ${shortTime(image.createdAt)}`,
          dataUrl,
          sourceId: image.id,
          ...prepared.note === '' ? {} : { note: prepared.note },
        }]
      })
      // 成功提示里带上体积用量：老板能直接看到「还剩多少额度」，而不是加不进去才回头猜。
      const used = `${formatChars(usedChars + prepared.chars)}/${formatChars(MAX_REFERENCES_TOTAL_CHARS)}`
      notify(prepared.note === '' ? `已作为参考图加入左侧（${used}）` : `已作为参考图加入左侧（${used} · ${prepared.note}）`)
    } catch (error) {
      notify(`作为参考图失败：${error instanceof Error ? error.message : String(error)}`, 'err')
    } finally {
      setMenuBusy(false)
      setHistoryMenu(undefined)
    }
  }, [references, refLimit, notify])

  // Esc 关掉右键菜单（点别处由菜单自带的遮罩负责）。
  useEffect(() => {
    if (historyMenu === undefined) return undefined
    const onKey = (event: KeyboardEvent): void => { if (event.key === 'Escape') setHistoryMenu(undefined) }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [historyMenu])

  // --------------------------------------------------------------- 提示词优化

  /**
   * 用 prompt-forge 的「文生图优化」模板改写当前草稿。
   *
   * 两步都在浏览器侧完成：先从我们宿主拿模板文本（`/dsh-creative/preset`），
   * 再直接打 prompt-forge 自己的 SSE 路由。结果**直接覆盖输入框**，并留一个「撤销」。
   */
  const runOptimize = useCallback(async (): Promise<void> => {
    const draft = prompt.trim()
    if (draft === '' || optimizing) return

    const original = prompt
    const controller = new AbortController()
    optimizeAbort.current = controller
    setOptimizing(true)
    setUndoPrompt(undefined)
    let received = false

    try {
      const preset = await fetchForgePreset(controller.signal)
      setPrompt('')
      const result = await optimizePrompt(draft, preset.system, (chunk) => {
        received = true
        setPrompt((current) => current + chunk)
      }, controller.signal)
      setPrompt(result)
      setUndoPrompt(original)
      const where = preset.model !== '' ? preset.model : preset.provider
      notify(where === '' ? `提示词已优化（${preset.name}）` : `提示词已优化（${preset.name} · ${where}）`)
    } catch (error) {
      // 一个字都没收到 → 原样还原；已经收到半截 → 留着，但给撤销，别让用户白丢草稿。
      if (received) setUndoPrompt(original)
      else setPrompt(original)
      const message = error instanceof Error ? error.message : String(error)
      notify(`优化失败：${message}`, 'err')
    } finally {
      optimizeAbort.current = null
      setOptimizing(false)
    }
  }, [prompt, optimizing, notify])

  /** 还原成优化前那段草稿。 */
  const undoOptimize = useCallback((): void => {
    if (undoPrompt === undefined) return
    setPrompt(undoPrompt)
    setUndoPrompt(undefined)
    notify('已还原优化前的提示词')
  }, [undoPrompt, notify])

  // 面板卸载时中止在飞的优化（SSE 连接不能挂着）。
  useEffect(() => () => { optimizeAbort.current?.abort() }, [])

  // --------------------------------------------------------------- 配置

  const openConfig = useCallback((): void => { setConfigError(undefined); setConfigOpen(true) }, [])

  const pullModels = useCallback(async (): Promise<void> => {
    if (config === undefined) return
    setPulling(true)
    try {
      const { models: list, note } = await backend.listModels(config)
      setModels(list)
      // 宿主给的 note 优先（例如「这个协议没有能力表，请手填模型 id」）——
      // 比「拉到 0 个模型」有用得多。
      notify(note ?? `拉到 ${list.length} 个模型`)
    } catch (error) {
      // 拉不到模型不该让面板不可用：参数行会退化成当前值，生成仍可点。
      notify(`模型列表拉取失败：${error instanceof Error ? error.message : String(error)}`, 'err')
    } finally {
      setPulling(false)
    }
  }, [config, notify])

  const saveConfig = useCallback(async (next: PanelConfig, plainKey: string): Promise<void> => {
    // 明文 Key 只随这一次 PUT 进宿主，前端不保存。宿主校验不过会抛，
    // 这时**不关弹层**，让用户就着原来的输入改。
    try {
      const saved = await backend.saveConfig(next, plainKey)
      setConfig(saved)
      setHostError(undefined)
      setConfigError(undefined)
      setConfigOpen(false)
      notify(saved.hasKey ? '配置已保存' : '已保存，但还没有可用的 Key', saved.hasKey ? 'ok' : 'err')
      if (models.length === 0) void pullModels()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // 弹层内的错误条（用户看得见）+ 历史行的轻提示（关掉弹层后也能回看）。
      setConfigError(message)
      notify(`保存失败：${message}`, 'err')
    }
  }, [models.length, pullModels, notify])

  // 首次进面板时把模型候选也拉一次（真接口：上游 `GET /images/models`）。
  useEffect(() => {
    if (config !== undefined && models.length === 0) void pullModels()
  }, [config, models.length, pullModels])

  // 选中模型后拉它的**权威能力与定价**：模型列表接口不含定价，所以这一跳换来的
  // 是界面上那句真报价，以及跨 provider 合并后的参数候选值。
  // 失败不致命：下拉退化成列表里那份候选值，价格留空。
  useEffect(() => {
    const modelId = config?.model
    if (modelId === undefined || modelId === '') return undefined
    const current = config
    const controller = new AbortController()
    void (async () => {
      try {
        const caps = await backend.modelCapabilities(current, modelId, params.resolution, controller.signal)
        if (controller.signal.aborted) return
        const merged = {
          aspectRatio: caps.options.aspectRatio,
          resolution: caps.options.resolution,
          count: caps.options.count,
          quality: caps.options.quality,
          outputFormat: caps.options.outputFormat,
        }
        setCapsState({ id: modelId, caps })
        setModels((list) => list.map((item) => item.id !== modelId ? item : {
          ...item,
          price: caps.price !== '' ? caps.price : item.price,
          caps: caps.caps.length > 0 ? caps.caps : item.caps,
          supportsReferences: caps.supportsReferences,
          // 参考图张数是硬约束（上游上限从 1 到 20 都有）：以能力接口为准，
          // 拿不到才退回列表里那份。
          references: caps.available ? caps.references : item.references,
          // 参数表同理：endpoint 级并集比模型级更权威。
          parameters: caps.parameters.length > 0 ? caps.parameters : item.parameters,
          supportsStreaming: caps.supportsStreaming || item.supportsStreaming,
          options: {
            aspectRatio: widerOptions(item.options.aspectRatio, merged.aspectRatio),
            resolution: widerOptions(item.options.resolution, merged.resolution),
            count: widerOptions(item.options.count, merged.count),
            quality: widerOptions(item.options.quality, merged.quality),
            outputFormat: widerOptions(item.options.outputFormat ?? [], merged.outputFormat),
          },
        }))
        // 参数值不在候选里就换成第一个候选（中文「高」→ 合法的英文枚举）。
        setParams((state) => snapParams(state, merged))
        // `extra` 的收敛交给下面那个「参数表变了就收敛」的 effect —— 它依赖的
        // `parameters` 正是从 `capsState` 推出来的，放在这里会变成两个写入方。
      } catch {
        // 静默：能力拉不到时面板照常可用。
      }
    })()
    return () => { controller.abort() }
  }, [config, params.resolution])

  // --------------------------------------------------------------- 渲染

  return (
    <div className={css.panel}>
      <ArtDefs />

      {hostError !== undefined && (
        <div className={css.guideErr}>
          <WarnIcon />
          宿主路由不可用：{hostError}
          <span className={css.guideHint}>配置与落盘都在宿主侧，请确认插件宿主半边已加载</span>
        </div>
      )}

      {notConfigured && hostError === undefined && (
        <div className={css.guide}>
          <WarnIcon />
          还没配置生图服务，配置后才能生成图片。
          <button className={`${css.btn} ${css.btnSm}`} type="button" onClick={openConfig}>去配置</button>
        </div>
      )}

      <div className={css.body2}>
        {/*
          左栏 = 页头 + 输入区。

          页头原来横跨整宽、右上角钉着「模型」chip 与「连接配置」按钮，那一条的高度
          是从右边预览区身上扣的（老板 2026-10-18：「释放右边预览图片的空间」）。
          现在页头跟着左栏走，`.result` 成为 `.body2` 的第二个 grid 项、从面板最顶部
          开始 —— 预览区多出的就是这个页头的高度。
        */}
        <div className={css.leftCol}>
          {/* 2026-11-08 界面统一：这里原来有一套自己的「生图 / 提示词 → 生成 → …」
              标题，挂在 studio 顶栏「图像创作 / 提示词 → 成品图」下面，等于一个面板
              两层标题。审查判为视觉噪音，删除；模式与说明统一由外壳顶栏交代。 */}

          <Composer
            prompt={prompt}
            onPromptChange={(value) => {
              markTouched()
              setPrompt(value)
              // 用户自己动手改了，就别再留着「撤销」去覆盖他的手改。
              if (!optimizing) setUndoPrompt(undefined)
            }}
            onOptimize={() => { void runOptimize() }}
            optimizing={optimizing}
            canUndo={undoPrompt !== undefined}
            onUndo={undoOptimize}
            references={references}
        referenceSlots={referenceSlots}
            onAddReference={(name, dataUrl, note) => {
              if (references.length >= refLimit) return
              markTouched()
              setReferences((current) => [...current, {
                id: `ref-${Date.now()}-${current.length}`,
                name,
                dataUrl,
                ...note === undefined ? {} : { note },
              }])
            }}
            onRemoveReference={(id) => {
              markTouched()
              setReferences((current) => current.filter((item) => item.id !== id))
            }}
            params={params}
            onParamChange={(key, value) => {
              markTouched()
              // P2-4：记下「这一项是用户自己选的」。核心四项也要记 —— 它们不在
              // `snapExtra()` 的管辖里，但同一份 `touchedFields` 是「面板优先」的唯一
              // 事实源，漏记会让「手改过」这条信息只对 extra 生效、核心四项永远算没改过。
              markFieldTouched(CORE_SLOT_NAME_BY_SLOT.get(key) ?? '')
              setParams((current) => ({ ...current, [key]: value }))
            }}
            parameters={parameters}
            extra={extra}
            onExtraChange={(name, value) => {
              markTouched()
              markFieldTouched(name)
              setExtra((current) => ({ ...current, [name]: value }))
            }}
            {...referenceDeclaredMax <= refLimit ? {} : { referenceDeclaredMax }}
            onNotice={(text, kind) => { notify(text, kind ?? 'ok') }}
            model={model}
            running={run.kind === 'running'}
            notConfigured={notConfigured}
            onGenerate={() => { void generate() }}
            onCancel={cancel}
            onOpenModelPicker={openConfig}
            onOpenConfig={openConfig}
            lastSeconds={history[0]?.seconds}
            outputFormat={config?.outputFormat}
          />

          {/*
            A 方案的「配置不生效」提示（2026-11-29）。

            为什么渲染在这里、而不是继续用 `Composer` 的 `overriddenFields` 那一块：
            本轮的写入范围不含 `Composer.tsx`，而这一条要改的是**文案与可点击性**
            （旧文案「它会**覆盖**面板上选的值」在 A 方案下已经不成立 —— 现在是面板优先、
            配置被忽略）。所以这条提示在自己这一侧渲染，`Composer` 那个可选 prop 不再传，
            它在 `overriddenFields` 为空时本来就不渲染，不会出现两条。

            口径：**值不同才出现**（判据见 `planConfigConflicts`）；文案只说事实
            （配置里这几个键当前不生效、面板优先），并给一个直达「连接配置」的按钮 ——
            UI 复审专门点过「警告不可点击、只能自己去找配置在哪」。
          */}
          {overriddenFields.length > 0 && (
            <div className={css.paramsNoteWarn} style={{ padding: '0 20px 10px', marginTop: 0 }}>
              <WarnIcon size={12} />
              <span style={{ minWidth: 0 }}>
                配置里的{overriddenFields.map((label) => `「${label}」`).join('、')}
                当前不生效（面板优先）：面板上选的值会原样发出。
                <button
                  className={`${css.btn} ${css.btnSm}`}
                  type="button"
                  style={{ marginLeft: 6 }}
                  onClick={openConfig}
                >
                  去改连接配置
                </button>
              </span>
            </div>
          )}
        </div>

        <ResultStage
          run={run}
          preview={preview}
          elapsedSec={elapsedSec}
          onCancel={cancel}
          onRetry={() => { void generate() }}
          onViewLog={() => { setLogOpen(true) }}
          onSave={() => { void saveCurrent() }}
          onSaveAs={saveAsCurrent}
          onCopy={() => { void copyCurrent() }}
          onOpen={() => { if (preview !== undefined) void openImage(preview) }}
          onRegenerate={() => { void generate() }}
          history={history}
          onSelectHistory={applyHistoryImage}
          {...config?.model === undefined ? {} : { currentModel: config.model }}
          onHistoryContextMenu={(image, position) => { setHistoryMenu({ image, x: position.x, y: position.y }) }}
          onClearHistory={() => {
            setHistory([])
            setPreviewId(undefined)
            // 舞台的恢复候选要一起清掉：只清预览的话，下次进面板它又会自己长回来
            // （`lastImageId` 还指着那张图）—— 那就不叫「清空」了。
            setLastImageId('')
            /**
             * P3-6：记下「清空发生在这一刻」。
             *
             * 清空只影响界面、不删磁盘（老板定的口径），所以下一次从宿主读历史时那些
             * 条目一定会回来。`afterClear()` 按这个时间戳把它们滤掉：切走再回来、
             * 出图后重读历史，都不会让清掉的图复活；清空之后生成的新图照常进列表。
             */
            clearedAt = Date.now()
            // 详情缓存与「已取过详情」的登记表跟着一起收：它们按 id 索引，
            // 清空之后那些 id 永远不会再出现，留着只是白占内存（也是 LRU 的兜底）。
            setDetailOverrides({})
            detailRequests.current.clear()
            /**
             * 立刻落一次盘，不等 400 ms 防抖。
             *
             * 为什么（2026-10-18 独立复验挑出的窄窗口）：清空只改内存时，若在这 400 ms 里
             * 刷新页面 / 重启 DSH，磁盘上那份草稿还是旧 id —— 重挂载时 `applyDraft` 会把它
             * 认回来，那张图就自己长回舞台了。这里补一次立即写，把窗口从 400 ms 压到一次
             * HTTP 往返（防抖那次照旧会再写一遍，内容相同，无害）。
             *
             * 同时把防抖窗口里那份**清掉**：卸载时的补写用的是 `pendingDraft.current`，
             * 留着旧的 lastImageId 会把上面这次立即写又覆盖回去。
             */
            pendingDraft.current = undefined
            void backend.saveDraft({ prompt, params, extra, lastGeneratedPrompt, lastImageId: '', updatedAt: 0 })
            /**
             * 运行态也要一起收：`done` 是终态、不会自己回 idle，完成回灌的 effect
             * 会拿 `run.image` 把舞台和 `lastImageId` 又摆回来（切走再回来最明显）。
             * 收成 idle 之后，上面三行清的才是真的清。
             */
            clearGeneratedStage()
            notify('历史已清空（仅本次会话）')
          }}
          {...toast === undefined ? {} : { notice: toast }}
        />
      </div>

      {configOpen && config !== undefined && (
        <ConfigModal
          config={config}
          models={models}
          pulling={pulling}
          {...modelCaps === undefined ? {} : { capabilities: modelCaps }}
          {...configError === undefined ? {} : { error: configError }}
          onPullModels={() => { void pullModels() }}
          onSave={(next, plainKey) => { void saveConfig(next, plainKey) }}
          onClose={() => { setConfigOpen(false) }}
        />
      )}

      {historyMenu !== undefined && (
        <HistoryMenu
          image={historyMenu.image}
          x={historyMenu.x}
          y={historyMenu.y}
          busy={menuBusy}
          alreadyReference={references.some((item) => item.sourceId === historyMenu.image.id)}
          atLimit={references.length >= refLimit}
          onUseAsReference={() => { void useAsReference(historyMenu.image) }}
          onOpen={() => {
            const image = historyMenu.image
            setHistoryMenu(undefined)
            void openImage(image)
          }}
          onSaveToWorkspace={() => {
            const image = historyMenu.image
            setHistoryMenu(undefined)
            void saveImageToWorkspace(image)
          }}
          onCopy={() => {
            const image = historyMenu.image
            setHistoryMenu(undefined)
            void copyImage(image)
          }}
          onClose={() => { setHistoryMenu(undefined) }}
        />
      )}

      {logOpen && (
        <LogViewer backend={backend} onClose={() => { setLogOpen(false) }} />
      )}
    </div>
  )
}
