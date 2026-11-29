/**
 * 宿主侧配置存储（阶段 3）。
 *
 * 位置：`<用户主目录>/.dsh/dsh-creative-panel/config.json`
 *
 * 为什么**不**用 `.dsh/dsh-creative/`：那个目录已经被内置 `dsh-image-gen` 插件占用
 * （`templates/` + `template-images/`，约 1.6 GB）。把我们的 `config.json` 混进去，
 * 一旦内置插件哪天也读同名文件就会互相踩 —— 插件各占一个目录是更省心的边界。
 *
 * 为什么 Key 存宿主：明文只在宿主进程里出现。HTTP 路由只回 `hasKey` + 掩码
 * `keyHint`，明文永不下发到浏览器 —— 这是阶段 3 的负面验收项。
 *
 * 读盘策略：**不做内存缓存**。每次 GET 都重新读文件，代价是一个几 KB 的读，
 * 换来的是「磁盘文件就是唯一真相」—— 手改文件立刻生效，也不用担心半年前
 * 缓存住的值覆盖用户的新配置。
 */
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

/** 生图协议。各家接口形式不同，所以这是配置项而不是硬编码分支。 */
export type Protocol = 'openrouter' | 'openai' | 'gemini' | 'custom'

/** 输出图片格式。`svg` 是给上游 6 个矢量化模型用的 —— 它们只收 `svg`。 */
export type OutputFormat = 'png' | 'jpeg' | 'webp' | 'svg'

/**
 * 可下发到浏览器的配置字段。
 *
 * 与 `src/client/types.ts` 的 `PanelConfig` **逐字段对应**，只少了宿主才能回答的
 * `hasKey` / `keyHint`。两半边的字段清单一致性由 `scripts/host-check.mjs` 断言 ——
 * 免得某天只改了一边。
 */
export interface Settings {
  protocol: Protocol
  baseUrl: string
  model: string
  autoSaveDir: string
  extraJson: string
  timeoutSec: number
  outputFormat: OutputFormat
  /**
   * 反推用的技能目录（老板 2026-11-16：技能升级后不该改代码）。
   *
   * 空串 = 默认 `$DSH_HOME/skills/image-prompt-reverse`。
   * 支持两种写法：技能名（相对 `$DSH_HOME/skills`，如 `image-prompt-reverse`）
   * 或绝对路径（技能装在任何地方都能指过去）。目录里的 `SKILL.md` 与 `references/*.md`
   * 会在每次反推时**重新扫描**，所以技能升级 / 追加文件立刻生效，不必改插件。
   */
  reverseSkillDir: string
  /**
   * 反推技能里**要裁掉的章节标题**（默认 `['工作流程']`）。
   *
   * 理由：技能原本写给本地 agent，`## 工作流程` 里是 read_image 读图、save_prompt.py
   * 保存 txt、回显判定理由这些流程步骤，本链路用不上，实测白占 1563 字符。
   * 按**章节标题**匹配而不是行号，技能升级后顺序变了也指得准。
   * 留空数组 = 全文加载（技能全文进 system）。
   */
  reverseSkillDropSections: string[]
}

/** 下发给浏览器的配置视图：字段与 Settings 相同，另加 Key 的两个状态位。 */
export interface PublicConfig extends Settings {
  /** Key 是否已配置。**不回明文**。 */
  hasKey: boolean
  /** Key 掩码，仅用于让用户确认「配的是哪一把」。 */
  keyHint: string
}

/** 允许的协议取值。 */
export const PROTOCOLS: readonly Protocol[] = ['openrouter', 'openai', 'gemini', 'custom']

/** 允许的输出格式。 */
export const OUTPUT_FORMATS: readonly OutputFormat[] = ['png', 'jpeg', 'webp', 'svg']

/** 配置文件格式版本，供将来迁移用。 */
export const CONFIG_VERSION = 2

/**
 * 出厂默认的「额外参数」（配置版本 2）。
 *
 * 为什么删掉 `background` / `output_compression`：这两项现在面板上有控件了，
 * 而额外参数的旧语义是「无条件覆盖同名请求字段」—— 于是默认配置会把面板的
 * 背景选择永久压成 opaque（2026-11-29 修）。这里只留路由偏好。
 */
