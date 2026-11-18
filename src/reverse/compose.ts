/**
 * ② 拼装入口：勾选项 → Δ → 分层 system。
 *
 * 三步模型（老板原话）在这里对齐：
 *
 * ```
 * ① spec 选择 + 图角色  →  Δ（delta.ts）
 * ② Δ → L0–L5 分层拼装  →  system（layers.ts）
 * ③ system + 原图 → 模型（generate.ts）
 * ```
 *
 * 这一层只做编排：不含任何档位字面量，也不含任何口径正文。改语义去 `spec.ts`，
 * 改某层排版去 `layers.ts`，改级联去 `rules.ts`。
 *
 * 产物是**结构化**的（`SystemBundle`）：除了给模型的正文，还带各层字符数（预算断言）、
 * 技能状态（界面角标）、Δ（界面说明与断言）。旧调用方只要字符串，用 `buildSystem()`。
 */
import { buildDelta, type Delta } from './delta.ts'
import { loadSkillForPrompt } from './skill.ts'
import {
  assembleLayers,
  budgetViolations,
  renderL0,
  renderL1,
  renderL2Layer,
  renderL2b,
  renderL3,
  renderL4,
  renderL5,
  SYSTEM_CHAR_LIMIT,
  type BudgetViolation,
  type SystemLayer,
} from './layers.ts'
import { renderL2 } from './rules.ts'
import type { ReverseOptions } from './spec.ts'
import { dialectOf } from './spec.ts'

/** 一次拼装的产物（需求 §5.3）。 */
export interface SystemBundle {
  /** 最终 system（含分层标记）。 */
  text: string
  /** 各层字符数与预算（供断言与日志）。 */
  layers: SystemLayer[]
  /** 技能加载状态（供界面角标与排查）。 */
  skill: { dir: string; files: string[]; totalBytes: number }
  /** 变更表（供界面说明与断言）。 */
  delta: Delta
}

/** 拼装诊断（不阻断，只给日志与自检用）。 */
export interface ComposeDiagnostics {
  /** 超预算的层。 */
  violations: BudgetViolation[]
  /** 各层字符数快照。 */
  chars: Record<string, number>
  /** 总字符数。 */
  total: number
  /** 总长是否超全局上限。 */
  totalOverLimit: boolean
}

/**
 * 拼 system（结构化产物）。
 *
 * @param options - 界面勾选项。
 */
export async function composeSystem(options: ReverseOptions): Promise<SystemBundle> {
  const delta = buildDelta(options)
  const skill = await loadSkillForPrompt()

  const layers: SystemLayer[] = [
    renderL0(),
    renderL1(delta),
    renderL2Layer(renderL2(delta, options)),
    renderL3(delta),
    await renderL2b(),
    renderL4(skill),
    renderL5(dialectOf(options)),
  ]

  return {
    text: assembleLayers(layers),
    layers,
    skill: {
      dir: skill.status.dir,
      files: skill.status.files.map((file) => file.name),
      totalBytes: skill.status.totalBytes,
    },
    delta,
  }
}

/** 只要 system 正文（兼容旧调用方与 `buildSystem` 导出）。 */
export async function buildSystem(options: ReverseOptions): Promise<string> {
  return (await composeSystem(options)).text
}

/** 拼装诊断：预算与总长（`rules-check` 断言用，生产里只写日志）。 */
export function diagnose(bundle: SystemBundle): ComposeDiagnostics {
  const chars: Record<string, number> = {}
  for (const layer of bundle.layers) chars[layer.id] = layer.chars
  return {
    violations: budgetViolations(bundle.layers),
    chars,
    total: bundle.text.length,
    totalOverLimit: bundle.text.length > SYSTEM_CHAR_LIMIT,
  }
}

export { SYSTEM_CHAR_LIMIT }
export type { BudgetViolation, SystemLayer }
