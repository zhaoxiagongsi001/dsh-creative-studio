/**
 * golden 快照的 12 组固定参数。
 *
 * 为什么固定在这里：golden 的判据是「system 逐字节可比」。参数只要有一处随手写，
 * 12 组就不可复现，快照回归等于没有。所以这张表是**唯一**来源：
 * `scripts/golden-check.mjs` 与 `scripts/rules-check.mjs` 都从这里取。
 *
 * 覆盖了什么（12 组正好铺满需要断言的语义面）：
 *  1. 复刻基线（不换人 + B1）
 *  2. 只换衣（不换人 + B2）→ 参考图编号应为 1，角色=服装
 *  3. 只换脸（A1 + B1）→ 编号 1，角色=面部
 *  4. 换脸 + 换衣（A1 + B2）→ 面部 1 / 服装 2
 *  5. 换脸 + 身材、姿态按原图（A2 + C1）
 *  6. 换脸 + 身材 + 姿态跟参考图（A2 + C2）→ 面部 1 / 姿态 2
 *  7. 三项都换（A2 + C2 + B2）→ 面部 1 / 服装 2 / 姿态 3
 *  8. 整身换人（A3）→ 编号 1，角色=人物（脸/身形/姿态同源）
 *  9. 服装自填（B3）
 * 10. 姿态自填（A2 + C3）
 * 11. 锁定 + 建议卡 + NSFW L2（L2 层最长的一种组合）
 * 12. 方言 Gemini（验证方言块与 L5 目标模型行）
 *
 * 方言 Qwen 不入快照，改由 `rules-check` 的字面断言覆盖（见 dialect 段）。
 */

/** 默认锁定维度，与 `persist.ts` 的 `DEFAULT_LOCKS` 一致（2026-11-18 起默认全锁 6 项）。 */
const DEFAULT_LOCKS = ['构图', '光线', '服装', '姿态', '背景', '色调']

/** 一组固定参数。 */
function base(overrides = {}) {
  return {
    person: 'none',
    clothing: 'B1',
    pose: 'C1',
    redraw: 'D1',
    lockStrength: 'strong',
    locks: [...DEFAULT_LOCKS],
    nsfw: '',
    dialect: 'gpt',
    ...overrides,
  }
}

/** 12 组快照用例（`name` 即快照文件名，顺序即执行顺序）。 */
export const CASES = [
  {
    name: '00-default',
    note: '面板默认档（2026-11-18）：只换脸 + 服装原图 + 重绘保守 + 锁脸强 + 全锁 6 项',
    options: base({ person: 'A1' }),
  },
  {
    name: '01-none-b1-gpt',
    note: '复刻基线：不换人 + 服装原图，提示词不该出现「参考图 N」',
    options: base(),
  },
  {
    name: '02-none-b2-gpt',
    note: '只换衣：分工表 1 张，编号 1 = 服装',
    options: base({ clothing: 'B2', clothingText: '' }),
  },
  {
    name: '03-a1-b1-gpt',
    note: '只换脸：分工表 1 张，编号 1 = 面部',
    options: base({ person: 'A1' }),
  },
  {
    name: '04-a1-b2-gpt',
    note: '换脸 + 换衣：面部 1 / 服装 2',
    options: base({ person: 'A1', clothing: 'B2' }),
  },
  {
    name: '05-a2-c1-gpt',
    note: '换脸 + 身材，姿态按原图',
    options: base({ person: 'A2', pose: 'C1' }),
  },
  {
    name: '06-a2-c2-gpt',
    note: '换脸 + 身材 + 姿态跟参考图：面部 1 / 姿态 2',
    options: base({ person: 'A2', pose: 'C2' }),
  },
  {
    name: '07-a2-c2-b2-gpt',
    note: '三项都换：面部 1 / 服装 2 / 姿态 3',
    options: base({ person: 'A2', pose: 'C2', clothing: 'B2' }),
  },
  {
    name: '08-a3-gpt',
    note: '整身换人：只 1 张人物图（脸/身形/姿态同源）',
    options: base({ person: 'A3', pose: 'C1' }),
  },
  {
    name: '09-b3-text-gpt',
    note: '服装自填：FREE 维度，不占参考图编号',
    options: base({ clothing: 'B3', clothingText: '米白细针织长袖圆领，下摆及髋，面料微垂、无图案' }),
  },
  {
    name: '10-a2-c3-gpt',
    note: '姿态自填：FREE 维度，不占参考图编号',
    options: base({
      person: 'A2',
      pose: 'C3',
      poseText: '重心落左脚，躯干侧 45°，双臂自然垂落，看向镜头',
    }),
  },
  {
    name: '11-a1-b1-locks-cards-nsfw-l2',
    note: '锁定 + 建议卡 + NSFW L2：L2 层最长组合',
    options: base({
      person: 'A1',
      redraw: 'D3',
      locks: ['构图', '光线', '服装', '背景'],
      cards: [
        { name: '暖阳胶感', why: '暖调窗光加细颗粒', fragment: '暖调自然光自左侧 45° 斜入，低对比高明度' },
        { name: '雾中逆光', why: '逆光勾边加空气尘雾', fragment: '强逆光自背后高处打入，薄雾形成体积光' },
      ],
      extra: '保持五官不变，皮肤保留真实纹理',
      nsfw: 'L2',
    }),
  },
  {
    name: '12-a1-b2-gemini',
    note: '方言 Gemini：验证方言块与 L5 目标模型行',
    options: base({ person: 'A1', clothing: 'B2', dialect: 'gemini' }),
  },
]

export { DEFAULT_LOCKS }