export const DEFAULT_EXTRA_JSON = '{\n  "provider": { "sort": "price" }\n}'

/**
 * 配置版本 1 的出厂默认值（逐字保留，含换行）。
 *
 * 只用于迁移判定：磁盘上的 `extraJson` 与它**逐字一致**才说明是旧默认值，
 * 换成 {@link DEFAULT_EXTRA_JSON}；用户改过的任何一份都原样不动。
 */
export const LEGACY_DEFAULT_EXTRA_JSON = '{\n  "background": "opaque",\n  "output_compression": 90,\n  "provider": { "sort": "price" }\n}'

/** 超时秒数的允许区间。 */
export const MIN_TIMEOUT_SEC = 5
export const MAX_TIMEOUT_SEC = 3600
/** 反推技能目录的最大长度（够写一个很深的绝对路径）。 */
export const MAX_REVERSE_SKILL_DIR_CHARS = 260
/** 裁章节清单：最多几项、单项最长多少字符。 */
export const MAX_DROP_SECTIONS = 10
export const MAX_DROP_SECTION_CHARS = 40

/** 未配置时的默认值。宿主是权威；客户端 `defaults.ts` 那份只为首帧打底。 */
export const DEFAULT_SETTINGS: Settings = {
  protocol: 'openrouter',
  baseUrl: 'https://openrouter.ai/api/v1',
  model: 'google/gemini-3-pro-image',
  // 默认另存到本机「图片」目录。旧版本硬编码成作者本机的一个绝对路径，既泄漏本机结构，
  // 在其他用户的机器上也是个不存在的目录（自动另存必然失败）。
  autoSaveDir: path.join(homedir(), 'Pictures', 'dsh-imagegen'),
  extraJson: DEFAULT_EXTRA_JSON,
  timeoutSec: 180,
  outputFormat: 'png',
  // 空串 = 用默认技能目录，行为与升级前完全一致。
  reverseSkillDir: '',
  // 默认裁掉「工作流程」一节（给本地 agent 的流程步骤，本链路用不上）。
  reverseSkillDropSections: ['工作流程'],
}

/**
 * 本插件的数据根目录。
 *
 * `DSH_IMAGEGEN_HOME` 覆盖只为一个目的存在：`scripts/host-check.mjs` 要在一个临时
 * 目录里跑完整的落盘往返，不能碰老板的真实配置。生产路径不受影响。
 * @returns 绝对路径。
 */
export function imagegenHome(): string {
  const override = process.env.DSH_IMAGEGEN_HOME
  if (typeof override === 'string' && override.trim() !== '') return path.resolve(override)
  return path.join(homedir(), '.dsh', 'dsh-imagegen-panel')
}

/** 配置文件绝对路径（含明文 Key）。 */
export function configFilePath(): string {
  return path.join(imagegenHome(), 'config.json')
}

/** 历史索引绝对路径（阶段 5 写入，阶段 3 只读）。 */
export function historyIndexPath(): string {
  return path.join(imagegenHome(), 'index.json')
}

/** 出图落盘目录（阶段 5 使用）。 */
export function imageOutDir(): string {
  return path.join(imagegenHome(), 'out')
}

/** 是否属于允许的协议。 */
function isProtocol(value: unknown): value is Protocol {
  return typeof value === 'string' && (PROTOCOLS as readonly string[]).includes(value)
}

/** 是否属于允许的输出格式。 */
function isOutputFormat(value: unknown): value is OutputFormat {
  return typeof value === 'string' && (OUTPUT_FORMATS as readonly string[]).includes(value)
}

/** 一个非空字符串？ */
function isFilledString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 把任意来源（磁盘文件、PUT body）的字段宽松地收敛成 Settings。
 *
 * 宽松是刻意的：磁盘上的文件可能被手改过，一个错字段不该让整个面板起不来 ——
 * 非法值退回默认值，整体永远返回一份可直接使用的配置。
 * @param raw - 未知来源的对象。
 * @returns 完整的 Settings。
 */
