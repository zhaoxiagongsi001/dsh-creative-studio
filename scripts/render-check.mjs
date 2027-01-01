/**
 * dsh-creative-studio 客户端渲染自检（零浏览器、离线、沙箱可跑）。
 *
 * 做法与生图插件同款：用真实 React 的 `renderToStaticMarkup`
 * （不需要 jsdom、不需要 Chromium），把打包后的 `lib/client.js` 装进一个假的
 * `window.__ModuleLoader__`，再把 `apply(ctx)` 注册的组件渲染成 HTML 做断言。
 *
 * 为什么值得写：客户端 bundle 的失败方式是「插件没反应」——壳里看不到任何报错。
 * 这里能在不重启 DSH 的前提下抓到：bundle 没注册、槽位 id 不一致、
 * label 写错、组件首帧抛错、模式切换按钮缺失。
 *
 * 依赖解析：本包刻意不建 node_modules（避免为一款校验工具拉整棵依赖树），
 * react / react-dom 从已验证的样板包 `dsh-prompt-forge` 里取
 * （可用环境变量 DSH_SAMPLE_ROOT 覆盖）。
 *
 * 用法：node scripts/render-check.mjs
 */
import { readFileSync, existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

/** react / react-dom 的解析根：先样板包，再本包（公开 clone 装了 node_modules 就会命中）。 */
const SAMPLES = [
  process.env.DSH_SAMPLE_ROOT || path.join(root, '..', 'dsh-prompt-forge'),
  root,
]

function requireFrom(specifier) {
  const tried = []
  for (const base of SAMPLES) {
    const anchor = path.join(base, 'package.json')
    if (!existsSync(anchor)) { tried.push(`${anchor}（不存在）`); continue }
    try {
      return createRequire(anchor)(specifier)
    } catch (error) {
      tried.push(`${anchor} → ${error?.code ?? error?.message ?? error}`)
    }
  }
  throw new Error(`找不到 ${specifier}。已尝试：\n  ${tried.join('\n  ')}`)
}

const React = requireFrom('react')
const ReactDOMServer = requireFrom('react-dom/server')

// ------------------------------------------------------------------ 断言

const failures = []

function check(name, ok, detail) {
  if (!ok) failures.push(detail === undefined ? name : `${name} —— ${detail}`)
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : `  (${detail})`}`)
}

function checkContains(haystack, needle, name) {
  check(name ?? `包含「${needle}」`, typeof haystack === 'string' && haystack.includes(needle))
}

function checkNotContains(haystack, needle, name) {
  check(name ?? `不包含「${needle}」`, typeof haystack !== 'string' || !haystack.includes(needle))
}

/** 把元素渲染成静态 HTML；抛错也算一条失败，不中断后续检查。 */
function render(element, label) {
  try {
    return ReactDOMServer.renderToStaticMarkup(element)
  } catch (error) {
    check(`${label} 渲染`, false, `抛出 ${error?.message ?? error}`)
    return ''
  }
}

// ------------------------------------------------- 最小 document / window 探针

/** bundle 在浏览器里跑，这里给一个够用的桩（只覆盖 materialize 期会碰到的成员）。 */
globalThis.document = {
  baseURI: 'http://127.0.0.1:1/',
  createElement: () => ({ style: {}, appendChild() {}, setAttribute() {} }),
  head: { appendChild() {} },
  querySelector: () => null,
  querySelectorAll: () => [],
  getElementById: () => null,
  addEventListener() {},
  removeEventListener() {},
}

let loaded = null
globalThis.window = {
  __ModuleLoader__: {
    load(record) { loaded = record },
  },
}

const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const PACKAGE_NAME = manifest.name

const bundleSource = readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')
// classic script：自注册到 window.__ModuleLoader__，用间接 eval 跑。
new Function('window', 'document', bundleSource)(globalThis.window, globalThis.document)

check('bundle 调用了 window.__ModuleLoader__.load', loaded !== null)
if (loaded === null) {
  console.error('\nbundle 没有自注册，后续检查无法进行')
  process.exit(1)
}
check(`bundle id 等于 package.json 的 name（${PACKAGE_NAME}）`, loaded.id === PACKAGE_NAME, loaded.id)

/** 平台种子模块表：本插件只依赖 react。 */
const seeded = { react: React }
const clientExports = loaded.factory((id) => {
  if (seeded[id] !== undefined) return seeded[id]
  throw new Error(`${PACKAGE_NAME}: 运行期请求了未提供的平台模块 "${id}"`)
})

check('导出 apply', typeof clientExports.apply === 'function')
check('导出 inject 数组', Array.isArray(clientExports.inject))
check("inject 声明了 'slots'", clientExports.inject?.includes('slots') === true)
check("PANEL_ID 是 'studio'", clientExports.PANEL_ID === 'studio', clientExports.PANEL_ID)

// ---------------------------------------------------- apply() 的槽位注册

const registrations = []
const stubSlots = {
  register(options, component) {
    registrations.push({ options, component })
    return () => {}
  },
  inject(key, callback) {
    registrations.push({ injected: key })
    return callback()
  },
}

clientExports.apply({ get: (name) => (name === 'slots' ? stubSlots : undefined) })

const sidebar = registrations.find((item) => item.options?.name === 'sidebar.panellist')
const main = registrations.find((item) => item.options?.name === 'main')

check('注册了 sidebar.panellist', sidebar !== undefined)
check('注册了 main', main !== undefined)
check("sidebar.panellist 的 id 是 'studio'", sidebar?.options?.id === 'studio', sidebar?.options?.id)
check('sidebar.panellist 的 order 是 -1（排在「插件」order=0 之上）', sidebar?.options?.order === -1, sidebar?.options?.order)
check(
  'sidebar.panellist 的 label() 返回「图像创作」',
  typeof sidebar?.options?.label === 'function' && sidebar.options.label() === '图像创作',
  typeof sidebar?.options?.label === 'function' ? sidebar.options.label() : sidebar?.options?.label,
)
check("main 的 key 是 'studio'（与侧栏 id 相同 —— 接线靠这个）", main?.options?.key === 'studio', main?.options?.key)
check('侧栏 id 与主区 key 完全一致', sidebar?.options?.id === main?.options?.key)

// 退化路径：slots 不可用时 apply() 不能抛（抛错会把整个 web 启动带下水）。
let degradedThrew = false
try {
  clientExports.apply({ get: () => undefined })
} catch {
  degradedThrew = true
}
check('slots 不可用时 apply() 退化为静默跳过而不是抛出', !degradedThrew)

// --------------------------------------------------------------- 组件渲染

const h = React.createElement

const icon16 = render(h(clientExports.SidebarIcon, { size: 16, active: false }), 'SidebarIcon(16)')
checkContains(icon16, 'width="16"', 'SidebarIcon 用壳下发的 size=16')
checkContains(icon16, 'height="16"', 'SidebarIcon 高度跟随 size')

const icon18 = render(h(clientExports.SidebarIcon, { size: 18, active: true }), 'SidebarIcon(18)')
checkContains(icon18, 'width="18"', 'SidebarIcon 跟随收起态的 size=18')

// M3：默认模式是「图 → 词」，所以首帧渲染的是反推工作区。
const panel = render(h(clientExports.StudioPanel), 'StudioPanel 首帧')
checkContains(panel, '图像创作', '面板标题「图像创作」')
checkContains(panel, '图 → 词', '顶栏有「图 → 词」模式按钮')
checkContains(panel, '词 → 图', '顶栏有「词 → 图」模式按钮')
// 2026-12-25 v0.6.2：顶栏标题旁显示版本号（老板拍板方案 A）。
{
  const versionTag = `v${manifest.version}`
  checkContains(panel, `>${versionTag}</span>`, '顶栏显示当前插件版本号（标题旁版本胶囊）')
  const titleAt = panel.indexOf('>图像创作</span>')
  const versionAt = panel.indexOf(`>${versionTag}</span>`)
  const subAt = panel.indexOf('>参考图 → 六段提示词</span>')
  const modeAt = panel.indexOf('>图 → 词</button>')
  check(
    '版本号位于标题之后、说明文字与模式切换之前',
    titleAt >= 0 && versionAt > titleAt && subAt > versionAt && modeAt > subAt,
    `title=${titleAt} version=${versionAt} sub=${subAt} mode=${modeAt}`,
  )
  checkContains(panel, `title="当前加载的插件版本 ${versionTag}"`, '版本胶囊悬停提示写明「当前加载的插件版本」')
  const studioSrc = readFileSync(path.join(root, 'src', 'client', 'StudioPanel.tsx'), 'utf8')
  check(
    '版本号读共享常量（不写死字面量）',
    /import\s*\{\s*PLUGIN_VERSION\s*\}\s*from\s*['"]\.\.\/shared\/version\.ts['"]/.test(studioSrc) && /v\{PLUGIN_VERSION\}/.test(studioSrc),
  )
  const versionOpen = studioSrc.match(/<span\b[^>]*className=\{styles\.version\}[^>]*>/)?.[0] ?? ''
  check('版本胶囊是只读 span（不是按钮、无交互属性）', versionOpen !== '' && !/onClick|tabIndex|role=|onKey/.test(versionOpen), versionOpen)
  const topBarAt = studioSrc.indexOf('<div className={styles.topBar}')
  const modeBranchAt = studioSrc.indexOf("mode === 'word' ? (")
  const versionSourceAt = studioSrc.indexOf('className={styles.version}')
  check('版本胶囊在顶栏内且位于模式分支之外（两模式共用）', topBarAt >= 0 && versionSourceAt > topBarAt && versionSourceAt < modeBranchAt, `topBar=${topBarAt} version=${versionSourceAt} modeBranch=${modeBranchAt}`)
}
checkContains(panel, '参考图', '左栏有参考图区')
checkContains(panel, '反推参数', '右栏有「反推参数」带（v2 要求的横排布局）')
// 2026-11-07：反推前必须显示当前聊天模型（拿不到时禁用反推，不静默回落）
checkContains(panel, '模型检测中', '参数带显示当前聊天模型探测状态')
checkContains(panel, '模型检测中', '首帧处于模型探测中（不会伪造模型名）')
checkNotContains(panel, 'opencode-go', '界面不出现硬编码兜底模型名')
// 2026-12-19 重构：主体手动二选一 → 人物四部位各自三选一（保留原图 / 参考图 / 自填）+ NSFW 三档。
checkContains(panel, '>主体<', '参数带：主体行存在')
checkContains(panel, '>人物</button>', '参数带：主体可选「人物」')
checkContains(panel, '>非人物</button>', '参数带：主体可选「非人物」')
checkContains(panel, '>换脸<', '参数带：换脸行')
checkContains(panel, '>换身材<', '参数带：换身材行')
checkContains(panel, '>换服装<', '参数带：换服装行')
checkContains(panel, '>换姿势<', '参数带：换姿势行')
checkContains(panel, '>保留原图</button>', '参数带：来源有「保留原图」')
checkContains(panel, '>参考图</button>', '参数带：来源有「参考图」')
checkContains(panel, '>自填</button>', '参数带：来源有「自填」')
checkContains(panel, '>NSFW<', '参数带：NSFW 行存在')
checkContains(panel, '>不处理</button>', '参数带：NSFW 默认档「不处理」')
checkContains(panel, '>轻度</button>', '参数带：NSFW 有「轻度」')
checkContains(panel, '>中度</button>', '参数带：NSFW 有「中度」')
checkContains(panel, '不需要贴参考图', '参数带：默认明确写「不需要贴参考图」')
// 旧档位一个都不能剩（老板 2026-12-19：「全部重构，只保留新要求」）。
checkNotContains(panel, 'A1 只换脸', '旧档位已删：换人 A1')
checkNotContains(panel, 'A2 换脸+身材', '旧档位已删：换人 A2')
checkNotContains(panel, 'A3 全身含姿态', '旧档位已删：换人 A3')
checkNotContains(panel, 'B1 保留原图', '旧档位已删：服装 B1')
checkNotContains(panel, 'B2 跟参考图', '旧档位已删：服装 B2')
checkNotContains(panel, 'B3 自填', '旧档位已删：服装 B3')
checkNotContains(panel, 'C1 保持原图', '旧档位已删：姿态 C1')
checkNotContains(panel, 'D1 保守', '旧档位已删：重绘 D1')
checkNotContains(panel, 'D2 平衡', '旧档位已删：重绘 D2')
checkNotContains(panel, '全部档位说明', '旧「全部档位说明」入口已删')
checkNotContains(panel, '参数影响', '旧「参数影响」常驻条已删')
checkNotContains(panel, '锁脸', '旧「锁脸强度」已删')
checkNotContains(panel, '锁定', '旧「锁定维度」已删')
checkNotContains(panel, '追加要求', '旧「追加要求」已删')
checkNotContains(panel, '方言', '旧「方言」选择器已删')
checkNotContains(panel, '生图时带原图', '参数带不再有「生图时带原图」开关（2026-11-08 删除）')
checkContains(panel, '提示词', '提示词区标题存在（单版，已按老板要求下线三版 tab）')
checkNotContains(panel, '精简版', '不再出现三版 tab 的「精简版」（2026-11-07 下线）')
checkContains(panel, '还没有提示词', '未反推时提示词区为空态')
checkContains(panel, '用这段去生图', '底部有「用这段去生图」交接按钮')
checkNotContains(panel, '宿主路由不可用', '宿主连通时不显示告警条')
checkNotContains(panel, 'undefined', '首帧没有把 undefined 渲染进文本')

// 生图那半仍然可渲染（M1 搬过来的整块，M3 只是换了个地方挂）
const imagePane = render(h(clientExports.ImageGenPanel), 'ImageGenPanel')
checkContains(imagePane, '提示词', '生图面板：提示词输入区')
checkContains(imagePane, '参考图', '生图面板：参考图槽')
// 2026-11-15：参考图支持直接 Ctrl+V 粘贴（老板需求 2）。提示文案必须真的渲染出来 ——
// 粘贴监听挂没挂这里测不到（SSR 不跑 effect），但「用户看得见入口」是能断言的。
checkContains(imagePane, 'Ctrl+V 粘贴', '生图面板：参考图区提示支持 Ctrl+V 粘贴')
checkContains(imagePane, '历史记录', '生图面板：历史条')
checkContains(imagePane, '连接配置', '生图面板：连接配置入口')
// 2026-11-15 / 11-16 老板要求：生成按钮在参考图下面（参数区之前），
// 「清空提示词」挪到生成按钮旁边、两者并列。SSR 不跑交互，但位置与存在性都能靠
// 首帧 HTML 断言：
//  - 生成按钮必须出现在「参数」标题之前，否则说明又滑回底部了；
//  - 「清空提示词」必须夹在生成按钮与参数区之间（= 在 generateRow 里），
//    不能回到提示词标题行。
// 注意：不能只断言「清空」两个字 —— ResultStage 历史条也有一个「清空」按钮。
checkContains(imagePane, '清空提示词', '生图面板：「清空提示词」按钮存在')
// 首帧草稿为空，「清空」应当是不可点的（disabled 属性必须落在它自己的 <button> 上）。
const clearAt = imagePane.indexOf('清空提示词')
const clearBtnAt = clearAt > 0 ? imagePane.lastIndexOf('<button', clearAt) : -1
const clearBtnTag = clearBtnAt >= 0 ? imagePane.slice(clearBtnAt, clearAt) : ''
check(
  '生图面板：空提示词时「清空」按钮为禁用态',
  clearBtnTag.includes('disabled'),
  clearBtnTag.slice(0, 120) || '（找不到清空按钮）',
)
const genAt = imagePane.indexOf('btnPrimary')
const paramsAt = imagePane.indexOf('>参数<')
check(
  '生图面板：生成按钮排在参数区之前（老板 2026-11-15 要求上移）',
  genAt > 0 && paramsAt > 0 && genAt < paramsAt,
  `生成按钮位置 ${genAt} / 参数区 ${paramsAt}`,
)
check(
  '生图面板：清空按钮与生成按钮并列（排在生成之后、参数区之前）',
  genAt > 0 && clearAt > genAt && clearAt < paramsAt,
  `生成 ${genAt} / 清空 ${clearAt} / 参数区 ${paramsAt}`,
)
// 提示词框要吃掉左栏剩余高度（2026-11-16 老板截图 ②）：SSR 只能钉住「这一块挂了
// 弹性列样式类」，真正的填充由 CSS 的 flex:1 完成，靠联调页截图复核。
checkContains(imagePane, 'fieldPrompt', '生图面板：提示词块挂了弹性填充类（fieldPrompt）')
checkNotContains(
  imagePane,
  'labelAction',
  '生图面板：提示词标题行不再有「清空」文字按钮（2026-11-16 挪到生成按钮旁）',
)

// 随机种子（seed）按老板 2026-11-15 的要求下线。首帧没有模型能力表，走的是
// LEGACY_FIELDS（本来就没有 seed），那样断言会恒真 —— 所以这里自己造一份
// **声明了 seed 的参数表**喂给 Composer，验证它被过滤、而相邻字段仍在。
const seededComposer = render(h(clientExports.Composer, {
  prompt: '',
  onPromptChange: () => {},
  references: [],
  onAddReference: () => {},
  onRemoveReference: () => {},
  params: { aspectRatio: '1:1', resolution: '1K', count: '1', quality: 'auto' },
  onParamChange: () => {},
  model: {
    id: 'seed-test-model',
    caps: ['图生图'],
    price: '$0.01/张',
    supportsReferences: true,
    references: { min: 0, max: 4 },
  },
  running: false,
  notConfigured: false,
  onGenerate: () => {},
  onCancel: () => {},
  onOpenModelPicker: () => {},
  onOpenConfig: () => {},
  extra: {},
  onExtraChange: () => {},
  parameters: [
    {
      name: 'aspect_ratio', label: '比例', control: 'select', valueType: 'string', group: 'output',
      values: ['1:1'], clearable: false, default: '1:1',
    },
    {
      name: 'seed', label: '随机种子', control: 'text', valueType: 'integer', group: 'advanced',
      clearable: true, default: '',
    },
    {
      name: 'background', label: '背景', control: 'select', valueType: 'string', group: 'advanced',
      values: ['auto', 'transparent'], clearable: false, default: 'auto',
    },
  ],
}), 'Composer（参数表声明了 seed）')
checkNotContains(seededComposer, '随机种子', '参数区不再渲染随机种子（老板 2026-11-15 下线）')
checkContains(seededComposer, '背景', '同一份参数表里的其它字段仍照常渲染')

// 2026-11-16 老板截图 ③：压缩 / 流式预览也下线，只留常用 5~6 项。
// 同样自造一份**声明了这两个字段**的参数表 —— 首帧没有能力表，不造的话断言恒真。
// 同时钉住「没下线的 size 仍然渲染」，避免一刀切把正常字段也砍掉。
const trimmedComposer = render(h(clientExports.Composer, {
  prompt: '',
  onPromptChange: () => {},
  references: [],
  onAddReference: () => {},
  onRemoveReference: () => {},
  params: { aspectRatio: '1:1', resolution: '1K', count: '1', quality: 'auto' },
  onParamChange: () => {},
  model: {
    id: 'trim-test-model',
    caps: ['图生图'],
    price: '$0.01/张',
    supportsReferences: true,
    references: { min: 0, max: 4 },
  },
  running: false,
  notConfigured: false,
  onGenerate: () => {},
  onCancel: () => {},
  onOpenModelPicker: () => {},
  onOpenConfig: () => {},
  extra: {},
  onExtraChange: () => {},
  parameters: [
    {
      name: 'aspect_ratio', label: '比例', control: 'select', valueType: 'string', group: 'output',
      values: ['1:1'], clearable: false, default: '1:1',
    },
    {
      name: 'size', label: '尺寸', control: 'text', valueType: 'string', group: 'output',
      clearable: true, default: '',
    },
    {
      name: 'output_compression', label: '压缩', control: 'number', valueType: 'integer', group: 'advanced',
      clearable: true, default: '', min: 0, max: 100,
    },
    {
      name: 'stream', label: '流式预览', control: 'toggle', valueType: 'boolean', group: 'advanced',
      clearable: false, default: 'false',
    },
  ],
}), 'Composer（参数表含已下线字段）')
// 断言用「>标签<」形式而不是裸词：`title` 属性里还留着完整解释（「压缩」「流式预览」
// 已下线的说明），裸词会误判；这里要钉的是**渲染出来的参数标签**。
checkNotContains(trimmedComposer, '>压缩<', '参数区不再渲染「压缩」（老板 2026-11-16 下线）')
checkNotContains(trimmedComposer, '>流式预览<', '参数区不再渲染「流式预览」（老板 2026-11-16 下线）')
checkNotContains(trimmedComposer, '>高级<', '高级分组随这两个字段一起消失')
checkContains(trimmedComposer, '>尺寸<', '没下线的 size 字段仍照常渲染')

// 结果条（2026-11-16 老板截图 ②：3 行 → 2 行）。render-check 原来没覆盖右栏，
// 这里补一份带图的结果区，钉住「两行 + 信息不丢 + 五个动作都在」。
const stageImage = {
  id: 'gen-render-check',
  art: 'photo',
  size: '864 × 1536',
  cost: 0.0349,
  seconds: 28,
  prompt: 'render-check 用图',
  aspectRatio: '9:16',
  resolution: '1K',
  createdAt: Date.UTC(2026, 10, 15, 10, 23),
  // 中性占位：夹具只验「已保存到 …」这行怎么排版，不暴露任何本机目录。
  autoSavedPath: 'D:\\work\\dsh-imagegen\\out\\2026-11-15_182348_gpt-image-2.5-flare.png',
  model: 'openai/gpt-image-2.5-flare',
  sentFields: { aspect_ratio: '9:16', quality: 'medium', n: '1', output_format: 'png', background: 'auto' },
}
const resultStage = render(h(clientExports.ResultStage, {
  run: { kind: 'idle' },
  preview: stageImage,
  elapsedSec: 0,
  onCancel: () => {},
  onRetry: () => {},
  onViewLog: () => {},
  onSave: () => {},
  onSaveAs: () => {},
  onCopy: () => {},
  onOpen: () => {},
  onRegenerate: () => {},
  history: [stageImage],
  onSelectHistory: () => {},
  onClearHistory: () => {},
  currentModel: 'openai/gpt-image-2.5-flare',
}), 'ResultStage（两行结果条）')
check(
  '结果条只有两行（2026-11-16 从 3 行并到 2 行）',
  (resultStage.match(/resultLine/g) ?? []).length === 2,
  `resultLine 出现 ${(resultStage.match(/resultLine/g) ?? []).length} 次`,
)
checkContains(resultStage, '已自动保存到', '结果条第一行：落盘路径')
checkContains(resultStage, '9:16', '结果条第一行：比例仍在')
checkContains(resultStage, '模型', '结果条第二行：模型 chip')
checkContains(resultStage, '重新生成', '结果条第二行：五个动作都在')
checkContains(resultStage, '另存为', '结果条第二行：另存为仍在')

// 反推工作区单独渲染（给它一个回调，确认 props 契约成立）
const reversePane = render(h(clientExports.ReversePane, { onUsePrompt: () => {} }), 'ReversePane')
checkContains(reversePane, '把图片拖到这里', '反推：空图态有拖入提示')
checkContains(reversePane, '拖入 / Ctrl+V / 点击', '反推：三种选图入口都写出来了')
checkContains(reversePane, '反推', '反推：主按钮存在')
// 2026-12-31 v0.7.0 B 方案：空态模板与真实输出 0–6 段对齐；默认不渲染「已改 0 项」；不加入最近作品/示例提示词。
checkContains(reversePane, '还没有提示词', '反推：空态保留「还没有提示词」')
check(
  '反推：空态模板含 0–6 全部段名（含「风格」「约束条件」）',
  ['任务目标', '主体与神态', '风格', '镜头与构图', '场景元素与环境', '场景光照与影调', '约束条件'].every((name) => reversePane.includes(`>${name}</span>`)),
  '模板段名应为 0 任务目标 / 1 主体与神态 / 2 风格 / 3 镜头与构图 / 4 场景元素与环境 / 5 场景光照与影调 / 6 约束条件',
)
checkNotContains(reversePane, '已改 0 项', '反推：默认参数不渲染「已改 0 项」（仅 N>0 时出现）')
checkNotContains(reversePane, '最近作品', '反推：B 方案不加入「最近作品」')
checkNotContains(reversePane, '示例提示词', '反推：B 方案不加入「示例提示词」')

// 2026-11-16 老板截图 ①：「用这段去生图」从右栏底部挪到反推按钮右侧。
// 位置用渲染顺序证明 —— 它必须落在反推那一行（actRow）里，且底部动作条里不再有第二个。
const reverseRowAt = reversePane.indexOf('data-act="reverse-row"')
const actionsAt = reversePane.indexOf('data-act="prompt-actions"')
check(reverseRowAt >= 0, '反推：「反推 + 用这段去生图」同一行的容器存在')
check(
  reverseRowAt >= 0 && reversePane.slice(reverseRowAt, reverseRowAt + 700).includes('用这段去生图'),
  '反推：「用这段去生图」渲染在反推按钮同一行里',
)
check(
  actionsAt >= 0 && !reversePane.slice(actionsAt).includes('用这段去生图'),
  '反推：底部动作条不再放第二个「用这段去生图」入口',
)
check(
  reverseRowAt >= 0 && actionsAt > reverseRowAt,
  '反推：动作条排在按钮行之后（左栏在上、右栏在下）',
)

// v0.7.1 参数区左移（老板拍板 1.A / 3）：参数带整卡放进左栏参考图下方，右栏只留提示词。
const leftColAt = reversePane.search(/class="[^"]*reverse_left[^"]*"/)
const rightColAt = reversePane.search(/class="[^"]*reverse_right[^"]*"/)
const imgZoneAt = reversePane.indexOf('reverse_imgZone')
const bandAt = reversePane.indexOf('data-act="reverse-params"')
const promptPanelAt = reversePane.search(/class="[^"]*reverse_promptPanel[^"]*"/)
check(
  '反推：参数带在左栏内，排在参考图之后、反推按钮之前',
  leftColAt >= 0 && imgZoneAt > leftColAt && bandAt > imgZoneAt && reverseRowAt > bandAt && reverseRowAt < rightColAt
    && (reversePane.match(/data-act="reverse-params"/g) ?? []).length === 1,
  `left=${leftColAt} img=${imgZoneAt} params=${bandAt} row=${reverseRowAt} right=${rightColAt}`,
)
check(
  '反推：右栏只放提示词，不再承载参数带',
  rightColAt > 0 && promptPanelAt > rightColAt && bandAt < rightColAt,
  `right=${rightColAt} prompt=${promptPanelAt} params=${bandAt}`,
)
checkContains(reversePane, '参数在图片下方', '反推：空态文案改为指向图片下方的参数带')

// 2026-12-19 重构：旧的「参数影响」常驻条 / 「全部档位说明」弹层随旧档位一起删除。
// 参数带底部只留一行参考图提示（与生图槽位、最终提示词分工表同源）。
checkNotContains(reversePane, 'data-act="param-notes"', '旧「参数影响」常驻条已删')
checkNotContains(reversePane, '全部档位说明', '旧「全部档位说明」弹层入口已删')
const hintAt = reversePane.indexOf('data-act="reference-hint"')
check(hintAt >= 0, '参考图提示条存在')
checkContains(reversePane, '不需要贴参考图', '默认（四部位都保留原图）时明确写「不需要贴参考图」')

// 纯函数：六段解析（模型按格式输出 → 结构化；不按格式 → 原样兜底）
const six = [
  '# 0 - 任务目标（Task Objective）',
  '复刻一张室内人像。',
  '# 1 - 主体／核心视觉元素（Subject）',
  '1.1 面部 100% 取自参考图 1。',
  '# 2 - 风格（Style）',
  '日系柔光。',
  '# 3 - 镜头与构图（Shot）',
  '85mm 定焦。',
  '# 4 - 场景元素与环境（Setting）',
  '室内窗边。',
  '# 5 - 场景光照与影调（Scene Lighting）',
  '自然窗光。',
  '# 6 - 约束条件（Hard Constraints）',
  '必须保留：构图。',
].join('\n')
const parsed = clientExports.parseSections(six)
// 编号 0..6 共 7 个标题（「六段」指 1-6 这六个内容段，0 是任务目标）。
check('parseSections：0-6 七个标题全部解析出', parsed.length === 7, `${parsed.length} 段`)
check('parseSections：标题去掉英文括注', parsed[0]?.title === '# 0 - 任务目标', parsed[0]?.title)
check('parseSections：英文标签单独保留', parsed[0]?.en === 'Task Objective', parsed[0]?.en)
check('parseSections：不按格式的散文回退为空数组', clientExports.parseSections('这是一段散文，没有六段结构。').length === 0)

// 纯函数：画幅推断
check('aspectOf：1:1', clientExports.aspectOf(1024, 1024) === '1:1')
check('aspectOf：3:4', clientExports.aspectOf(1536, 2048) === '3:4')
check('aspectOf：16:9', clientExports.aspectOf(1920, 1080) === '16:9')
check('aspectOf：非法尺寸回退', clientExports.aspectOf(0, 0) === '—')

// 2026-12-19 重构：旧「高级」折叠（锁脸强度 / 锁定维度）与旧上传槽一起删掉；
// NSFW 仍在首屏，且只在人物模式出现。
checkNotContains(reversePane, 'data-act="advanced"', '旧「高级」折叠行已删')
checkNotContains(reversePane, '服饰图', '反推不再有「服饰图」上传槽（2026-11-16 删除）')
checkNotContains(reversePane, '姿态图', '反推不再有「姿态图」上传槽（2026-11-16 删除）')
checkContains(reversePane, '>NSFW<', 'NSFW 仍在首屏')
checkNotContains(reversePane, '>修改要求<', '人物模式不渲染非人物的「修改要求」')

// --------------------------------------------- 新参数模型 / 参考图计划（2026-12-19 重构）
//
// 「图 → 词」的新参数只有两件事：手动选主体；人物时四部位各自选来源（保留原图/参考图/自填），
// 身材/服装/姿势可勾「单独参考图」；另加 NSFW 三档；非人物只有一条修改要求。
// 参考图编号只由 plan.ts 一处定义 —— 界面底部提示、提示词分工表、生图槽位都从它来。
{
  const {
    defaultReverseOptions, coerceReverseOptions, planReferences, referencePlanLines,
    referenceHintText, emptyTextParts, changedCount, optionsEquivalent,
  } = clientExports
  const defaults = defaultReverseOptions()
  check(
    '新默认：人物 + 四部位保留原图 + NSFW 不处理',
    defaults.subject === 'person' && defaults.nsfw === '' && defaults.modifyText === ''
      && ['face', 'body', 'clothing', 'pose'].every((id) => defaults.parts[id].source === 'original'),
    JSON.stringify(defaults),
  )
  const legacy = coerceReverseOptions({ person: 'A2', clothing: 'B2', pose: 'C2', dialect: 'gemini', nsfw: 'L2' })
  check('选项收敛：旧档位字段被忽略，回新默认', JSON.stringify(legacy) === JSON.stringify(defaults), JSON.stringify(legacy))

  const shared = coerceReverseOptions({
    subject: 'person',
    parts: { face: { source: 'reference' }, body: { source: 'original' }, clothing: { source: 'reference' }, pose: { source: 'original' } },
  })
  const planShared = planReferences(shared)
  check(
    '参考图计划：脸 + 服装都用参考图 → 共用主参考图 1 张',
    planShared.length === 1 && planShared[0].index === 1 && planShared[0].kind === 'shared' && planShared[0].parts.join(',') === 'face,clothing',
    JSON.stringify(planShared),
  )
  check(
    '参考图提示：1 主参考图（脸·服装）',
    referenceHintText(planShared) === '生图需贴 1 张参考图：1 主参考图（脸·服装）',
    referenceHintText(planShared),
  )
  check(
    'L1 分工表两行（照抄格式）',
    referencePlanLines(planShared).join('\n') === '本次生图会提供 1 张参考图：\n· 参考图 1 = 主参考图（脸、服装取自它；不取图中其他内容）',
    referencePlanLines(planShared).join('\n'),
  )

  const ownOnly = coerceReverseOptions({
    subject: 'person',
    parts: { face: { source: 'original' }, body: { source: 'reference', ownRef: true }, clothing: { source: 'original' }, pose: { source: 'reference', ownRef: true } },
  })
  const planOwn = planReferences(ownOnly)
  check(
    '参考图计划：没人用主参考图 → 不占位，单独图从 1 起连续编号（身材 1、姿势 2）',
    planOwn.length === 2 && planOwn[0].index === 1 && planOwn[0].part === 'body' && planOwn[1].index === 2 && planOwn[1].part === 'pose',
    JSON.stringify(planOwn),
  )
  check(
    '参考图提示：身材参考图 / 姿势参考图',
    referenceHintText(planOwn) === '生图需贴 2 张参考图：1 身材参考图 · 2 姿势参考图',
    referenceHintText(planOwn),
  )

  const multi = coerceReverseOptions({
    subject: 'person',
    parts: { face: { source: 'reference' }, body: { source: 'reference', ownRef: true }, clothing: { source: 'reference' }, pose: { source: 'reference', ownRef: true } },
  })
  const planMulti = planReferences(multi)
  check(
    '参考图计划：主参考图在前，单独图按 身材→服装→姿势 连续编号（1 主 / 2 身材 / 3 姿势）',
    planMulti.map((entry) => `${entry.index}:${entry.kind}:${entry.parts.join('+')}`).join('|') === '1:shared:face+clothing|2:own:body|3:own:pose',
    JSON.stringify(planMulti),
  )
  check(
    '脸没有单独参考图：face 的 ownRef 被忽略',
    planReferences(coerceReverseOptions({ subject: 'person', parts: { face: { source: 'reference', ownRef: true } } }))[0].kind === 'shared',
  )
  check(
    '最多 4 张：四部位都用单独参考图时也只编 1–4（主参考图不占位）',
    planReferences(coerceReverseOptions({
      subject: 'person',
      parts: {
        face: { source: 'original' }, body: { source: 'reference', ownRef: true },
        clothing: { source: 'reference', ownRef: true }, pose: { source: 'reference', ownRef: true },
      },
    })).map((entry) => `${entry.index}:${entry.part}`).join('|') === '1:body|2:clothing|3:pose',
  )

  const nonPerson = coerceReverseOptions({ subject: 'other', modifyText: '改成油画风格', parts: { face: { source: 'reference' } }, nsfw: 'moderate' })
  check('非人物：不产生参考图计划', planReferences(nonPerson).length === 0)
  check('空计划提示：不需要贴参考图', referenceHintText([]) === '不需要贴参考图')
  check('空计划分工表：空数组（提示词里不写参考图句）', referencePlanLines([]).length === 0)
  check('自填为空会被拦下', emptyTextParts(coerceReverseOptions({ subject: 'person', parts: { face: { source: 'text', text: '  ' } } })).join(',') === 'face')
  check('非人物不拦四部位（不参与）', emptyTextParts(nonPerson).length === 0)
  check(
    '已改计数：默认 0；非人物有修改要求算 1；NSFW 偏离算 1',
    changedCount(defaults) === 0 && changedCount(nonPerson) === 1 && changedCount({ ...defaults, nsfw: 'mild' }) === 1,
  )

  check('参数等价：新默认 vs 新默认', optionsEquivalent(defaults, defaultReverseOptions()) === true)
  check('参数等价：改 NSFW 算不同', optionsEquivalent(defaults, { ...defaults, nsfw: 'mild' }) === false)
  check('参数等价：非人物改修改要求算不同', optionsEquivalent(nonPerson, { ...nonPerson, modifyText: '再亮一点' }) === false)
  check(
    '参数等价：非人物下四部位 / NSFW 的残留值不算差异',
    optionsEquivalent(nonPerson, { ...nonPerson, nsfw: 'mild', parts: { ...nonPerson.parts, face: { source: 'text', text: 'x', ownRef: false } } }) === true,
  )
  check('参数等价：没有快照按等价处理', optionsEquivalent(undefined, defaults) === true)
  check('参数等价：旧形状的 run.options 不抛错、且判为不同（旧结果要标「上一次的」）', optionsEquivalent({ person: 'A2', nsfw: 'L1' }, defaults) === false)

  // 换一套参数再做 SSR：确认新 UI 的几个关键状态真的能渲染出来（纯静态，不点按钮）。
  const store = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => { store.set(key, String(value)) },
      removeItem: (key) => { store.delete(key) },
    },
  })
  const renderWithOptions = (options, label) => {
    store.set('dsh-creative.reverse.options.v2', JSON.stringify(options))
    return render(h(clientExports.ReversePane, { onUsePrompt: () => {} }), label)
  }

  const sharedPane = renderWithOptions(shared, 'ReversePane（换脸+换服装共用参考图）')
  checkContains(sharedPane, '单独参考图', '参考图 UI：身材/服装/姿势来源=参考图 时出现「单独参考图」勾选')
  checkContains(sharedPane, '参考图 1', '参考图 UI：共用时各部位都标「参考图 1」')
  checkContains(sharedPane, '已改 2 项', '参考图 UI：已改计数 = 2')
  checkContains(sharedPane, '生图需贴 1 张参考图：1 主参考图（脸·服装）', '参考图 UI：底部提示与 plan.ts 同源')
  checkContains(sharedPane, 'aria-pressed="true"', '参考图 UI：选中的分段按钮有 aria-pressed')

  const ownPane = renderWithOptions(multi, 'ReversePane（多张单独参考图）')
  checkContains(ownPane, '生图需贴 3 张参考图：1 主参考图（脸·服装） · 2 身材参考图 · 3 姿势参考图', '参考图 UI：主参考图 + 单独图连续编号的提示')
  check(ownPane.includes('type="checkbox"') && ownPane.includes('checked=""'), '参考图 UI：单独参考图勾选框（checked）是真 checkbox')

  const textPane = renderWithOptions({
    subject: 'person',
    parts: { face: { source: 'text', text: '' }, body: { source: 'original' }, clothing: { source: 'original' }, pose: { source: 'original' } },
  }, 'ReversePane（自填为空）')
  checkContains(textPane, '写一句描述，才能反推', '自填 UI：空文本时行内提示「写一句描述，才能反推」')
  checkContains(textPane, '例如：鹅蛋脸、高鼻梁、冷白皮、锁骨发', '自填 UI：输入框有部位占位示例')

  const bandOf = (html) => {
    const start = html.indexOf('data-act="reverse-params"')
    const end = html.indexOf('data-act="prompt-actions"')
    return start >= 0 ? html.slice(start, end > start ? end : start + 9000) : ''
  }
  const otherPane = renderWithOptions(nonPerson, 'ReversePane（非人物）')
  const otherBand = bandOf(otherPane)
  checkContains(otherBand, '>修改要求<', '非人物 UI：「修改要求」标签不折行（渲染为完整标签）')
  checkContains(otherBand, '改成油画风格', '非人物 UI：修改要求回显用户文本')
  checkNotContains(otherBand, '>NSFW<', '非人物 UI：不显示 NSFW（只有人物模式才有）')
  checkNotContains(otherBand, '换脸', '非人物 UI：不显示人物四部位')
  checkNotContains(otherBand, 'data-act="reference-hint"', '非人物 UI：不显示参考图提示条')
  checkNotContains(otherBand, '生图需贴', '非人物 UI：不出现「生图需贴 N 张参考图」句')
  checkContains(otherBand, '已改 1 项', '非人物 UI：有修改要求时计数 1')
}

// ------------------------------------------------------------------ 批二：生图参考图槽角色标签（需求 FR-7.3 / §6.3）
//
// 反推交接过来 referenceSlots 时（新模型：主参考图 + 服装单独参考图），槽位要标
// 「1 主参考图（脸） / 2 服装参考图」，并给出一行分工说明。这两处与提示词开头的分工表同源。
const slotsComposer = render(h(clientExports.Composer, {
  prompt: '测试提示词',
  onPromptChange: () => {},
  references: [
    { id: 'ref-1', name: '主参考图（脸）.png', dataUrl: 'data:image/png;base64,AAAA' },
    { id: 'ref-2', name: '服装参考图.png', dataUrl: 'data:image/png;base64,BBBB' },
  ],
  onAddReference: () => {},
  onRemoveReference: () => {},
  params: { aspectRatio: '16:9', resolution: '1K', count: '1', quality: '高' },
  onParamChange: () => {},
  model: { id: 'test/model', label: '测试模型', supportsReferences: true, references: { min: 0, max: 4 } },
  running: false,
  notConfigured: false,
  onGenerate: () => {},
  onCancel: () => {},
  onOpenModelPicker: () => {},
  onOpenConfig: () => {},
  lastSeconds: undefined,
  onOptimize: () => {},
  optimizing: false,
  canUndo: false,
  onUndo: () => {},
  referenceSlots: [
    { index: 1, role: 'shared', label: '主参考图（脸）', parts: ['face'] },
    { index: 2, role: 'own', label: '服装参考图', parts: ['clothing'] },
  ],
}), 'Composer（带参考图槽位标签）')
checkContains(slotsComposer, '这条提示词要求 2 张参考图', '生图：分工说明行出现')
checkContains(slotsComposer, '1 主参考图（脸） · 2 服装参考图', '生图：分工说明写明编号与角色（新标签）')
checkContains(slotsComposer, '1 主参考图（脸）', '生图：第 1 张槽标「1 主参考图（脸）」')
checkContains(slotsComposer, '2 服装参考图', '生图：第 2 张槽标「2 服装参考图」')
// 旧归档的 face / clothing 槽位标签仍能读出来（只做显示，不重新编号）。
const legacySlotsComposer = render(h(clientExports.Composer, {
  prompt: '测试提示词',
  onPromptChange: () => {},
  references: [],
  onAddReference: () => {},
  onRemoveReference: () => {},
  params: { aspectRatio: '16:9', resolution: '1K', count: '1', quality: '高' },
  onParamChange: () => {},
  model: { id: 'test/model', label: '测试模型', supportsReferences: true, references: { min: 0, max: 4 } },
  running: false,
  notConfigured: false,
  onGenerate: () => {},
  onCancel: () => {},
  onOpenModelPicker: () => {},
  onOpenConfig: () => {},
  lastSeconds: undefined,
  onOptimize: () => {},
  optimizing: false,
  canUndo: false,
  onUndo: () => {},
  referenceSlots: [{ index: 1, role: 'face', label: '面部', needFullBody: true }],
}), 'Composer（旧归档槽位标签）')
checkContains(legacySlotsComposer, '1 面部', '生图：旧归档「面部」标签仍可读')
checkContains(legacySlotsComposer, '标「人物」的那张要能看清全身', '生图：旧归档全身提示不被误删（仅旧标签出现）')

// 只贴了 1 张、提示词要 2 张时：按钮上直接写还差几张（需求 §6.3）。
const slotsPartial = render(h(clientExports.Composer, {
  prompt: '测试提示词',
  onPromptChange: () => {},
  references: [{ id: 'ref-1', name: '主参考图（脸）.png', dataUrl: 'data:image/png;base64,AAAA' }],
  onAddReference: () => {},
  onRemoveReference: () => {},
  params: { aspectRatio: '16:9', resolution: '1K', count: '1', quality: '高' },
  onParamChange: () => {},
  model: { id: 'test/model', label: '测试模型', supportsReferences: true, references: { min: 0, max: 4 } },
  running: false,
  notConfigured: false,
  onGenerate: () => {},
  onCancel: () => {},
  onOpenModelPicker: () => {},
  onOpenConfig: () => {},
  lastSeconds: undefined,
  onOptimize: () => {},
  optimizing: false,
  canUndo: false,
  onUndo: () => {},
  referenceSlots: [
    { index: 1, role: 'shared', label: '主参考图（脸）', parts: ['face'] },
    { index: 2, role: 'own', label: '服装参考图', parts: ['clothing'] },
  ],
}), 'Composer（只贴了 1 张）')
checkContains(slotsPartial, '加参考图（还差 1 张）', '生图：未满时按钮写还差几张')


// ------------------------------------------------------------------ 布局回归（2026-11-16 截图 ③）
//
// 老板这轮报的是「生图面板下面部分被裁、没有滚动条」+「预览小点」+「历史两行」。
// 根因是 `.body2` 只定义了列、没定义行 —— 这类纯 CSS 的退化在 markup 断言里看不到，
// 所以这里直接读样式表，把四条**承重声明**钉住（删掉任何一条都会退回旧毛病）。
{
  const cssPath = path.join(root, 'src', 'client', 'panel.module.css')
  // 先去注释：注释里出现过 }（例如 .panel{overflow:hidden} 这种举例），lockOf 会被截断。
  const panelCss = readFileSync(cssPath, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  /** 取某个选择器的声明块（从 `sel {` 到第一个 `}`）。 */
  const blockOf = (selector) => {
    const at = panelCss.indexOf(`${selector} {`)
    if (at < 0) return ''
    const end = panelCss.indexOf('}', at)
    return panelCss.slice(at, end)
  }
  const body2 = blockOf('.body2')
  /*
   * 2026-11-21 批三（BA 方案 §2.2）：两栏从「写死 372px 的 grid」改成**弹性 flex**。
   *
   * 旧断言锁的是 `grid-template-rows: minmax(0,1fr)`，它只是「别塌」的手段；真正要守的语义是
   * 「两栏并排、可换行、换行态自己能滚」。改成锁这三条，实现方式（grid/flex）不再被写死。
   */
  check(
    '.body2 两栏并排 + 可换行 + 换行态自滚（缺它 → 左栏溢出、参数区被裁）',
    /display:\s*flex/.test(body2) && /flex-wrap:\s*wrap/.test(body2) && /min-height:\s*0/.test(body2),
    body2.slice(0, 160),
  )
  // 否定断言：不许再退回固定像素列宽（那是「断点判窗口、面板只有 1281」错位的根源）。
  check('列宽必须弹性（不许回到 372px 写死 / 24vw 视口单位）', !/grid-template-columns:\s*372px/.test(panelCss), 'panelCss')
  const strip = blockOf('.historyStrip')
  check('历史条：两行 × 横向滚动（老板 Q2-A）', /grid-template-rows:\s*repeat\(2,\s*76px\)/.test(strip) && /grid-auto-flow:\s*column/.test(strip), strip.slice(0, 80))
  const viewport = blockOf('.historyViewport')
  check(
    '滚动容器：收起原生覆盖式滚动条（Windows 上它平时看不见）',
    /overflow-x:\s*auto/.test(viewport) && /scrollbar-width:\s*none/.test(viewport) && panelCss.includes('.historyViewport::-webkit-scrollbar'),
    viewport.slice(0, 80),
  )
  const track = blockOf('.scrollTrack')
  const trackVisual = blockOf('.scrollTrack::before')
  const thumb = blockOf('.scrollThumb')
  check(
    '自绘常显滚动条：12px 命中区 + 8px 视觉轨道 + 可拖拇指（老板截图 ④）',
    /height:\s*12px/.test(track) && /inset:\s*2px 0/.test(trackVisual) && /position:\s*absolute/.test(thumb) && /cursor:\s*grab/.test(thumb),
    `${track.slice(0, 40)} | ${thumb.slice(0, 40)}`,
  )
  // 2026-11-18 老板：「滚动条拖不动，只能在最左边」「小图区想左右拖动」。
  // 8px 轨道里只有 40px 拇指，按偏就等于没按到；缩略图区也没有拖动入口。
  // 命中区放宽到 12px（总高不变），并给整个缩略图区加抓手光标 + 拖动中 grabbing 态。
  check(
    '滚动条命中区比视觉轨道高（8px 条按不准）',
    parseInt(track.match(/height:\s*(\d+)px/)?.[1] ?? '0', 10) > parseInt(trackVisual.match(/height:\s*(\d+)px/)?.[1] ?? '0', 10),
    track.slice(0, 60),
  )
  check(
    '缩略图区可按住左右拖动（抓手光标 + dragging 态）',
    /cursor:\s*grab/.test(viewport) && /user-select:\s*none/.test(viewport) && panelCss.includes('.historyViewport.panning'),
    viewport.slice(0, 80),
  )
  /*
   * 2026-11-18 真机复现（DSH 内、153 条历史）：`content-visibility: auto` 会让横向滚动容器
   * 在条目进出视口时按 intrinsic 尺寸重算布局，把 `scrollLeft` 打回 0 —— 表现就是
   * 「拖一下 / 滚一下立刻被刷新回最左边，像拖不动」。
   * A/B 实测：保留时写 `scrollLeft = 500`，300ms 后变回 0；去掉后稳定在 500。
   * 这里锁死两点：不许再出现 content-visibility（全站），缩略图用 contain 省渲染。
   *
   * 注意 `.histItem` 有多个选择器块（`.historyViewport.panning .histItem` 等），
   * 用 `indexOf('.histItem {')` 会先撞上前面的 `.panning .histItem`，必须按块精确取。
   */
  const histItemBlocks = [...panelCss.matchAll(/\.histItem\s*\{([^}]*)\}/g)].map((m) => m[1])
  const histItem = histItemBlocks.find((b) => /position:\s*relative/.test(b)) ?? ''
  check(
    '缩略图禁用 content-visibility / contain-intrinsic-size（否则横向滚动被打回最左边）',
    histItem !== '' && !/content-visibility/.test(histItem) && !/contain-intrinsic-size/.test(histItem),
    histItem.slice(0, 100),
  )
  check(
    '缩略图用 contain: layout paint 省渲染（只隔离布局与绘制，不跳过尺寸计算）',
    /contain:\s*layout paint/.test(histItem),
    histItem.slice(0, 100),
  )
  check(
    '全站禁用 content-visibility（已确认的「滚动位置被重置」元凶）',
    !/content-visibility/.test(panelCss),
    (panelCss.match(/content-visibility[^;]*;/g) ?? []).join(' '),
  )
  check('预览高度上限走 CSS 变量（图片宽度按它换算）', blockOf('.result').includes('--stage-max-h') && blockOf('.stage').includes('var(--stage-max-h)'))
  // 2026-11-16 老板：「红框位置还有点空」→ 改成预览吃满剩余行高、只留 560px 上限；
  // 行模板必须是「可缩的 1fr + 两条定高」，否则预览不再自适应（要么留空、要么把历史挤掉）。
  const resultBlock = blockOf('.result')
  check('结果区：预览行弹性、动作条与历史定高', /grid-template-rows:\s*minmax\(0,\s*1fr\)\s+auto\s+auto/.test(resultBlock), resultBlock.slice(0, 80))
  check('预览有像素上限（别变成看照片）', /--stage-max-h:\s*\d+px/.test(resultBlock), resultBlock.slice(0, 80))
  /*
   * 2026-11-21 批三（BA 方案 §2.0）：语义从「可以压到 0」改成「有下限、矮窗靠滚动兜底」。
   *
   * 旧写法 `min-height: 0` 在 570×380 这类矮窗里把提示词框压成 **2px**（真机同款布局实测），
   * 断点治不了它 —— 只能给像素下限。164 = label 22 + gap 6 + promptWrap 136。
   */
  const promptBlock = blockOf('.fieldPrompt')
  const promptMinH = Number.parseInt(promptBlock.match(/min-height:\s*(\d+)px/)?.[1] ?? '0', 10)
  check(
    '提示词块有像素下限（矮窗不塌成一条线）',
    /flex:\s*1 1 auto/.test(promptBlock) && promptMinH >= 163,
    promptBlock,
  )
  // 2026-11-16 截图 ⑥ 的教训：模型行一旦留在滚动区里，内容高一点点就被顶出屏幕（看起来像功能没了）。
  // 结构必须保持「内容滚动 / 模型行固定」两层：滚动只发生在 .composerBody，.actions 不许被压缩。
  check('滚动只发生在内容区（.composerBody）', /overflow-y:\s*auto/.test(blockOf('.composerBody')), blockOf('.composerBody').slice(0, 80))
  check('左栏外层自身不滚（避免第二层裁切）', /overflow:\s*hidden/.test(blockOf('.composer')))
  check('模型行固定不压缩（永远不会被顶出屏幕）', /flex:\s*none/.test(blockOf('.actions')), blockOf('.actions').slice(0, 80))

  /*
   * ===== 2026-11-21 批三（BA 方案 §6.2 新增断言）=====
   *
   * 这批锁的是「方案本身」而不是某一版实现：
   *   ①B 弹性断点：列宽由**面板自己**算（不许用 vw / 写死像素），换行门槛由两个栏的 min-width 决定；
   *   ②A 舞台双约束：舞台必须是尺寸容器，且内部框用 cqw/cqh 取 min —— 横图才能随宽度变大。
   * studio 的样式串在本块里没有现成的，这里自带一次读取（别去引另一个块里的变量，跨块作用域）。
   */
  const studioRaw = readFileSync(path.join(root, 'src', 'client', 'studio.module.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
  check('左列宽不用视口单位（studio.module.css 无 24vw）', !/24vw/.test(studioRaw), 'studio.module.css')
  check(
    '换行门槛：左 ≥300 / 右 ≥320（决定窄窗在哪折成单列）',
    /min-width:\s*300px/.test(blockOf('.leftCol')) && /min-width:\s*320px/.test(blockOf('.result')),
    blockOf('.leftCol').slice(0, 120),
  )
  check(
    '舞台出图态：宽度 100% + 内层尺寸容器（size 包含块不显式给宽会把舞台算成 0）',
    /\.stage:has\(\.artFrame\)[^{]*\{[^}]*width:\s*100%/.test(panelCss) && /\.stageInner:has\(\.artFrame\)[^{]*\{[^}]*container-type:\s*size/.test(panelCss),
    blockOf('.stage').slice(0, 160),
  )
  check(
    '舞台宽 = min(可用宽, 可用高 × 比例)',
    /100cqw/.test(blockOf('.artFrame')) && /100cqh/.test(blockOf('.artFrame')),
    blockOf('.artFrame').slice(0, 160),
  )
}

// 历史条结构（2026-11-16 截图 ④）：40 条历史 → 两行网格 + 自绘滚动条的挂载点。
//
// 自绘拇指要量 layout 才出现（静态渲染里 clientWidth = 0），所以这里只断言**结构**：
// 条目确实在滚动容器里（`data-act="history-viewport"`），容器是两行网格；
// 滚动条本体的样式由上面那组 CSS 断言兜底。
const fakeHistory = Array.from({ length: 40 }, (_, index) => ({
  id: `hist-${index}`,
  art: 'portrait',
  size: '864 × 1536',
  cost: 0.0349,
  seconds: 28,
  prompt: '测试',
  aspectRatio: '9:16',
  resolution: '1K',
  createdAt: 1_760_000_000_000 - index * 60_000,
}))
const historyMarkup = render(h(clientExports.HistoryStrip, {
  items: fakeHistory,
  selectedId: undefined,
  onSelect: () => {},
  onClear: () => {},
}), 'HistoryStrip（40 条）')
checkContains(historyMarkup, 'data-act="history-viewport"', '历史条：条目渲染在横向滚动容器里')
checkContains(historyMarkup, '最近 40 张', '历史条：计数写的是条目数')
check(
  '历史条：40 条全部渲染（不截断）',
  (historyMarkup.match(/aria-current|class="[^"]*histItem/g) ?? []).length >= 40,
  `条目 DOM 数=${(historyMarkup.match(/histItem/g) ?? []).length}`,
)
const historyEmptyMarkup = render(h(clientExports.HistoryStrip, {
  items: [],
  selectedId: undefined,
  onSelect: () => {},
  onClear: () => {},
}), 'HistoryStrip（空）')
checkContains(historyEmptyMarkup, '还没有历史记录', '历史条：空态保留提示')
checkContains(historyEmptyMarkup, 'data-empty', '历史条：空态打标（避免 76px 网格列把提示折成两行）')
{
  const historyPanelCss = readFileSync(path.join(root, 'src', 'client', 'panel.module.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
  check(
    '历史条：空态切为块级布局（不按 76px 列宽折行）',
    /\.historyStrip\[data-empty\]\s*\{[^}]*display:\s*block/.test(historyPanelCss),
    historyPanelCss.slice(historyPanelCss.indexOf('.historyStrip[data-empty]'), historyPanelCss.indexOf('.historyStrip[data-empty]') + 100),
  )
}

// 插件根节点必须顶格「视口剩余高度」（2026-11-16 老板连报三次底部被切的根因）：
// 外壳容器是内容高度时，`height: 100%` 退化成 auto → 面板比窗口高 → 底部被窗口边缘切掉，
// 里面的 flex / overflow 全部失效。这条断言钉住两件事：样式读变量、组件里确实写这个变量。
{
  const studioCss = readFileSync(path.join(root, 'src', 'client', 'studio.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const rootAt = studioCss.indexOf('.root {')
  const rootBlock = rootAt < 0 ? '' : studioCss.slice(rootAt, studioCss.indexOf('}', rootAt))
  check('根节点有 100% 兜底高度（首帧不闪塌）', /height:\s*100%/.test(rootBlock), rootBlock.slice(0, 90))
  const studioCssForPanel = readFileSync(path.join(root, 'src', 'client', 'studio.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  check('内容区用像素变量定高（百分比在外壳里靠不住）', /height:\s*var\(--studio-body-h/.test(studioCssForPanel), 'studio.module.css .imageBody')
  const panelCssForHeight = readFileSync(path.join(root, 'src', 'client', 'panel.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const panelBlock = (() => {
    const at = panelCssForHeight.indexOf('.panel {')
    return at < 0 ? '' : panelCssForHeight.slice(at, panelCssForHeight.indexOf('}', at))
  })()
  check('生图面板高度也读像素变量', /height:\s*var\(--studio-body-h/.test(panelBlock), panelBlock.slice(0, 90))
  check('根节点挂 data-studio-root（实测定位用）', panel.includes('data-studio-root'))
  const panelSrc = readFileSync(path.join(root, 'src', 'client', 'StudioPanel.tsx'), 'utf8')
  // 2026-11-16 最终方案：留在正常流（不动侧栏/标题栏），用实测像素高度 + 自校正把面板钉在可视区内，
  // 并把内容区高度以像素变量下发（百分比在外壳的 flex 环境里不可靠）。这三条守住链路。
  check('组件实测流内位置并写成像素高度', /style\.height\s*=\s*['"]auto['"]/.test(panelSrc) && /window\.innerHeight/.test(panelSrc))
  check('组件下发内容区像素高度变量', /setProperty\(\s*['"]--studio-body-h['"]/.test(panelSrc))
  check('组件不再使用固定定位（会盖住外壳侧栏与标题栏）', !/style\.position\s*=\s*['"]fixed['"]/.test(panelSrc))
  // H1：顶栏定位不许依赖 CSS Module 类名文本（类名一改，高度静默算成 0，正好复现「底部被切」）。
  check('顶栏用 data 属性定位（不靠类名匹配）', /querySelector\(\s*['"]\[data-studio-topbar\]['"]\s*\)/.test(panelSrc))
  check('顶栏元素真的带 data-studio-topbar', panel.includes('data-studio-topbar'))
  // M1：多触发源合并到一帧 + 不观察 document.body（观察它等于把测量结果喂回自己）。
  check('布局测量用 rAF 合并（不在回调里连锁重排）', /requestAnimationFrame/.test(panelSrc) && /schedule/.test(panelSrc))
  check('不观察 document.body（避免自反馈重排）', !/observe\(\s*document\.body\s*\)/.test(panelSrc))
}

// 2026-12-25 v0.6.2：顶栏版本胶囊的视觉与主题断言（老板拍板方案 A）。
{
  const studioCss = readFileSync(path.join(root, 'src', 'client', 'studio.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const versionAt = studioCss.indexOf('.version {')
  const versionBlock = versionAt < 0 ? '' : studioCss.slice(versionAt, studioCss.indexOf('}', versionAt))
  check('版本胶囊不换行、不被压缩', /flex:\s*none/.test(versionBlock) && /white-space:\s*nowrap/.test(versionBlock), versionBlock.slice(0, 120))
  check('版本胶囊用宿主令牌适配主题', /background:\s*var\(--dsw-alias-bg-multi-select\)/.test(versionBlock) && /color:\s*var\(--dsw-alias-label-secondary\)/.test(versionBlock), versionBlock.slice(0, 160))
  check('版本胶囊为小号只读标签（高 20 / 字号 11.5 / 圆角 6）', /height:\s*20px/.test(versionBlock) && /font-size:\s*11\.5px/.test(versionBlock) && /border-radius:\s*6px/.test(versionBlock), versionBlock.slice(0, 160))
  check('版本胶囊无边框、无指针手势', !/border\s*:/.test(versionBlock) && !/cursor:\s*pointer/.test(versionBlock))
  const subAt = studioCss.indexOf('.sub {')
  const subBlock = subAt < 0 ? '' : studioCss.slice(subAt, studioCss.indexOf('}', subAt))
  check('窄窗时说明文字先让位（.sub 仍可收缩并省略）', /min-width:\s*0/.test(subBlock) && /overflow:\s*hidden/.test(subBlock) && /text-overflow:\s*ellipsis/.test(subBlock), subBlock.slice(0, 200))
  check('客户端 CSS 注入可热更新（已有同名 style 时回写 textContent）', /style\.textContent\s*!==\s*css/.test(bundleSource))
}

// ------------------------------------------------------------------ 反推面板（图→词）布局回归
//
// 2026-11-16 老板问「反推面板是否有一样的问题」：根节点顶格视口高度（0.3.6）两种模式共用，
// 这里再把反推面板自己的两处「会不会被切」钉住 —— 长提示词必须能滚、底部按钮必须贴底不缩。
{
  const reverseCss = readFileSync(path.join(root, 'src', 'client', 'reverse.module.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const block = (selector) => {
    const at = reverseCss.indexOf(`${selector} {`)
    if (at < 0) return ''
    return reverseCss.slice(at, reverseCss.indexOf('}', at))
  }
  const card = block('.promptCard')
  check('反推：长提示词在卡片内滚动（不出界）', /flex:\s*1/.test(card) && /min-height:\s*\d+px/.test(card) && /overflow:\s*auto/.test(card), card.slice(0, 100))
  const foot = block('.leftFoot')
  check('反推：底部按钮贴底且不被压缩', /margin-top:\s*auto/.test(foot) && /flex:\s*none/.test(foot), foot.slice(0, 100))
  const right = block('.right')
  check('反推：窗口压矮时右栏可滚（不裁切内容）', /overflow-y:\s*auto/.test(right) && /min-height:\s*0/.test(right), right.slice(0, 100))
  check(
    '反推：右栏 min-height 含内边距（不把外层撑出 4px 兜底滚动）',
    /box-sizing:\s*border-box/.test(right),
    right.slice(0, 160),
  )
  const leftCol = block('.left')
  const leftBlocks = [...reverseCss.matchAll(/\.left\s*\{([^}]*)\}/g)].map((match) => match[1])
  const leftHasInnerScroll = leftBlocks.some((css) => /overflow(?:-[xy])?\s*:\s*(?:auto|scroll|hidden)/.test(css))
  check(
    '反推：左栏不设内部滚动（整栏一次排清，按钮不被滚动区吞掉）',
    leftBlocks.length > 0 && /overflow:\s*visible/.test(leftBlocks[0]) && !leftHasInnerScroll,
    leftCol.slice(0, 150),
  )
  check(
    '反推：左栏按 40% / 最宽 560px 给参数区留宽',
    /flex:\s*0\s+1\s+40%/.test(leftCol) && /max-width:\s*560px/.test(leftCol),
    leftCol.slice(0, 180),
  )
  const imgZone = block('.imgZone')
  check(
    '反推：参考图区固定 226px（空态上传卡与有图缩略图同高，不挤参数）',
    /flex:\s*none/.test(imgZone) && /height:\s*226px/.test(imgZone) && /min-height:\s*0/.test(imgZone),
    imgZone.slice(0, 150),
  )
  const dropHeight = Number.parseInt(/height:\s*(\d+)px/.exec(block('.imgDrop'))?.[1] ?? '0', 10)
  const emptyGap = Number.parseInt(/gap:\s*(\d+)px/.exec(block('.imgZoneEmpty'))?.[1] ?? '0', 10)
  const tipLine = Number.parseInt(/line-height:\s*(\d+)px/.exec(block('.tip'))?.[1] ?? '0', 10)
  check(
    '反推：空态固定高 = 上传卡 196 + 间距 12 + 提示 18 = 226',
    dropHeight + emptyGap + tipLine === 226,
    `${dropHeight} + ${emptyGap} + ${tipLine} = ${dropHeight + emptyGap + tipLine}`,
  )
  check(
    '反推：参数说明不被挤成窄列（min-width 100px 触发整条换到下一行）',
    /min-width:\s*100px/.test(block('.rowHint')),
    block('.rowHint').slice(0, 160),
  )
  const compactAt = reverseCss.indexOf('@container wordbody (max-width: 1000px)')
  const compactBlock = compactAt < 0 ? '' : reverseCss.slice(compactAt, reverseCss.indexOf('\n}', compactAt) + 2)
  check(
    '反推：≤1000px 两栏收紧参数控件并允许自填输入换行（768 标签与控件同行，1000 以下输入保底 160）',
    /\.band \.cl\s*\{[^}]*width:\s*40px/.test(compactBlock)
      && /\.band \.segBtn\s*\{[^}]*padding-left:\s*9px/.test(compactBlock)
      && /\.textRow\s*\{[^}]*flex-wrap:\s*wrap/.test(compactBlock)
      && /\.textInput\s*\{[^}]*flex:\s*1 1 160px/.test(compactBlock)
      && /\.textRow \.warnText\s*\{[^}]*flex:\s*1 1 100%/.test(compactBlock),
    compactBlock.slice(0, 300),
  )
  const studioSrc = readFileSync(path.join(root, 'src', 'client', 'StudioPanel.tsx'), 'utf8')
  check(
    '反推：紧凑高度由 StudioPanel 实测根高驱动（≤940px），不按视口媒体查询',
    /const COMPACT_ROOT_HEIGHT = 940/.test(studioSrc)
      && /const compact = height <= COMPACT_ROOT_HEIGHT/.test(studioSrc)
      && /element\.dataset\.studioCompact = compactAttr/.test(studioSrc)
      && !/@media\s*\(max-height/.test(reverseCss)
      && /\[data-studio-compact="true"\] \.left\s*\{[^}]*gap:\s*5px/.test(reverseCss)
      && /\[data-studio-compact="true"\] \.footNote\s*\{[^}]*display:\s*none/.test(reverseCss)
      && /\[data-studio-compact="true"\] \.textInput\s*\{[^}]*height:\s*30px/.test(reverseCss),
    reverseCss.slice(reverseCss.indexOf('[data-studio-compact="true"]'), reverseCss.indexOf('[data-studio-compact="true"]') + 500),
  )
  // M2/M3：外壳样式表里不许残留「误加给标题的截断」与「诊断小字的死代码」。
  const studioCssLocal = readFileSync(path.join(root, 'src', 'client', 'studio.module.css'), 'utf8')
  check('标题与模式按钮没有被误加截断样式（M2）', !/max-width:\s*46vw/.test(studioCssLocal))
  check('诊断小字样式已清理（M3）', !/\.buildChip/.test(studioCssLocal))
  check('弹层打开时锁右栏滚动（M6）', /\.right\[data-atlas-open\]/.test(reverseCss))
  const promptCardBlock = block('.promptCard')
  check('反推：提示词卡有最小高度（矮窗口里不塌成一条）', /min-height:\s*\d+px/.test(promptCardBlock), promptCardBlock.slice(0, 100))
}

// ------------------------------------------------ 反推两栏「高度不跟正文走」（2026-11-22）
//
// 老板报：左边放图那块会跟着右边正文一起变长，滚动条该长在提示词上而不是整块 body 上。
// 根因：v0.4.5 批三把 `.wordBody` 改成 `flex + flex-wrap: wrap` —— **多行 flex 的行高按
// 内容撑**（容器定高管不住行高），正文一长两栏就被拉长。实测 1262×900：body 852/1542、
// 左栏图像区 1377、提示词卡 clientHeight = scrollHeight（根本不滚）。
//
// 这批锁四条承重语义，实现细节（两层 div / 容器查询）不写死：
//   ① 两栏行必须是**单行** flex（nowrap）—— 改回 wrap 就复现「随正文变长」；
//   ② 行必须被内容区高度夹住（父层定高 + 行 flex:1），否则单行也没用；
//   ③ 窄面板的单列退路必须还在（容器查询竖排），且断点与两栏 min-width 之和**对得上**；
//   ④ 提示词卡自己滚 + 滚动条看得见（scrollbar-width: thin）。
{
  const studioCss = readFileSync(path.join(root, 'src', 'client', 'studio.module.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
  const reverseCss = readFileSync(path.join(root, 'src', 'client', 'reverse.module.css'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
  /** 取声明块；`from` 缺省时在整份样式里找。 */
  const blockOf = (css, selector, from = 0) => {
    const at = css.indexOf(`${selector} {`, from)
    if (at < 0) return ''
    return css.slice(at, css.indexOf('}', at))
  }
  const shell = blockOf(studioCss, '.wordBody')
  const row = blockOf(studioCss, '.wordBodyRow')
  check(
    '反推两栏：行容器单行（nowrap）+ 竖向可兜底滚动',
    /flex-wrap:\s*nowrap/.test(row) && /overflow-y:\s*auto/.test(row),
    row.slice(0, 120),
  )
  check(
    '反推两栏：外层撑满内容区高度并当尺寸容器（供容器查询）',
    /flex:\s*1/.test(shell) && /min-height:\s*0/.test(shell) && /container-type:\s*inline-size/.test(shell),
    shell.slice(0, 120),
  )
  // 否定断言：行容器（以及外层）都不许再用 wrap —— 这是这次回归的直接触发条件。
  check(
    '反推两栏：两栏行不再用 flex-wrap: wrap（回归触发点）',
    !/flex-wrap:\s*wrap/.test(row) && !/flex-wrap:\s*wrap/.test(shell),
    `${row.slice(0, 80)} | ${shell.slice(0, 80)}`,
  )
  // 窄面板退路：容器查询按**面板宽度**（不是视口）切竖排，断点要盖住两栏最小宽之和。
  const cqAt = studioCss.indexOf('@container')
  const cq = cqAt < 0 ? '' : studioCss.slice(cqAt, studioCss.indexOf('}', studioCss.indexOf('{', cqAt)))
  const cqBreakpoint = Number.parseInt(/max-width:\s*(\d+)px/.exec(studioCss.slice(cqAt))?.[1] ?? '0', 10)
  const leftMin = Number.parseInt(/min-width:\s*(\d+)px/.exec(blockOf(reverseCss, '.left'))?.[1] ?? '0', 10)
  const rightMin = Number.parseInt(/min-width:\s*(\d+)px/.exec(blockOf(reverseCss, '.right'))?.[1] ?? '0', 10)
  const gapPx = Number.parseInt(/gap:\s*(\d+)px/.exec(row)?.[1] ?? '0', 10)
  const needed = leftMin + rightMin + gapPx
  check(
    '反推两栏：窄面板用容器查询切竖排（不是媒体查询）',
    cqAt >= 0 && /flex-direction:\s*column/.test(cq) && !/@media/.test(studioCss.slice(cqAt, cqAt + 400)),
    cq.slice(0, 120),
  )
  check(
    '反推两栏：竖排断点 ≥ 两栏最小宽之和（300+320+16=636）且留有余量',
    needed > 0 && cqBreakpoint >= needed && cqBreakpoint <= needed + 40,
    `断点 ${cqBreakpoint} / 需要 ${needed}（左 ${leftMin} + 右 ${rightMin} + 间隙 ${gapPx}）`,
  )
  check(
    '反推两栏：竖排时两栏按内容高（不按容器分高度）',
    /\.wordBodyRow\s*>\s*div[^{]*\{[^}]*flex:\s*0\s+0\s+auto/.test(studioCss.slice(cqAt)),
    studioCss.slice(cqAt, cqAt + 260).replace(/\s+/g, ' '),
  )
  check(
    '反推：提示词卡滚动条套主题色（覆盖式滚动条按平台默认出，外观改细条）',
    /\.promptCard::-webkit-scrollbar\s*\{[^}]*width:\s*\d+px/.test(reverseCss)
    && /\.promptCard::-webkit-scrollbar-thumb\s*\{[^}]*background:\s*var\(--dsw-alias/.test(reverseCss),
    reverseCss.slice(reverseCss.indexOf('.promptCard::-webkit-scrollbar'), reverseCss.indexOf('.promptCard::-webkit-scrollbar') + 120),
  )
  check('外壳真的渲染了两栏行容器（结构没被绕过）',
    /styles\.wordBodyRow/.test(readFileSync(path.join(root, 'src', 'client', 'StudioPanel.tsx'), 'utf8')))
}

// 历史详情按需取（2026-11-17 OCR 评审）：列表瘦身后这几条是功能正确性的护栏。
{
  const panelText = readFileSync(path.join(root, 'src', 'client', 'ImageGenPanel.tsx'), 'utf8')
  const apiText = readFileSync(path.join(root, 'src', 'client', 'api.ts'), 'utf8')
  // H1：舞台恢复的图（不经过点击）也要自动补详情，否则结果行会谎报「未保存」。
  check('H1 舞台恢复时自动补详情', /自动补一次详情/u.test(panelText) && /imageDetail\(previewId\)/u.test(panelText))
  // H2：异步详情回来先比对当前预览 id，避免「预览 A、提示词 B」。
  check('H2 详情返回有竞态守卫', /previewIdRef\.current !== /u.test(panelText))
  // M2：判据看「完整字段」而不是 prompt 是否为空。
  check('M2 用 hasFullDetail 判断是否需要取详情', /export function hasFullDetail/u.test(apiText) && /hasFullDetail\(/u.test(panelText))
  // M4：覆盖表有上限，不许无限增长。
  // 2026-11-29：覆盖表改成 LRU 20（`DETAIL_CACHE_LIMIT`），断言钉「有上限且不超过 64」。
  const detailLimit = /DETAIL_CACHE_LIMIT\s*=\s*(\d+)/u.exec(panelText)
  check('M4 详情覆盖表有上限', detailLimit !== null && Number(detailLimit[1]) <= 64, detailLimit?.[0] ?? '未找到 DETAIL_CACHE_LIMIT')
}

// 侧栏那一行的 label 是函数：壳每次取都会调，第二次取必须还是同一个值。

check(
  'label() 可重复调用且结果稳定',
  sidebar?.options?.label?.() === '图像创作' && sidebar?.options?.label?.() === '图像创作',
)

// ---------------------------------------------------------- 配置冲突判定（2026-12-01 P2-A4/A5）

const { planConfigConflicts } = clientExports
if (typeof planConfigConflicts === 'function') {
  const sizeField = { name: 'size', label: '尺寸', control: 'text', valueType: 'string', group: 'output', clearable: true, default: '' }
  const qualityField = { name: 'quality', label: '质量', control: 'select', valueType: 'string', group: 'output', values: ['low', 'high'], clearable: false, default: 'low' }
  const baseParams = { aspectRatio: '16:9', resolution: '1K', count: '1', quality: 'high' }

  /*
   * P2-A5：可留空的「尺寸」用户没填 = 没设，配置里的 2K 会作为默认生效 —— 这不是冲突。
   * 旧判据把这种情况报成「配置不生效、面板值会原样发出」，方向正好反了。
   */
  const clearableEmpty = planConfigConflicts('{"size":"2K"}', [sizeField], baseParams, {})
  check('可留空字段留空时不报配置冲突（尺寸）', clearableEmpty.length === 0, JSON.stringify(clearableEmpty))
  const clearableFilled = planConfigConflicts('{"size":"2K"}', [sizeField], baseParams, { size: '4K' })
  check('面板填了不同值才算冲突（尺寸）', clearableFilled.includes('尺寸'), JSON.stringify(clearableFilled))

  /*
   * P2-A4：openai / gemini / custom 的 `/models` 恒为空，面板渲染的是 LEGACY_FIELDS 四项；
   * 判据必须用同一批字段，否则这三种协议下「配置不生效」提示永远不出现。
   */
  const legacyQuality = planConfigConflicts('{"quality":"low"}', [qualityField], baseParams, {})
  check('非 openrouter 协议下质量冲突仍能报出', legacyQuality.includes('质量'), JSON.stringify(legacyQuality))

  /*
   * 接线断言：上面证明函数能用，这里证明调用点真的传了 LEGACY_FIELDS 兜底。
   * 读源码是弱判据，但这条接线无法用纯函数表达（它在组件内部）。
   */
  const panelSource = readFileSync(path.join(root, 'src', 'client', 'ImageGenPanel.tsx'), 'utf8')
  check(
    '冲突判定接上了 LEGACY_FIELDS 兜底',
    /conflictFields\s*=\s*visibleParameters\.length > 0 \? visibleParameters : LEGACY_FIELDS/u.test(panelSource),
  )
}


// ---------------------------------------------------------------------- 汇总

console.log()
if (failures.length > 0) {
  console.error(`${failures.length} 项失败：`)
  for (const line of failures) console.error(`  - ${line}`)
  process.exitCode = 1
} else {
  console.log('渲染自检全绿')
}
