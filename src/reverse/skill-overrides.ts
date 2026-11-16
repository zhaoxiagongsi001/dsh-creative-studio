/**
 * L3 冲突裁决：**技能被吊销的描写权登记表**。
 *
 * ## 为什么是一张表而不是一句提醒
 *
 * 技能（`~/.dsh/skills/image-prompt-reverse`）是外部资产，会独立升级。它是「复刻范式」：
 * 要求把画面**描述清楚**（量化参数、服饰具体、五官细致）。而换人/换衣/换姿势是
 * 「替换范式」：被替换的维度必须**留白 + 写归属句**。两种范式在被替换的维度上天然对立，
 * 重构前唯一的优先级声明只有 76 字，模型只能在「技能让写」和「口径让不写」之间二选一 ——
 * 这正是「出图又回到原图」的根因。
 *
 * 所以冲突不能靠一句「以口径为准」了事，必须**逐条点名**：技能里哪一条被吊销、
 * 为什么。这张表就是那份点名清单，它同时是：
 *
 * 1. L3 层的正文来源（`layers.ts` 只负责排版）；
 * 2. 自检断言的依据（每条都要真的出现在 system 里，见 `rules-check`）；
 * 3. 技能升级后的对照表（新技能多一条「必须写百分比」，就往这里加一条，然后断言拦住）。
 *
 * `when` 为空 = 恒定吊销（与模式无关）。
 */
import type { DimensionId, Mark, TaskMode } from './spec.ts'

/** 一条静态吊销规则。 */
export interface SkillOverrideRule {
  /** 被吊销的技能条目（点名到技能里的哪一条写法）。 */
  skillEntry: string
  /** 为什么吊销。 */
  reason: string
  /** 生效条件：任务模式 + 维度标记。都为空 = 恒发生效。 */
  when?: {
    /** 只在这些任务模式下吊销。 */
    mode?: TaskMode
    /** 只在这些维度达到指定标记时吊销。 */
    dimensions?: Array<{ dimension: DimensionId; mark: Mark }>
  }
  /**
   * 对应需求 §FR-5 L3 的五类冲突之一。
   *
   * `quantify` 量化描述 / `subject` 1-Subject 服饰写法 / `segment` 段号含义 /
   * `tooling` 工具步骤 / `heading` 标题格式 / `copy-language` 复刻语言。
   */
  kind: 'quantify' | 'subject' | 'segment' | 'tooling' | 'heading' | 'copy-language'
}

/** L3 登记表（顺序即 system 里的顺序）。 */
export const SKILL_OVERRIDE_RULES: readonly SkillOverrideRule[] = [
  {
    kind: 'copy-language',
    skillEntry: '复刻语言：「高度还原」「完全按原图」「逐像素还原」',
    reason: '替换模式下被替换维度不由文字决定，写复刻语言会让模型回到原图',
    when: { mode: 'replace' },
  },
  {
    kind: 'subject',
    skillEntry: '1-Subject 面部小节：五官、脸型、肤色的具体描述',
    reason: '面部由参考图决定，正文只写归属句，不写具体五官',
    when: { dimensions: [{ dimension: 'face', mark: 'REPLACE' }] },
  },
  {
    kind: 'subject',
    skillEntry: '1-Subject 服饰小节：服装款式 / 面料 / 图案 / 配色的具体描述',
    reason: '服装由参考图决定，正文只写归属句，不写原图那件衣服',
    when: { dimensions: [{ dimension: 'clothing', mark: 'REPLACE' }] },
  },
  {
    kind: 'subject',
    skillEntry: '1-Subject 姿态小节：重心、肢体角度、手部动作的具体描述',
    reason: '姿态由参考图决定，正文只写归属句，不写原图姿态细节',
    when: { dimensions: [{ dimension: 'pose', mark: 'REPLACE' }] },
  },
  {
    kind: 'quantify',
    skillEntry: '量化描述：hex 色值、百分比、像素级尺寸、精确焦段数字',
    reason: '目标模型对精确数值不敏感，一律降级为定性词（米白 / 大面积 / 强主光）',
  },
  {
    kind: 'segment',
    skillEntry: '段号含义：技能里的「6 段」指它的模板字段，不是本输出协议的 # 0–# 6',
    reason: '输出协议以本系统的 # 0–# 6 为准，段号不得自行改写',
  },
  {
    kind: 'tooling',
    skillEntry: '工具步骤：read_image 读图、save_prompt.py 保存 txt、回显判定理由',
    reason: '本链路由宿主直接调模型，不经过本地 agent 工具，这些步骤不适用',
  },
  {
    kind: 'heading',
    skillEntry: '标题格式：按技能自拟标题或增删字段',
    reason: '必须严格使用 # 0–# 6 六个标题，标题保留英文括注',
  },
]

/** 渲染后的一条覆盖声明。 */
export interface OverrideEntry {
  skillEntry: string
  reason: string
}

/**
 * 按当前 Δ 过滤出真正生效的吊销条目。
 *
 * @param mode - 任务模式（复刻 / 替换）。
 * @param dimensions - 各维度标记。
 */
export function overridesFor(
  mode: TaskMode,
  dimensions: ReadonlyArray<{ dimension: DimensionId; mark: Mark }>,
): OverrideEntry[] {
  const active: OverrideEntry[] = []
  for (const rule of SKILL_OVERRIDE_RULES) {
    const when = rule.when
    if (when !== undefined) {
      if (when.mode !== undefined && when.mode !== mode) continue
      if (when.dimensions !== undefined) {
        const hit = when.dimensions.every((condition) =>
          dimensions.some((item) => item.dimension === condition.dimension && item.mark === condition.mark))
        if (!hit) continue
      }
    }
    active.push({ skillEntry: rule.skillEntry, reason: rule.reason })
  }
  return active
}

/** 恒定生效的那几条（与模式无关，断言用）。 */
export const ALWAYS_OVERRIDDEN: readonly SkillOverrideRule[] = SKILL_OVERRIDE_RULES.filter(
  (rule) => rule.when === undefined,
)
