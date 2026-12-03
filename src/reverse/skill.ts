/**
 * 技能加载（从 `rules.ts` 迁出）。
 *
 * ## 技能在本链路里的定位
 *
 * 技能（默认 `~/.dsh/skills/image-prompt-reverse`）是**外部资产**：老板会独立升级它，
 * 而它原本是写给「本地 agent」用的 —— 里面有读图工具、保存 txt、回显判定理由这些
 * **流程步骤**，在本链路（宿主直接调模型、结果由界面渲染）里根本用不上，却占了
 * 1563 字符的 system 预算。重构前它排在最前面、占 system 43%，还被当成主模板。
 *
 * 现在它降级为 L4「写作背景」，加载规则三条：
 *
 * 1. **目录可配**（`config.json` 的 `reverseSkillDir`，留空 = 默认目录，支持绝对路径）；
 * 2. **每次反推重新扫描**：`SKILL.md` + `references/*.md`（按文件名排序），技能新增
 *    参考文件自动生效，不写死文件名；
 * 3. **默认裁掉流程章节**（`reverseSkillDropSections`，默认 `['工作流程']`），
 *    按**章节标题**匹配而不是行号 —— 技能升级后的正常章节（结构 / 写作 / 分类）自动保留。
 *
 * 另外剥掉 YAML frontmatter：`name` / `description` 是给 agent 挑技能用的元信息，
 * 对「怎么写提示词」没有作用，留着白占预算（实测 282 字符）。剥掉后 L4 落在 2661 字符，
 * 预算 2800 还剩 139 余量（不剥是 2943，超预算）。
 */
import { readFile, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { readConfig } from '../config-store.ts'

/** 默认技能目录名（`$DSH_HOME/skills/image-prompt-reverse`）。 */
export const DEFAULT_SKILL_DIR = 'image-prompt-reverse'

/** 默认裁掉的章节标题（技能里给本地 agent 用的流程步骤）。 */
export const DEFAULT_DROP_SECTIONS: readonly string[] = ['工作流程']

/** 技能目录解析结果。 */
export interface SkillResolution {
  /** 绝对路径。 */
  dir: string
  /** 来源：配置 / 默认 / 自检覆盖。 */
  source: 'config' | 'default' | 'test'
}

/** 技能里的一个文件。 */
export interface SkillFile {
  /** 相对技能目录的路径，如 `SKILL.md` / `references/prompt-template.md`。 */
  name: string
  /** 文件正文（未裁剪）。 */
  text: string
  /** 字节数。 */
  bytes: number
  /** 超过单文件/总量上限被截断过（2026-12-01 P2-R7）。 */
  truncated?: boolean
}

/** 技能状态（health 与面板角标共用；永不抛错）。 */
export interface SkillStatus extends SkillResolution {
  /** `SKILL.md` 读到了就算就位。 */
  ready: boolean
  files: Array<{ name: string; bytes: number }>
  totalBytes: number
  /** `SKILL.md` 的 mtime（毫秒）；拿不到就是 0。 */
  updatedAt: number
  /**
   * 当前生效的「裁掉哪些章节」清单。
   *
   * 放在状态里不只是给界面看：它同时是「宿主加载的是哪一版构建」的指纹 ——
   * 补这个字段之前的构建没有它（真机验证时用它一眼确认新代码已加载）。
   */
  dropSections: string[]
}

/** 一节被裁掉的结果。 */
export interface DroppedSection {
  /** 章节标题（不含 `## `）。 */
  title: string
  /** 被裁掉的字符数。 */
  chars: number
}

/** 一次加载的产物（L4 层直接用）。 */
export interface SkillBundle {
  status: SkillStatus
  /** 已裁剪的正文（各文件之间用 `\n\n---\n\n` 分隔；缺技能时为空串）。 */
  text: string
  /** 实际参与拼装的文件与字符数。 */
  files: Array<{ name: string; chars: number }>
  /** 被裁掉的章节（排查「为什么技能里那段没进 system」）。 */
  dropped: DroppedSection[]
  /** 裁剪后的总字符数（L4 预算判据）。 */
  chars: number
}

/** 自检用的目录覆盖（生产路径不会设它）。 */
let skillDirOverride: string | undefined

/** 只在自检里用：把技能目录钉死（传 `undefined` 复位）。 */
export function setSkillDirOverrideForTests(dir: string | undefined): void {
  skillDirOverride = dir
}

/** 用户级技能根目录：`$DSH_HOME/skills`（默认 `~/.dsh/skills`）。 */
function skillsRoot(): string {
  const home = process.env.DSH_HOME ?? path.join(homedir(), '.dsh')
  return path.join(home, 'skills')
}

/**
 * 技能正文的体量上限（2026-12-01 P2-R7）。
 *
 * 旧实现把 `SKILL.md` + 所有 `references/*.md` **全文**拼进 system，没有上限；超预算
 * 只在宿主日志里 warn 一句，而需求 FR-5 写的是「超预算不是警告，是失败」。
 * 技能升级膨胀、或 `reverseSkillDir` 指到一个大目录时，system 能涨到几万字符 ——
 * 结果是上游 400 / 成本上升，界面只显示「反推失败」。
 */
const MAX_SKILL_FILE_BYTES = 256 * 1024

/** 一次反推最多拼进来的技能正文总量。 */
const MAX_SKILL_TOTAL_BYTES = 512 * 1024

/** 读一段文本，读不到就返回空串（技能缺失不该让路由 500）。 */
async function readTextSafe(file: string): Promise<string> {
  try {
    return await readFile(file, 'utf8')
  } catch {
    return ''
  }
}

/**
 * 超限就截断（按字符，字符数恒 ≤ 字节数，不会把多字节字符切坏）。
 * @param text - 原文。
 * @param limit - 字节上限（这里按字符近似，偏保守）。
 * @returns 截断后的文本与是否动过刀。
 */
function capText(text: string, limit: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= limit) return { text, truncated: false }
  return { text: `${text.slice(0, limit)}\n\n（已截断：原文超过 ${limit} 字节上限）`, truncated: true }
}

