/**
 * 客户端首帧兜底配置。
 *
 * **宿主才是权威** —— 真配置在 `~/.dsh/dsh-creative-panel/config.json`，由
 * `src/config-store.ts` 读写。这一份只解决一件事：面板挂载后到宿主配置回来之间
 * 有几十毫秒，没有它页头会闪一下「模型 未选择」，版式会跳。
 *
 * 字段清单必须与宿主 `src/config-store.ts` 的 `Settings` 一致 ——
 * `scripts/host-check.mjs` 会拿两半边的产物做一次字面比对，防止只改一边。
 */
import type { PanelConfig } from './types.ts'

/** 未配置时的默认值（`hasKey: false` → 首帧按「未配置」渲染）。 */
export const DEFAULT_CONFIG: PanelConfig = {
  protocol: 'openrouter',
  baseUrl: 'https://openrouter.ai/api/v1',
  hasKey: false,
  keyHint: '',
  model: 'google/gemini-3-pro-image',
  // 空 = 首帧先按「不自动另存」渲染，宿主那份真实默认值到达后即覆盖它。
  // v0.1.0 这里硬编码过作者本机路径，已移除：它既泄漏本机目录结构，在别的机器上也是无效路径。
  autoSaveDir: '',
  // 与宿主出厂默认（配置版本 2）逐字一致：只留路由偏好。
  // `background` / `output_compression` 已从默认里删掉 —— 面板上有了这两项的控件，
  // 而「额外参数」是最后无条件合并的，默认里留着就会把用户选的值永久压回旧值。
  extraJson: '{\n  "provider": { "sort": "price" }\n}',
  timeoutSec: 180,
  outputFormat: 'png',
  // 空 = 默认技能目录（宿主解析）；首帧不需要知道具体路径。
  reverseSkillDir: '',
  // 默认裁掉「工作流程」：给本地 agent 的流程步骤，本链路用不上。
  reverseSkillDropSections: ['工作流程'],
}