export function coerceSettings(raw: unknown): Settings {
  const source = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const timeout = typeof source.timeoutSec === 'number' && Number.isFinite(source.timeoutSec)
    ? Math.min(MAX_TIMEOUT_SEC, Math.max(MIN_TIMEOUT_SEC, Math.round(source.timeoutSec)))
    : DEFAULT_SETTINGS.timeoutSec

  return {
    protocol: isProtocol(source.protocol) ? source.protocol : DEFAULT_SETTINGS.protocol,
    baseUrl: isFilledString(source.baseUrl) ? source.baseUrl.trim() : DEFAULT_SETTINGS.baseUrl,
    model: isFilledString(source.model) ? source.model.trim() : DEFAULT_SETTINGS.model,
    autoSaveDir: isFilledString(source.autoSaveDir) ? source.autoSaveDir.trim() : DEFAULT_SETTINGS.autoSaveDir,
    extraJson: coerceExtraJson(source.extraJson),
    timeoutSec: timeout,
    outputFormat: isOutputFormat(source.outputFormat) ? source.outputFormat : DEFAULT_SETTINGS.outputFormat,
    reverseSkillDir: typeof source.reverseSkillDir === 'string'
      ? source.reverseSkillDir.trim().slice(0, MAX_REVERSE_SKILL_DIR_CHARS)
      : DEFAULT_SETTINGS.reverseSkillDir,
    reverseSkillDropSections: coerceDropSections(source.reverseSkillDropSections),
  }
}

/**
 * 额外参数迁移（配置版本 2）。
 *
 * 为什么只认「逐字一致」：用户可能自己加过字段，也允许把内容改成别的排版；
 * 只要不是旧出厂默认那一份，就说明是他的显式配置，不能替他删。
 * 非字符串（磁盘被手改坏）退回新默认；空串是合法值（= 不发任何额外参数），保留。
 * @param raw - 磁盘/PUT 来源的 extraJson 原值。
 * @returns 迁移后的额外参数原文。
 */
function coerceExtraJson(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_EXTRA_JSON
  return raw === LEGACY_DEFAULT_EXTRA_JSON ? DEFAULT_EXTRA_JSON : raw
}

/**
 * 宽松收敛「裁章节」清单。
 *
 * 磁盘文件可能被手改过：非数组退回默认，单项非法值直接丢掉（不整份作废），
 * 空数组是**合法值**（= 全文加载），不能当成「没配」处理。
 */
function coerceDropSections(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...DEFAULT_SETTINGS.reverseSkillDropSections]
  const items: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed === '' || /[\r\n]/.test(trimmed)) continue
    if (trimmed.length > MAX_DROP_SECTION_CHARS) continue
    if (!items.includes(trimmed)) items.push(trimmed)
    if (items.length >= MAX_DROP_SECTIONS) break
  }
  return items
}

/** PUT 校验失败。 */
export interface PatchRejection {
  ok: false
  code: string
  message: string
}

/** PUT 校验通过。 */
export interface PatchAcceptance {
  ok: true
  patch: Partial<Settings>
}

/**
 * 校验浏览器提交的配置增量。
 *
 * 只接受**出现过的**字段（PUT 语义），出现的字段必须合法 —— 这里拒绝而不是静默
 * 纠正，因为用户就在弹层里，报错能让他当场改；静默改写只会让「我明明填了」变成一个谜。
 * 手工编辑磁盘文件走的是另一条宽松路径（{@link coerceSettings}）。
 * @param raw - PUT body 里的 `config` 对象。
 * @returns 通过则给出增量，否则给出可展示的原因。
 */