/** 解析技能目录（每次反推都重新解析 —— 改配置无需重启）。 */
export async function resolveSkillDir(): Promise<SkillResolution> {
  if (skillDirOverride !== undefined) return { dir: skillDirOverride, source: 'test' }
  let configured = ''
  try {
    const config = await readConfig()
    configured = config.settings.reverseSkillDir.trim()
  } catch {
    // 配置读不到不是反推的硬失败：回落到默认技能目录。
    configured = ''
  }
  if (configured !== '') {
    return {
      dir: path.isAbsolute(configured) ? configured : path.join(skillsRoot(), configured),
      source: 'config',
    }
  }
  return { dir: path.join(skillsRoot(), DEFAULT_SKILL_DIR), source: 'default' }
}

/**
 * 读技能正文：`SKILL.md` + `references/*.md`（按文件名排序）。
 *
 * 为什么不写死那两个 references 文件名：技能升级会增删 references，写死就等于
 * 「技能升级了插件却还在读旧文件」。
 */
export async function readSkillFiles(dir: string): Promise<SkillFile[]> {
  const files: SkillFile[] = []
  let total = 0
  /** 按总量上限收一段：单文件先截断，再把这份的总量控制住。 */
  const push = (name: string, raw: string): void => {
    const capped = capText(raw, MAX_SKILL_FILE_BYTES)
    const remaining = MAX_SKILL_TOTAL_BYTES - total
    if (remaining <= 0) return
    const final = Buffer.byteLength(capped.text, 'utf8') > remaining
      ? capText(capped.text, remaining)
      : capped
    const bytes = Buffer.byteLength(final.text, 'utf8')
    if (bytes === 0) return
    total += bytes
    files.push({ name, text: final.text, bytes, ...final.truncated ? { truncated: true } : {} })
  }

  const skill = await readTextSafe(path.join(dir, 'SKILL.md'))
  if (skill !== '') push('SKILL.md', skill)

  let names: string[] = []
  try {
    names = (await readdir(path.join(dir, 'references')))
      .filter((name) => name.toLowerCase().endsWith('.md'))
      .sort()
  } catch {
    names = []
  }
  for (const name of names) {
    const text = await readTextSafe(path.join(dir, 'references', name))
    if (text === '') continue
    push(`references/${name}`, text)
  }
  return files
}

