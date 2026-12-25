/**
 * golden 快照固定参数（2026-12-19 新模型）。
 *
 * 判据仍是「system 逐字节可比」：参数固定在这里，技能固定用 `scripts/golden/skill-fixture`。
 * 覆盖新模型的语义面：
 *  00 默认（人物 + 四部位原图 + NSFW 不处理）
 *  01 只换脸（参考图 1 = 主参考图（脸））
 *  02 换脸 + 换服装，共用主参考图 1（设计稿核心样例）
 *  03 换脸 + 换服装单独参考图（1 主参考图（脸） / 2 服装参考图）
 *  04 四部位全参考图（1 主参考图（脸·服装） / 2 身材参考图 / 3 姿势参考图）
 *  05 只换服装（没有脸，参考图 1 = 服装参考图）
 *  06 没人用主参考图：服装单独 / 姿势单独，编号从 1 起、按服装→姿势
 *  07 换脸自填（无参考图计划 + 自填口径）
 *  08 四部位全自填（最长「自填」组合）
 *  09 轻度 NSFW + 只换脸
 * 10 中度 NSFW + 换姿势（姿势单独参考图）
 * 11 非人物纯复刻
 * 12 非人物 + 修改要求
 * 13 P14 混合：脸自填 / 身材单独参考图 / 服装自填 / 姿势原图 / 中度 NSFW
 *
 * 固定文本里的用户自填只用短句；12 条口径本身由 rules-check 逐条断言。
 */

function part(source, text = '', ownRef = false) {
  return { source, text, ownRef }
}

/** 人物参数（未给部位 = 原图）。 */
function person(parts = {}, nsfw = '') {
  return {
    subject: 'person',
    parts: {
      face: parts.face ?? part('original'),
      body: parts.body ?? part('original'),
      clothing: parts.clothing ?? part('original'),
      pose: parts.pose ?? part('original'),
    },
    modifyText: '',
    nsfw,
  }
}

/** 非人物参数。 */
function other(modifyText = '') {
  return {
    subject: 'other',
    parts: {
      face: part('original'),
      body: part('original'),
      clothing: part('original'),
      pose: part('original'),
    },
    modifyText,
    nsfw: '',
  }
}

export const CASES = [
  { name: '00-default', note: '默认：人物 + 四部位保留原图 + NSFW 不处理', options: person() },
  { name: '01-face-ref', note: '只换脸：1 张参考图 = 主参考图（脸）', options: person({ face: part('reference') }) },
  { name: '02-face-clothing-shared', note: '换脸 + 换服装（共用主参考图 1）——设计稿核心样例', options: person({ face: part('reference'), clothing: part('reference') }) },
  { name: '03-clothing-own-ref', note: '换脸 + 换服装（服装勾单独参考图）：1 主参考图（脸） / 2 服装参考图', options: person({ face: part('reference'), clothing: part('reference', '', true) }) },
  { name: '04-all-ref', note: '四部位全参考图：1 主参考图（脸·服装） / 2 身材参考图 / 3 姿势参考图', options: person({ face: part('reference'), body: part('reference', '', true), clothing: part('reference'), pose: part('reference', '', true) }) },
  { name: '05-clothing-only-ref', note: '只换服装：没有脸，参考图 1 = 服装参考图；无锁脸/无身份锁', options: person({ clothing: part('reference') }) },
  { name: '06-own-refs-no-main', note: '没人用主参考图：服装单独 = 参考图 1，姿势单独 = 参考图 2', options: person({ clothing: part('reference', '', true), pose: part('reference', '', true) }) },
  { name: '07-face-text', note: '换脸自填：无参考图计划、不发锁脸句、按用户意图扩写', options: person({ face: part('text', '鹅蛋脸、高鼻梁、冷白皮、锁骨发') }) },
  { name: '08-all-text', note: '四部位全自填：最长自填组合（无参考图）', options: person({ face: part('text', '鹅蛋脸'), body: part('text', '高挑匀称'), clothing: part('text', '白衬衫'), pose: part('text', '侧身站立') }) },
  { name: '09-nsfw-mild', note: '轻度 NSFW + 只换脸：沿用旧 L1 口径', options: person({ face: part('reference') }, 'mild') },
  { name: '10-nsfw-moderate-pose-ref', note: '中度 NSFW + 换姿势（单独参考图）：中等长度 NSFW 组合', options: person({ pose: part('reference', '', true) }, 'moderate') },
  { name: '11-other-copy', note: '非人物纯复刻：无参考图句、无四部位口径、无 NSFW', options: other() },
  { name: '12-other-modify', note: '非人物 + 修改要求：只改点到部分，其余照原图', options: other('改成油画风格，背景换成海边黄昏，主色调压成暖橙') },
  { name: '13-mixed-own-text', note: 'P14 混合：脸自填 / 身材单独参考图 / 服装自填 / 姿势原图 / 中度 NSFW', options: person({ face: part('text', '鹅蛋脸、高鼻梁'), body: part('reference', '', true), clothing: part('text', '米白针织衫') }, 'moderate') },
]
