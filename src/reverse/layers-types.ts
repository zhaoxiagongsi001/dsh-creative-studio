/**
 * 分层相关的纯类型（单独一个文件，避免 `layers.ts` ↔ `compose.ts` 互相 import 成环）。
 */

/** 层的 id（顺序即优先级，见 `layers.ts` 的 `LAYER_ORDER`）。 */
export type LayerId = 'L0' | 'L1' | 'L2' | 'L3' | 'L2b' | 'L4' | 'L5'

/** 一层渲染结果。 */
export interface SystemLayer {
  id: LayerId
  /** 层标题（拼进 `【L2 变更指令】` 标记）。 */
  title: string
  /** 该层正文（不含标记）。 */
  body: string
  /** 正文字符数。 */
  chars: number
  /** 该层预算。 */
  budget: number
}