export function validatePatch(raw: unknown): PatchAcceptance | PatchRejection {
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, code: 'bad-config', message: 'config 必须是一个对象' }
  }
  const source = raw as Record<string, unknown>
  const patch: Partial<Settings> = {}

  if ('protocol' in source) {
    if (!isProtocol(source.protocol)) {
      return { ok: false, code: 'bad-protocol', message: `协议只能是 ${PROTOCOLS.join(' / ')}` }
    }
    patch.protocol = source.protocol
  }

  if ('baseUrl' in source) {
    const value = source.baseUrl
    if (!isFilledString(value)) {
      return { ok: false, code: 'bad-base-url', message: 'Base URL 不能为空' }
    }
    let parsed: URL
    try {
      parsed = new URL(value.trim())
    } catch {
      return { ok: false, code: 'bad-base-url', message: `Base URL 不是合法地址：${value.trim()}` }
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, code: 'bad-base-url', message: 'Base URL 必须是 http(s) 地址' }
    }
    patch.baseUrl = value.trim().replace(/\/+$/, '')
  }

  if ('model' in source) {
    if (!isFilledString(source.model)) {
      return { ok: false, code: 'bad-model', message: '默认模型不能为空' }
    }
    patch.model = source.model.trim()
  }

  if ('autoSaveDir' in source) {
    if (!isFilledString(source.autoSaveDir)) {
      return { ok: false, code: 'bad-auto-save-dir', message: '自动保存目录不能为空' }
    }
    patch.autoSaveDir = source.autoSaveDir.trim()
  }

  if ('extraJson' in source) {
    const value = source.extraJson
    if (typeof value !== 'string') {
      return { ok: false, code: 'bad-extra-json', message: '额外参数必须是字符串' }
    }
    if (value.trim() !== '') {
      let parsed: unknown
      try {
        parsed = JSON.parse(value)
      } catch (error) {
        return {
          ok: false,
          code: 'bad-extra-json',
          message: `额外参数不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
        }
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { ok: false, code: 'bad-extra-json', message: '额外参数必须是一个 JSON 对象' }
      }
    }
    patch.extraJson = value
  }

  if ('timeoutSec' in source) {
    const value = source.timeoutSec
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, code: 'bad-timeout', message: '超时必须是数字（秒）' }
    }
    if (value < MIN_TIMEOUT_SEC || value > MAX_TIMEOUT_SEC) {
      return {
        ok: false,
        code: 'bad-timeout',
        message: `超时需在 ${MIN_TIMEOUT_SEC}–${MAX_TIMEOUT_SEC} 秒之间`,
      }
    }
    patch.timeoutSec = Math.round(value)
  }

  if ('outputFormat' in source) {
    if (!isOutputFormat(source.outputFormat)) {
      return { ok: false, code: 'bad-output-format', message: `输出格式只能是 ${OUTPUT_FORMATS.join(' / ')}` }
    }
    patch.outputFormat = source.outputFormat
  }

  if ('reverseSkillDir' in source) {
    const value = source.reverseSkillDir
    if (typeof value !== 'string') {
      return { ok: false, code: 'bad-skill-dir', message: '技能目录必须是字符串' }
    }
    const trimmed = value.trim()
    if (trimmed.length > MAX_REVERSE_SKILL_DIR_CHARS) {
      return { ok: false, code: 'bad-skill-dir', message: `技能目录太长（上限 ${MAX_REVERSE_SKILL_DIR_CHARS} 字符）` }
    }
    if (/[\r\n]/.test(trimmed)) {
      return { ok: false, code: 'bad-skill-dir', message: '技能目录不能包含换行' }
    }
    patch.reverseSkillDir = trimmed
  }

  if ('reverseSkillDropSections' in source) {
    const value = source.reverseSkillDropSections
    if (!Array.isArray(value)) {
      return { ok: false, code: 'bad-skill-drop', message: '裁章节清单必须是数组' }
    }
    if (value.length > MAX_DROP_SECTIONS) {
      return { ok: false, code: 'bad-skill-drop', message: `最多裁 ${MAX_DROP_SECTIONS} 个章节` }
    }
    for (const item of value) {
      if (typeof item !== 'string') {
        return { ok: false, code: 'bad-skill-drop', message: '裁章节清单里只能是字符串' }
      }
      const trimmed = item.trim()
      if (/[\r\n]/.test(trimmed)) {
        return { ok: false, code: 'bad-skill-drop', message: '章节标题不能包含换行' }
      }
      if (trimmed.length > MAX_DROP_SECTION_CHARS) {
        return { ok: false, code: 'bad-skill-drop', message: `章节标题太长（上限 ${MAX_DROP_SECTION_CHARS} 字符）` }
      }
    }
    patch.reverseSkillDropSections = value.map((item) => (item as string).trim()).filter((item) => item !== '')
  }

  return { ok: true, patch }
}

/** 磁盘上的配置读盘结果。 */
export interface ConfigReadResult {
  settings: Settings
  /** 明文 Key；未配置时是空串。**绝不能进 HTTP 响应**。 */
  apiKey: string
  /** 配置文件是否存在。 */
  existed: boolean
  /** 文件存在但解析失败时，改名备份的落地路径。 */
  backupPath?: string
}

/**
 * 读配置。
 *
 * 文件不存在 = 首次使用，返回默认值（不写盘，避免「装完插件就凭空多一个文件」）。
 * 文件损坏 = 改名备份 + 返回默认值：宁可用户重填一次，也不要让面板卡在报错上，
 * 同时**不销毁**原始内容，方便事后查。
 * @returns 配置 + 明文 Key + 是否存在。
 */
export async function readConfig(): Promise<ConfigReadResult> {
  const file = configFilePath()
  let text: string
  try {
    text = await readFile(file, 'utf8')
  } catch {
    return { settings: { ...DEFAULT_SETTINGS }, apiKey: '', existed: false }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    const backupPath = `${file}.corrupt-${Date.now()}`
    try {
      await rename(file, backupPath)
    } catch {
      // 备份失败不影响返回默认值。
    }
    return { settings: { ...DEFAULT_SETTINGS }, apiKey: '', existed: false, backupPath }
  }

  const source = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Record<string, unknown>
  const apiKey = typeof source.apiKey === 'string' ? source.apiKey : ''
  return { settings: coerceSettings(source), apiKey, existed: true }
}

/**
 * 落盘配置（原子写：先写同目录临时文件再 rename）。
 *
 * 为什么原子：这个进程和用户的手可能同时碰这个文件；`rename` 在同分区上是原子的，
 * 于是任何时刻读到的都是「旧的完整版本」或「新的完整版本」，不会读到半截 JSON。
 * @param settings - 完整配置。
 * @param apiKey - 明文 Key（空串 = 未配置）。
 */
export async function writeConfig(settings: Settings, apiKey: string): Promise<void> {
  const home = imagegenHome()
  await mkdir(home, { recursive: true })

  const payload = {
    version: CONFIG_VERSION,
    updatedAt: new Date().toISOString(),
    apiKey,
    ...settings,
  }
  const file = configFilePath()
  const temp = `${file}.tmp`

  await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  await rename(temp, file)

  // 权限收紧（best-effort）。Windows 上 chmod 基本是空操作 —— NTFS 的实际 ACL
  // 不由 POSIX mode 表达。真正的保护是「这台机器只有老板一个用户 + 文件在个人目录
  // 下」，README 里已经写明，不要在这里假装做到了。
  try {
    await chmod(home, 0o700)
    await chmod(file, 0o600)
  } catch {
    // 不影响功能。
  }
}

/**
 * Key 掩码。
 *
 * 保留头部 6 位（`sk-or-` 这种前缀不足以还原 Key）+ 尾部 4 位，让用户能对上号，
 * 但任何拿到掩码的人都复原不出明文。
 * @param apiKey - 明文 Key。
 * @returns 掩码；未配置时是空串。
 */
export function maskKey(apiKey: string): string {
  if (apiKey === '') return ''
  // 短 Key 以前会把整串当前缀回显（"sk-123" → "sk-123••••••••"），掩码等于没遮。
  // 长度不足以拆出「头 + 尾」时只给固定掩码，不泄漏任何字符。
  if (apiKey.length <= 6) return '••••'
  const head = apiKey.slice(0, 6)
  const tail = apiKey.length > 12 ? apiKey.slice(-4) : ''
  return `${head}••••••••${tail}`
}

/**
 * 组装下发给浏览器的配置视图。
 *
 * **唯一**允许离开宿主进程的配置形态 —— 明文 Key 在返回类型里根本没有位置，
 * 所以「不小心回传明文」在类型上就写不出来。
 * @param settings - 配置字段。
 * @param apiKey - 明文 Key（只用来算 hasKey / keyHint）。
 * @returns 可安全下发的视图。
 */
export function publicConfig(settings: Settings, apiKey: string): PublicConfig {
  return {
    ...settings,
    hasKey: apiKey !== '',
    keyHint: maskKey(apiKey),
  }
}
