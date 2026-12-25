/**
 * 反推参数区的**界面层**（2026-12-19 重构）。
 *
 * 职责只剩：把新参数模型（`src/reverse/params.ts`）的选项存到浏览器里、读回来。
 * 选项本身的合法性 / 默认值 / 等价比较都在 `params.ts`；参考图编号在 `plan.ts`；
 * 这里不重复实现任何一条规则。
 *
 * 旧的 `reverse-ui.ts`（档位行 / 建议卡折叠 / 高级摘要）随旧参数一起删除。
 */
import {
  coerceReverseOptions,
  defaultReverseOptions,
  optionsEquivalent,
  type ReverseOptions,
} from '../reverse/params.ts'

/**
 * 新参数的本地存档键（v2）。
 *
 * 旧快照里的 `options` 是 A1/B2… 那一套，无法逐项换算；新界面不读它，
 * 也不往 snapshot 里写旧档位。后台切换数据层时再统一旧键的去留。
 */
export const REVERSE_OPTIONS_KEY = 'dsh-creative.reverse.options.v2'

function storage(): Storage | undefined {
  try {
    if (typeof localStorage === 'undefined') return undefined
    return localStorage
  } catch {
    return undefined
  }
}

/** 读回上次的新参数；没存过 / 读坏了 = 默认（人物 + 四部位保留原图 + NSFW 不处理）。 */
export function loadReverseUiOptions(): ReverseOptions {
  const store = storage()
  if (store === undefined) return defaultReverseOptions()
  try {
    const raw = store.getItem(REVERSE_OPTIONS_KEY)
    return raw === null ? defaultReverseOptions() : coerceReverseOptions(JSON.parse(raw))
  } catch {
    return defaultReverseOptions()
  }
}

/** 存一份新参数；配额满 / 被禁用时静默失败（参数不是必须持久化的东西）。 */
export function saveReverseUiOptions(options: ReverseOptions): void {
  const store = storage()
  if (store === undefined) return
  try {
    store.setItem(REVERSE_OPTIONS_KEY, JSON.stringify(options))
  } catch {
    // 存不下只影响下次是否记得，不该打断界面。
  }
}

/** 新选项是否等价（「参数已改，正文是上一次的」标记用；实现在 params.ts）。 */
export { optionsEquivalent }
