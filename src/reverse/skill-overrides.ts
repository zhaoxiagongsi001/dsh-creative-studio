/**
 * L3 冲突裁决：技能被吊销的描写权（2026-12-19 按「部位来源」重写）。
 *
 * 技能（`~/.dsh/skills/image-prompt-reverse`）是外部资产，会独立升级。它是「复刻范式」：
 * 要求把画面描述清楚（量化参数、服饰具体、五官细致）。而参考图接管 / 自填的部位不能再由
 * 技能自由发挥 —— 否则「归属句」和「具体描写」两套说法会在同一份 system 里打架。
 *
 * 新模型下登记表不再按 A/B/C 档位写 `when`，只看当前选项：
 *   · 参考图接管的部位 → 吊销技能对该部位的具体描写，只写归属句；
 *   · 自填的部位 → 吊销技能的「自由发挥」，以用户文字为准；
 *   · 有部位被替换 / 自填 / 修改时 → 吊销「完全按原图」这类复刻语言（只针对被改的部位）；
 *   · 量化 / 段号 / 工具步骤 / 标题格式四条恒定吊销。
 */
import { PART_IDS, PART_SPECS, partOf, type PartId, type ReverseOptions } from './params.ts'
import { planReferences, referenceIndexOf, type ReferencePlanEntry } from './plan.ts'

/** 渲染后的一条覆盖声明（L3 只打印 skillEntry）。 */
export interface OverrideEntry {
  skillEntry: string
  reason: string
}

/** 技能里的部位小节名（1-Subject 下）。 */
const SKILL_SECTION: Record<PartId, string> = {
  face: '面部',
  body: '身材',
  clothing: '服饰',
  pose: '姿态',
}

/** 该部位在技能里通常会被具体描写的项（吊销时点名用）。 */
const SKILL_DETAIL: Record<PartId, string> = {
  face: '五官、脸型、肤色',
  body: '体型、肩宽、骨架',
  clothing: '服装款式 / 面料 / 图案 / 配色',
  pose: '重心、肢体角度、手部动作',
}

/** 恒定吊销的四条（与模式 / 部位来源无关）。 */
const ALWAYS_RULES: readonly OverrideEntry[] = [
  {
    skillEntry: '量化描述：hex 色值、百分比、像素级尺寸、精确焦段数字',
    reason: '目标模型对精确数值不敏感，一律降级为定性词（米白 / 大面积 / 强主光）',
  },
  {
    skillEntry: '段号含义：技能里的「6 段」指它的模板字段，不是本输出协议的 # 0–# 6',
    reason: '输出协议以本系统的 # 0–# 6 为准，段号不得自行改写',
  },
  {
    skillEntry: '工具步骤：read_image 读图、save_prompt.py 保存 txt、回显判定理由',
    reason: '本链路由宿主直接调模型，不经过本地 agent 工具，这些步骤不适用',
  },
  {
    skillEntry: '标题格式：按技能自拟标题或增删字段',
    reason: '必须严格使用 # 0–# 6 六个标题，标题保留英文括注',
  },
]

const COPY_LANGUAGE: OverrideEntry = {
  skillEntry: '复刻语言：「高度还原」「完全按原图」「逐像素还原」（只针对被替换或自填的部位）',
  reason: '被替换的部位不由原图文字决定，写复刻语言会让模型回到原图',
}

function partOverrides(options: ReverseOptions, plan: readonly ReferencePlanEntry[]): OverrideEntry[] {
  const out: OverrideEntry[] = []
  for (const id of PART_IDS) {
    const option = partOf(options, id)
    const section = SKILL_SECTION[id]
    if (option.source === 'reference') {
      const ref = referenceIndexOf(plan, id)
      out.push({
        skillEntry: `1-Subject ${section}小节：${SKILL_DETAIL[id]}的具体描述（只写参考图 ${ref ?? 1} 的归属句）`,
        reason: `${PART_SPECS[id].noun}由参考图决定，正文只写归属句，不写具体内容`,
      })
    } else if (option.source === 'text') {
      out.push({
        skillEntry: `1-Subject ${section}小节：按技能自由发挥的${section}描写（以用户对${PART_SPECS[id].noun}的文字为准）`,
        reason: '用户已用文字指定该部位，技能不得按自己的模板改写用户意图',
      })
    }
  }
  return out
}

/**
 * 按当前选项算出真正生效的吊销条目（顺序即 L3 正文顺序）。
 * @param options - 当前参数（新模型）。
 */
export function overridesFor(options: ReverseOptions): OverrideEntry[] {
  const active: OverrideEntry[] = []
  if (options.subject === 'other') {
    if (options.modifyText.trim() !== '') active.push(COPY_LANGUAGE)
    return [...active, ...ALWAYS_RULES]
  }
  const plan = planReferences(options)
  const changed = PART_IDS.some((id) => partOf(options, id).source !== 'original')
  if (changed) active.push(COPY_LANGUAGE)
  active.push(...partOverrides(options, plan))
  return [...active, ...ALWAYS_RULES]
}

/** 恒定生效的那几条（与模式 / 来源无关，断言用）。 */
export const ALWAYS_OVERRIDDEN: readonly OverrideEntry[] = ALWAYS_RULES

/** 登记表总数（断言 / 排查；旧名字保留给自检用）。 */
export const SKILL_OVERRIDE_RULES = { always: ALWAYS_RULES, partSections: SKILL_SECTION, partDetails: SKILL_DETAIL } as const