/** 读技能状态（目录 / 文件 / 字节 / mtime）。 */
export async function skillStatus(): Promise<SkillStatus> {
  const resolution = await resolveSkillDir()
  const files = await readSkillFiles(resolution.dir)
  let updatedAt = 0
  try {
    updatedAt = (await stat(path.join(resolution.dir, 'SKILL.md'))).mtimeMs
  } catch {
    updatedAt = 0
  }
  return {
    ...resolution,
    dropSections: await resolveDropSections(),
    ready: files.some((file) => file.name === 'SKILL.md'),
    files: files.map((file) => ({ name: file.name, bytes: file.bytes })),
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
    updatedAt,
  }
}

/** 剥掉 YAML frontmatter（`---` 包起来的元信息块）。 */
export function stripFrontmatter(text: string): string {
  const match = /^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n?/.exec(text)
  return match === null ? text : text.slice(match[0].length)
}

/**
 * 按章节标题裁掉一节。
 *
 * 匹配 `## <标题>` 起、到下一个同级 `## ` 之前（不含）为止。按标题匹配的好处：
 * 技能升级后章节顺序变了、新增了别的章节，这条裁剪依然指得准；写行号就会错位。
 *
 * @returns 裁剪后的正文 + 被裁掉的字符数（没命中返回 0）。
 */
export function dropSection(text: string, title: string): { text: string; chars: number } {
  const lines = text.split('\n')
  const header = `## ${title}`
  const start = lines.findIndex((line) => line.trim() === header)
  if (start < 0) return { text, chars: 0 }
  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^##\s+/.test(lines[index])) {
      end = index
      break
    }
  }
  const removed = lines.slice(start, end).join('\n')
  const kept = [...lines.slice(0, start), ...lines.slice(end)].join('\n')
  // 裁完可能留下连续空行，压一下（省预算，也不影响可读性）。
  return { text: kept.replace(/\n{3,}/g, '\n\n').trimEnd() + '\n', chars: removed.length }
}

/** 读配置里的裁剪清单（读不到就用默认）。 */
export async function resolveDropSections(): Promise<string[]> {
  try {
    const config = await readConfig()
    const configured = config.settings.reverseSkillDropSections
    if (Array.isArray(configured)) {
      return configured.map((item) => item.trim()).filter((item) => item !== '')
    }
  } catch {
    // 配置读不到 → 用默认清单。
  }
  return [...DEFAULT_DROP_SECTIONS]
}

/**
 * 加载 L4 用的技能正文（已裁剪 frontmatter + 配置指定的章节）。
 *
 * 缺技能不抛错、不阻断反推：返回空正文 + `status.ready === false`，
 * 由界面红字提示「质量会退化」（需求 FR-6.4）。
 *
 * @param dropSections - 覆盖裁剪清单（自检用；不传则读配置）。
 */
export async function loadSkillForPrompt(dropSections?: readonly string[]): Promise<SkillBundle> {
  const status = await skillStatus()
  const sections = dropSections === undefined ? await resolveDropSections() : [...dropSections]
  const parts: string[] = []
  const files: Array<{ name: string; chars: number }> = []
  const dropped: DroppedSection[] = []

  for (const file of await readSkillFiles(status.dir)) {
    let text = file.text
    // frontmatter 只剥 SKILL.md（references 是正文，不该有 frontmatter）。
    if (file.name === 'SKILL.md') text = stripFrontmatter(text)
    for (const title of sections) {
      const result = dropSection(text, title)
      if (result.chars > 0) {
        text = result.text
        dropped.push({ title: `${file.name} §${title}`, chars: result.chars })
      }
    }
    const trimmed = text.trim()
    if (trimmed === '') continue
    files.push({ name: file.name, chars: trimmed.length })
    parts.push(trimmed)
  }

  const text = parts.join('\n\n---\n\n')
  return { status, text, files, dropped, chars: text.length }
}
