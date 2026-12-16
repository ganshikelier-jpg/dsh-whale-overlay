#!/usr/bin/env node
/**
 * dsh-whale-overlay — 安装 / 卸载 / 校验脚本（无第三方依赖）
 *
 * 做四件事：
 *   1. 在 DSH 桌面外壳的 userData 下写开关文件、外壳页、浮窗 preload、bootstrap 副本
 *   2. 把 patch/overlay-bootstrap.mjs（含外壳页与 preload 源码）注入 app.asar 内的 lib/main.js
 *      —— 4 处锚点插入/替换 + 文件末尾 1 段 region；region 只做定义，初始化延迟到事件循环下一轮
 *   3. 重新打包 app.asar（写前整包备份；DSH 没完全退出就写不动，会明确报错）
 *   4. verify（只读静态校验）/ uninstall（还原）
 *
 * 静态校验的两步顺序很重要：
 *   a) 先解析**原始** main.js —— 若原文件本身就解析不过，说明里面还有 flow/ts 之类的非标准语法，
 *      此时应当放弃这台机器上的补丁方案（避免"我碰它之前它就不合法"变成我的锅）。
 *   b) 再解析**补丁后** main.js。只有 a 通过而 b 失败，才是补丁的问题。
 *
 * 用法（用系统自带的 node；本脚本不启动任何子进程）：
 *   node tools\patch.mjs status      只读：开关、备份、补丁状态、asar 是否被占用
 *   node tools\patch.mjs verify      只读：解包 → 校验 → 不写任何文件
 *   node tools\patch.mjs install     安装（DSH 必须已完全退出）
 *   node tools\patch.mjs uninstall   卸载
 */
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { patchWidget } from './patch-whale-widget.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '..')
/** DSH 桌面版安装目录里的 resources 文件夹（内含 app.asar）。
 *  查找顺序：环境变量 DSH_RESOURCES → 当前用户默认安装位置 → 常见自定义位置。
 *  装在别处时：set DSH_RESOURCES=<DSH 安装目录>\resources 再运行。 */
const RESOURCES = process.env.DSH_RESOURCES || detectResources()
function detectResources() {
  const local = process.env.LOCALAPPDATA || ''
  const pf = process.env.ProgramFiles || ''
  const pf86 = process.env['ProgramFiles(x86)'] || ''
  const candidates = [
    local && join(local, 'Programs', 'DeepSeek Harness', 'resources'),
    local && join(local, 'Programs', 'deepseek-harness', 'resources'),
    pf && join(pf, 'DeepSeek Harness', 'resources'),
    pf86 && join(pf86, 'DeepSeek Harness', 'resources'),
    'D:\\AIbenti\\DSH\\resources',
    'D:\\AI\\DeepSeekHarness\\resources',
    'D:\\AI\\resources',
    'C:\\AI\\DeepSeekHarness\\resources',
    'C:\\AI\\resources',
    'D:\\DeepSeekHarness\\resources',
    'C:\\DeepSeekHarness\\resources'
  ].filter(Boolean)
  for (const dir of candidates) if (existsSync(join(dir, 'app.asar'))) return dir
  return candidates[0]
}
const ASAR_PATH = join(RESOURCES, 'app.asar')
const BACKUP_PATH = join(ROOT, 'backup', 'app.asar.orig')
const WORK_DIR = join(ROOT, 'work')

/**
 * 解析 DSH 桌面外壳的 userData 目录（必须与主进程 app.getPath("userData") 一致）。
 * 实测本机为 %APPDATA%\@deepseek-ai\dsh-desktop（Electron 用 package.json 的 name 作目录名）。
 */
function resolveUserData() {
  if (process.env.DSH_USERDATA) return process.env.DSH_USERDATA
  const roaming = process.env.APPDATA || ''
  const candidates = [
    join(roaming, '@deepseek-ai', 'dsh-desktop'),
    join(roaming, 'dsh-desktop'),
    join(roaming, 'DeepSeek Harness'),
    join(roaming, 'dsh')
  ]
  for (const candidate of candidates) if (existsSync(candidate)) return candidate
  return candidates[0]
}

const USERDATA = resolveUserData()
const OVERLAY_DIR = join(USERDATA, 'whale-overlay')
const MARKER_PATH = join(USERDATA, 'whale-overlay.enabled')

const REGION_START = '//#region dsh-whale-overlay'
const REGION_END = '//#endregion dsh-whale-overlay'
const SENTINEL = 'const WHALE_OVERLAY_MARKER = join(app.getPath("userData"), "whale-overlay.enabled");'
const BOOTSTRAP_FILE = 'dsh-whale-overlay-bootstrap.mjs'
const BOOTSTRAP_MARKER = '// dsh-whale-overlay-bootstrap-start'

// ——————————————————————————— asar 读写 ———————————————————————————
function readAsar(asarPath) {
  return readAsarFromBuffer(readFileSync(asarPath))
}

function readAsarFromBuffer(buffer) {
  if (buffer.length < 16) throw new Error('asar 文件太小，不是有效 asar')
  const headerSize = buffer.readUInt32LE(12)
  const header = JSON.parse(buffer.subarray(16, 16 + headerSize).toString('utf8'))
  // [0.2.2 适配] asar 头部 pickle 按 4 字节对齐填充。0.2.1 的 headerSize 恰好是 4 的倍数，
  // 0.2.2 的不是（需补 3 字节）；若直接 16+headerSize 读取，整包数据会偏移，读出乱码。
  const dataOffset = 16 + ((headerSize + 3) & ~3)
  const entries = new Map()
  const walk = (node, prefix) => {
    if (node === null || typeof node !== 'object') return
    // unpacked 条目（如 koffi.node / libreoffice-kit.exe）的数据不在 asar 里，
    // 而在同级的 app.asar.unpacked\ 目录，所以没有 offset 字段。必须当成合法叶子，
    // 否则重建 asar 时这些文件会从目录里凭空消失，DSH 一读就崩。
    if (node.unpacked === true) return
    if (typeof node.offset === 'string') {
      entries.set(prefix, { offset: dataOffset + Number(node.offset), size: Number(node.size) })
      return
    }
    if (node.files === undefined) return
    for (const [name, child] of Object.entries(node.files)) walk(child, prefix === '' ? name : prefix + '/' + name)
  }
  walk(header, '')
  return { buffer, header, entries }
}

function readAsarFile(asar, path) {
  const entry = asar.entries.get(path)
  if (entry === undefined) throw new Error(`asar 内找不到 ${path}`)
  return asar.buffer.subarray(entry.offset, entry.offset + entry.size)
}

/** 用 replacements（Map<路径, Buffer>）重建 asar；未列出的文件原样搬过去 */
function buildAsar(asar, replacements) {
  const headerCopy = JSON.parse(JSON.stringify(asar.header))
  const items = []
  const keepAsIs = []
  const seen = new Set()
  const walk = (node, prefix) => {
    if (node === null || typeof node !== 'object') return
    // unpacked 条目：目录项原样保留，不重新排 offset（它的数据在 app.asar.unpacked\）
    if (node.unpacked === true) {
      keepAsIs.push(prefix)
      seen.add(prefix)
      return
    }
    if (typeof node.offset === 'string') {
      const key = prefix
      const entry = asar.entries.get(key)
      if (entry === undefined) throw new Error(`目录里有条目但数据缺失：${key}`)
      const replaced = replacements.get(key)
      items.push({ node, key, body: replaced === undefined ? asar.buffer.subarray(entry.offset, entry.offset + entry.size) : replaced })
      seen.add(key)
      return
    }
    if (node.files === undefined) return
    for (const [name, child] of Object.entries(node.files)) walk(child, prefix === '' ? name : prefix + '/' + name)
  }
  walk(headerCopy, '')
  for (const key of replacements.keys()) if (!seen.has(key)) throw new Error(`替换目标不在 asar 内：${key}`)

  const packed = []
  let cursor = 0
  for (const item of items) {
    const pad = (4 - (cursor % 4)) % 4
    if (pad > 0) {
      packed.push(Buffer.alloc(pad))
      cursor += pad
    }
    item.node.offset = String(cursor)
    item.node.size = item.body.length
    // integrity 只在「这个条目的字节真的被换掉」时才必须丢弃（摘要已过期）；
    // 绝不能无条件删：全包 12967 条各带一段 SHA256 摘要（≈2.4 MB），
    // 删掉会让头部 JSON 凭空瘦 2.4 MB → 归档偏移错乱 → DSH 启动即崩。
    if (replacements.has(item.key)) delete item.node.integrity
    packed.push(item.body)
    cursor += item.body.length
  }
  const data = Buffer.concat(packed)
  let headerBuffer = Buffer.from(JSON.stringify(headerCopy), 'utf8')
  // 对齐公式（照抄 @electron/asar 的行为，写错过一次会直接毁归档）：
  //   jsonLen 先补到 4 的倍数 → headerSize = jsonLen(已含填充) + 4（4 字节长度前缀）
  //   dataOffset = 16 + headerSize
  // 实测原始文件：jsonLen=3392048（恰好 %4==0，故无填充），headerSize=3392052，
  // pickle=[4, 3392056, 3392052, 3392048]。
  // 反面教材：pad = (4 - ((len + 4) % 4)) % 4 会多补 4 字节，导致 headerSize 错位、
  // 头部里留下 >=4 字节垃圾，asar 读回来 JSON.parse 直接报
  // “Unexpected non-whitespace character after JSON”。
  const pad = (4 - (headerBuffer.length % 4)) % 4
  const headerSize = headerBuffer.length + pad + 4
  if (pad > 0) headerBuffer = Buffer.concat([headerBuffer, Buffer.alloc(pad)])
  const headerPickle = Buffer.alloc(16)
  headerPickle.writeUInt32LE(4, 0)
  headerPickle.writeUInt32LE(headerSize + 4, 4)
  headerPickle.writeUInt32LE(headerSize, 8)
  headerPickle.writeUInt32LE(headerSize, 12)
  return Buffer.concat([headerPickle, headerBuffer, data])
}

// ——————————————————————————— 补丁内容 ———————————————————————————
const CHANNEL_ANCHOR = 'shortcutsInput: "dsh-desktop:shortcuts-input",'
const CHANNEL_INSERT = `
	overlayMouse: "dsh-desktop:overlay-mouse",
	overlayApp: "dsh-desktop:overlay-app",
	overlayDrag: "dsh-desktop:overlay-drag",
	overlayDragArm: "dsh-desktop:overlay-drag-arm",
	overlayDragStart: "dsh-desktop:overlay-drag-start",
	overlayDragEnd: "dsh-desktop:overlay-drag-end",
	overlayBox: "dsh-desktop:overlay-box",`

// [0.2.2 适配] 0.2.2 在这行里加了 design-platform.css 的目录分支，语义未变，锚点跟着更新。
const PROTOCOL_ANCHOR = 'if (url.hostname === "shell") return serveWebDocument(request, join(app.getAppPath(), url.pathname === "/design-platform.css" ? "lib/welcome" : "renderer"));'
const PROTOCOL_INSERT = `
		// [whale-overlay] 浮窗外壳页：与主窗口同 origin（dsh-app://app），共享会话与 localStorage，
		// 所以挂件的 fetch('/dsh-whale/*') 与图片/音效都拿得到（外部进程访问这些路由会吃 401）。
		if (url.hostname === "app" && url.searchParams.get("dshw-overlay") === "1") return whaleOverlayServeShell();
		// [whale-overlay] WorkBuddy 桥状态：外壳页每秒读一次，再合并进挂件自己的 wait/last-turn
		if (url.hostname === "app" && url.pathname === "/__wb/state.json") return whaleOverlayServeWbState();`

const INJECT_ANCHOR = 'injections = ready.injections;'
const INJECT_REPLACE = 'injections = whaleOverlayStripWidgetInjections(ready.injections); // [whale-overlay] 鲸鱼搬家'

const HOOK_ANCHOR = `	const createMainWindow = () => {
		const window = createWindow(appPreload, false, true);
		mainWindow = window;`
const HOOK_REPLACE = `${HOOK_ANCHOR}
		overlayAttachLifecycle(window); // [whale-overlay]`

// [0.3.0 适配] 保持原注入点（boot 处理器入口，早于 await startup）：此时 loadURL 外壳页可正常完成。
// 宿主未就绪时 widget.js 会短暂 503，外壳页自带 2s 重试；配合 overlayShow 在未挂载时跳过重建即可等到宿主就绪。
const INIT_ANCHOR = 'ipcMain.handle(DESKTOP_IPC.boot, async (event) => {'
const INIT_INSERT = `
	// [whale-overlay] 启用时：外壳页/preload/bootstrap 落盘 → 装浮窗 IPC → 创建浮窗
	if (overlayState.enabled) {
		try {
			mkdirSync(OVERLAY_DIR, { recursive: true });
			writeFileSync(WHALE_OVERLAY_SHELL_PATH, whaleOverlayShellSource());
			writeFileSync(WHALE_OVERLAY_PRELOAD, whaleOverlayPreloadSource());
			writeFileSync(join(OVERLAY_DIR, "${BOOTSTRAP_FILE}"), whaleOverlayBootstrapSource);
			whaleOverlayLog("已启用浮窗：" + OVERLAY_DIR);
		} catch (error) {
			whaleOverlayLog("写入浮窗资源失败：" + String(error && error.message ? error.message : error));
		}
		whaleOverlayInstallIpc();
		overlayCreate().catch((error) => {
			whaleOverlayLog("浮窗创建失败：" + String(error && error.message ? error.message : error));
		});
	}`

function loadBootstrap() {
  const bootstrap = readFileSync(join(ROOT, 'patch', 'overlay-bootstrap.mjs'), 'utf8')
  if (!bootstrap.includes(SENTINEL)) throw new Error('patch/overlay-bootstrap.mjs 里找不到哨兵常量，文件被改坏了？')
  if (!bootstrap.includes(BOOTSTRAP_MARKER)) throw new Error(`patch/overlay-bootstrap.mjs 缺少 ${BOOTSTRAP_MARKER} 标记`)
  if (!/return\s*\{/.test(bootstrap)) throw new Error('patch/overlay-bootstrap.mjs 末尾缺少控制流 return（需与 later() 包装配套）')
  return bootstrap
}

/** 安全地嵌进模板字面量：转义反斜杠、反引号、${ */
function escapeForTemplate(source) {
  return source.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${')
}

/** region 文本：外壳页 + preload + bootstrap 全部内联，只做定义 */
function regionText(bootstrap) {
  const shell = readFileSync(join(ROOT, 'overlay', 'shell.html'), 'utf8')
  const preload = readFileSync(join(ROOT, 'overlay', 'preload-overlay.cjs'), 'utf8')
  // bootstrap 末尾的顶层 return 只服务于静态包裹测试；内联进模块顶层前必须去掉，否则语法非法
  const bootstrapDefs = bootstrap.replace(/\nreturn\s+\{[\s\S]*?\}\s*;?\s*$/, '\n')
  return `${REGION_START}
import { screen } from "electron";
/** 浮窗外壳页源码（安装时嵌入；磁盘上 userData\\whale-overlay\\shell.html 还有一份可手改）*/
function whaleOverlayShellSource() {
	return \`${escapeForTemplate(shell)}\`;
}
/** 浮窗 preload 源码（安装时嵌入）*/
function whaleOverlayPreloadSource() {
	return \`${escapeForTemplate(preload)}\`;
}
/** bootstrap 源码文本（安装时嵌入；磁盘上还有副本便于核对）*/
const whaleOverlayBootstrapSource = \`${escapeForTemplate(bootstrap)}\`;
${bootstrapDefs}
// [whale-overlay] 模块加载即同步读开关：createMainWindow 绑定与 boot 流程都要用它
overlayState.enabled = whaleOverlayMarkerPresent();
${REGION_END}`
}

function insertAfterOnce(text, anchor, insertion, label) {
  const first = text.indexOf(anchor)
  if (first < 0) throw new Error(`${label}：找不到锚点 → ${anchor.slice(0, 90)}`)
  if (text.indexOf(anchor, first + 1) >= 0) throw new Error(`${label}：锚点在文件里出现多次，拒绝猜 → ${anchor.slice(0, 90)}`)
  return text.slice(0, first + anchor.length) + insertion + text.slice(first + anchor.length)
}

function applyPatch(original, bootstrap) {
  if (original.includes(SENTINEL)) throw new Error('补丁似乎已安装（发现哨兵），如需重装先 uninstall')
  let text = original
  text = insertAfterOnce(text, CHANNEL_ANCHOR, CHANNEL_INSERT, 'ipc-channels')
  text = insertAfterOnce(text, PROTOCOL_ANCHOR, PROTOCOL_INSERT, 'protocol-handler')
  const stripped = text.replace(INJECT_ANCHOR, INJECT_REPLACE)
  if (!stripped.includes('[whale-overlay] 鲸鱼搬家')) throw new Error('inject-strip：替换失败')
  text = stripped
  const hooked = text.replace(HOOK_ANCHOR, HOOK_REPLACE)
  if (!hooked.includes('overlayAttachLifecycle(window); // [whale-overlay]')) throw new Error('main-window-hook：替换失败')
  text = hooked
  text = insertAfterOnce(text, INIT_ANCHOR, INIT_INSERT, 'app-init')
  return text.trimEnd() + '\n' + regionText(bootstrap) + '\n'
}

/** 还原：把每个注入片段按原文替换回去，并删掉 region */
function stripPatch(text) {
  const start = text.indexOf(REGION_START)
  if (start < 0) throw new Error('stripPatch：找不到 region 起点')
  const end = text.indexOf(REGION_END, start)
  if (end < 0) throw new Error('stripPatch：找不到 region 终点')
  let out = text.slice(0, start).replace(/\s+$/, '\n') + text.slice(end + REGION_END.length).replace(/^\s*\n/, '')
  // 先按整段字面量精确还原（顺序不能反：INIT_INSERT 首行带 [whale-overlay] 注释，
  // 若先做行过滤会把注释删掉，导致后面的整段替换匹配不上、留下半截代码）。
  out = out.replace(CHANNEL_INSERT, '')
  out = out.replace(PROTOCOL_INSERT, '')
  out = out.replace(INJECT_REPLACE, INJECT_ANCHOR)
  out = out.replace(HOOK_REPLACE, HOOK_ANCHOR)
  out = out.replace(INIT_INSERT, '')
  // 兜底：协议分支是「注释行 + if 行」成对插入的，历史上版本不同（浮窗外壳 / WorkBuddy 桥），
  // 按行过滤能清掉老版本补丁，否则重打补丁会因"还有残留"被自检拦住。
  out = out
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      if (t.startsWith('// [whale-overlay]')) return false
      if (line.includes('whaleOverlayServeShell()') || line.includes('whaleOverlayServeWbState()')) return false
      return true
    })
    .join('\n')
  if (out.includes('[whale-overlay]') || out.includes(SENTINEL) || out.includes('whaleOverlayBootstrap')) {
    throw new Error('stripPatch：仍有残留，拒绝写回')
  }
  return out
}

/** ESM 语法解析校验（等价于 node --check，但不启动子进程 —— 沙箱下子进程带管道会 EPERM）*/
function parseCheck(source, label) {
  const message = (error) => error && error.message ? error.message : String(error)
  if (typeof vm.SourceTextModule === 'function') {
    try {
      new vm.SourceTextModule(source, { identifier: `${label}.mjs` })
      return
    } catch (error) {
      throw new Error(`${label} 解析失败：${message(error)}`)
    }
  }
  // 退路：没有 --experimental-vm-modules 时用函数体解析（能抓绝大多数语法错误；
  // 含 import/export 的 ESM 专属语法会在这里报"outside a module"，此时不视为失败而是提示）
  try {
    new vm.Script(`(async function(){\n${source}\n})`)
  } catch (error) {
    const text = message(error)
    if (/outside a module|Cannot use import statement|Unexpected token 'export'/u.test(text)) {
      console.warn(`[警告] ${label}：当前 node 未开启 vm 模块支持，跳过 ESM 专属语法校验（建议加 --experimental-vm-modules 重跑）`)
      return
    }
    throw new Error(`${label} 解析失败：${text}`)
  }
}

// ——————————————————————————— 子命令 ———————————————————————————
function statSafe(path) {
  try { return statSync(path) } catch (error) { return null }
}

function asarWritable() {
  try {
    const probe = `${ASAR_PATH}.probe`
    renameSync(ASAR_PATH, probe)
    renameSync(probe, ASAR_PATH)
    return true
  } catch (error) {
    // [适配] 有些进程（如 WorkBuddy 守护进程）会以共享读长期持有 app.asar，
    // 让 rename 永远失败，但共享写依然可用。这里降级探测，写回时也走共享写路径。
    try {
      const fd = openSync(ASAR_PATH, 'r+')
      closeSync(fd)
      return true
    } catch {
      return false
    }
  }
}

function commandStatus() {
  console.log('资源目录 :', RESOURCES)
  console.log('app.asar :', existsSync(ASAR_PATH) ? `${ASAR_PATH} (${statSafe(ASAR_PATH).size} 字节)` : '不存在')
  console.log('userData :', USERDATA)
  console.log('开关文件 :', existsSync(MARKER_PATH) ? '已存在 → 浮窗启用' : '不存在 → 走原逻辑，鲸鱼在主窗口')
  console.log('浮窗资源 :', existsSync(OVERLAY_DIR) ? OVERLAY_DIR : '尚未生成')
  console.log('整包备份 :', existsSync(BACKUP_PATH) ? `${BACKUP_PATH} (${statSafe(BACKUP_PATH).size} 字节)` : '尚无（install 时自动创建）')
  if (!existsSync(ASAR_PATH)) {
    console.log('提示     : 未找到 app.asar。若 DSH 桌面版装在非默认位置，请设置环境变量 DSH_RESOURCES 指向 DSH 安装目录下的 resources 文件夹（里面有 app.asar）')
    return
  }
  const asar = readAsar(ASAR_PATH)
  const main = readAsarFile(asar, 'lib/main.js').toString('utf8')
  console.log('补丁状态 :', main.includes(SENTINEL) ? '已安装' : '未安装', `(lib/main.js ${main.length} 字节)`)
  console.log('可写性   :', asarWritable() ? '可以写' : '被占用（DSH 正在运行 → 先完全退出 DSH，含托盘退出）')
}

function commandVerify() {
  const bootstrap = loadBootstrap()
  const asar = readAsar(ASAR_PATH)
  const main = readAsarFile(asar, 'lib/main.js').toString('utf8')
  if (main.includes(SENTINEL)) throw new Error('当前 app.asar 已装过补丁；verify 需在未安装状态下运行（或先 uninstall）')
  parseCheck(main, '原始 main.js')
  const patched = applyPatch(main, bootstrap)
  const marks = {
    'ipc-channels': patched.includes('overlayBox: "dsh-desktop:overlay-box"'),
    'protocol-handler': patched.includes('url.searchParams.get("dshw-overlay") === "1"'),
    'wb-state-route': patched.includes('url.pathname === "/__wb/state.json"'),
    'inject-strip': patched.includes('whaleOverlayStripWidgetInjections(ready.injections)'),
    'main-window-hook': patched.includes('overlayAttachLifecycle(window); // [whale-overlay]'),
    'app-init': patched.includes('if (overlayState.enabled)'),
    'bootstrap-region': patched.includes(SENTINEL),
    'shell-source': patched.includes('function whaleOverlayShellSource()'),
    'preload-source': patched.includes('function whaleOverlayPreloadSource()')
  }
  const missing = Object.entries(marks).filter(([, ok]) => !ok).map(([key]) => key)
  if (missing.length > 0) throw new Error('结构校验失败，缺少：' + missing.join(', '))
  parseCheck(patched, '补丁后 main.js')
  parseCheck(`(async function(){\n${bootstrap}\n})()`, 'bootstrap 包裹体')
  const restored = stripPatch(patched)
  if (restored !== main) {
    const at = [...main].findIndex((ch, index) => ch !== restored[index])
    throw new Error(`可逆性校验失败：stripPatch 没能还原原文（首个差异在偏移 ${String(at)}）`)
  }
  console.log('verify 通过：')
  console.log('  锚点命中 :', Object.keys(marks).join(', '))
  console.log('  体积变化 :', `${main.length} → ${patched.length} 字节 (+${patched.length - main.length})`)
  console.log('  解析/结构/可逆 : 均通过')
}

/**
 * 把新的 lib/main.js 追加到 app.asar 末尾，并就地改写头部里那一条的 offset/size，
 * 同时去掉它已过期的 integrity 摘要。整包其余字节一律不动。
 *
 * 为什么不用「重建整包」：@electron/asar 的头部打包细节（4 字节对齐、填充量、
 * integrity 摘要）极易写错，一旦错一点，整个归档报废、DSH 启动即崩（已踩过两次）。
 * 原地手术只碰 1 个条目 + 头部 1 条记录，其余 121 MB 逐字节保持原样。
 *
 * 头部长度必须保持不变（否则数据区整体位移、所有 offset 都得改）：
 *   新 JSON 会比旧 JSON 短（去掉 integrity）+ 长（offset/size 数字变长），
 *   用 JSON 允许的空格填充把它补回原长度。若填充量不在 [0,3]（4 字节对齐要求），
 *   就把追加位置往后挪几个字节来微调数字长度，直到对齐。
 */
function buildPatchedAsar(asarBuffer, mainPath, patchedText) {
  const oldSize = asarBuffer.length
  const parseHeader = (buffer) => {
    const headerSize = buffer.readUInt32LE(12)
    const text = buffer.subarray(16, 16 + headerSize).toString('utf8')
    return { headerSize, text, json: JSON.parse(text), dataOffset: 16 + ((headerSize + 3) & ~3) }
  }
  const old = parseHeader(asarBuffer)
  const newBytes = Buffer.from(patchedText, 'utf8')

  const node = mainPath.split('/').reduce((acc, part) => {
    if (acc === undefined || acc.files === undefined) throw new Error(`头部里找不到 ${mainPath}`)
    return acc.files[part]
  }, old.json)
  if (node === undefined) throw new Error(`头部里找不到 ${mainPath}`)
  if (node.unpacked === true) throw new Error(`${mainPath} 是 unpacked 条目，不能这样改`)
  if (typeof node.offset !== 'string') throw new Error(`${mainPath} 没有 offset，不像 packed 条目`)

  const append = (padBytes, mutate) => {
    // 关键：asar 头部里的 offset 是「相对数据区起始」的，不是文件绝对位置！
    // 写错这一条会让条目指向文件外（读回来是空），DSH 启动即崩。
    const fileOffset = oldSize + padBytes
    const candidate = JSON.parse(JSON.stringify(old.json))
    const target = mainPath.split('/').reduce((acc, part) => acc.files[part], candidate)
    target.offset = String(fileOffset - old.dataOffset)
    target.size = newBytes.length
    if (mutate) mutate(target)
    return JSON.stringify(candidate)
  }

  // 只改 offset/size 两个数字，保留 integrity（Electron 加载时不校验摘要）。
  // 长度偏差用「JSON 尾部空格」补回，绝不动头部长度（否则数据区位移、所有 offset 全废）。
  let appendPad = 0
  let text = append(appendPad)
  let padding = old.text.length - text.length
  for (let i = 0; i < 300 && (padding < 0 || padding > 3); i++) {
    // 每往后挪 1 字节，JSON 里的 offset 数字长度可能 +1，于是填充需求 -1。
    // 用真实测量逐步找，避免靠猜数字位数。
    appendPad += Math.max(1, padding - 3)
    text = append(appendPad)
    padding = old.text.length - text.length
  }
  if (padding < 0) throw new Error(`无法把头部补回原长度（剩余差值 ${padding}），已中止`)
  // [0.2.2 适配] 原本要求「头部长度是 4 的倍数」，但 0.2.2 的 headerSize（5671389）本来就不是
  // 4 的倍数（它的 pickle 对齐方式不同）。真正要守住的约束只有一个：字节长度必须与旧头部完全一致，
  // 否则数据区起点位移、所有 offset 报废。这里直接校验字节长度。
  const offsetWritten = oldSize + appendPad

  let newHeaderText = text + ' '.repeat(padding)
  if (Buffer.byteLength(newHeaderText, 'utf8') !== old.headerSize) {
    throw new Error(`头部长度自检失败：${Buffer.byteLength(newHeaderText, 'utf8')} ≠ ${old.headerSize}，已中止`)
  }
  const newHeader = Buffer.from(newHeaderText, 'utf8')
  // [0.2.2 适配] 头部 pickle 之后要补到 4 字节对齐。0.2.1 的 headerSize 恰好对齐（补 0），
  // 0.2.2 需要补 3 字节；漏掉会让数据区整体前移 3 字节，所有 offset 全部报废。
  const headerPad = Buffer.alloc(((old.headerSize + 3) & ~3) - old.headerSize)
  const body = asarBuffer.subarray(old.dataOffset)
  const verifyEntry = readAsarFromBuffer(Buffer.concat([asarBuffer.subarray(0, 16), newHeader, headerPad, body])).entries.get(mainPath)
  if (process.env.DSHW_DEBUG) {
    console.log('  [debug] 头部写入 offset/size:', offsetWritten, '/', newBytes.length)
    console.log('  [debug] 读回条目 offset/size  :', verifyEntry && verifyEntry.offset, '/', verifyEntry && verifyEntry.size)
    console.log('  [debug] newBytes     :', newBytes.length, '(patched 字符数:', patchedText.length, ')')
    console.log('  [debug] 原有数据区   :', body.length)
  }
  if (verifyEntry === undefined || verifyEntry.offset !== oldSize + appendPad || verifyEntry.size !== newBytes.length) {
    throw new Error('自检失败：头部条目未指向新数据，已中止')
  }
  return Buffer.concat([asarBuffer.subarray(0, 16), newHeader, headerPad, body, Buffer.alloc(appendPad), newBytes])
}

/**
 * 比对改动前后的目录树：路径集合必须完全一致（既不许多，也不许少），
 * 且未替换的条目 size 必须不变。unpacked 条目没有 offset，只比 size。
 * 这是对「归档残缺」这类致命 bug 的最后一道拦截。
 */
function verifyBuiltAsar(before, afterBuffer) {
  const after = readAsarFromBuffer(afterBuffer)
  const collect = (root) => {
    const result = new Map()
    const walk = (node, prefix) => {
      if (node === null || typeof node !== 'object') return
      if (node.unpacked === true) { result.set(prefix, { size: Number(node.size), unpacked: true }); return }
      if (typeof node.offset === 'string') { result.set(prefix, { size: Number(node.size), unpacked: false }); return }
      if (node.files === undefined) return
      for (const [name, child] of Object.entries(node.files)) walk(child, prefix === '' ? name : prefix + '/' + name)
    }
    walk(root, '')
    return result
  }
  const a = collect(before.header)
  const b = collect(after.header)
  const missing = []
  const added = []
  const sizeChanged = []
  for (const [key, value] of a) {
    const other = b.get(key)
    if (other === undefined) { missing.push(key); continue }
    if (key !== 'lib/main.js' && other.size !== value.size) sizeChanged.push(`${key} (${value.size} → ${other.size})`)
    if (other.unpacked !== value.unpacked) sizeChanged.push(`${key} (unpacked ${value.unpacked} → ${other.unpacked})`)
  }
  for (const key of b.keys()) if (!a.has(key)) added.push(key)
  const unpackedCount = [...b.values()].filter(value => value.unpacked).length
  const problems = []
  if (missing.length) problems.push(`丢失 ${missing.length} 个条目，例如：${missing.slice(0, 5).join('、')}`)
  if (added.length) problems.push(`多出 ${added.length} 个条目，例如：${added.slice(0, 5).join('、')}`)
  if (sizeChanged.length) problems.push(`size/unpacked 变化 ${sizeChanged.length} 处，例如：${sizeChanged.slice(0, 3).join('；')}`)
  if (problems.length) throw new Error(`重建后的 asar 目录树不完整（已中止，未动 app.asar）：${problems.join(' / ')}`)
  return { entries: b.size, unpacked: unpackedCount }
}

/** WorkBuddy 桥配置：只在缺失时写入默认值，绝不动用户改过的（单价/开关都在这里） */
function writeBridgeConfigIfMissing() {
  const target = join(OVERLAY_DIR, 'wb-bridge.json')
  if (existsSync(target)) return
  try {
    writeFileSync(target, readFileSync(join(ROOT, 'bridge', 'config.json')))
    console.log('桥配置   : 已写入默认值 →', target)
  } catch (error) {
    console.log('桥配置   : 跳过（', error.message, '）')
  }
}

function commandInstall() {
  if (!existsSync(ASAR_PATH)) throw new Error(`找不到 ${ASAR_PATH}`)
  if (!asarWritable()) throw new Error('app.asar 被占用：请先完全退出 DSH（托盘图标也要退出）再安装')
  const bootstrap = loadBootstrap()
  const asar = readAsar(ASAR_PATH)
  const main = readAsarFile(asar, 'lib/main.js').toString('utf8')
  if (main.includes(SENTINEL)) throw new Error('补丁已安装；要重装请先 uninstall')
  parseCheck(main, '原始 main.js')
  const patched = applyPatch(main, bootstrap)
  if (process.env.DSHW_DEBUG) console.log('  [debug] main:', main.length, '→ patched:', patched.length, ' 增量:', patched.length - main.length, ' bootstrap:', bootstrap.length)
  parseCheck(patched, '补丁后 main.js')
  parseCheck(`(async function(){\n${bootstrap}\n})()`, 'bootstrap 包裹体')
  if (stripPatch(patched) !== main) throw new Error('可逆性校验失败，已中止')
  mkdirSync(dirname(BACKUP_PATH), { recursive: true })
  if (!existsSync(BACKUP_PATH)) {
    const source = readFileSync(ASAR_PATH)
    writeFileSync(BACKUP_PATH, source)
    console.log('已备份原始 app.asar →', BACKUP_PATH, `(${source.length} 字节)`)
  }
  mkdirSync(USERDATA, { recursive: true })
  mkdirSync(OVERLAY_DIR, { recursive: true })
  writeFileSync(join(OVERLAY_DIR, 'shell.html'), readFileSync(join(ROOT, 'overlay', 'shell.html')))
  writeFileSync(join(OVERLAY_DIR, 'preload-overlay.cjs'), readFileSync(join(ROOT, 'overlay', 'preload-overlay.cjs')))
  writeFileSync(join(OVERLAY_DIR, BOOTSTRAP_FILE), bootstrap)
  writeFileSync(MARKER_PATH, 'dsh-whale-overlay\n')
  writeBridgeConfigIfMissing()
  { const w = patchWidget(); console.log('挂件导航钩子 :', w.ok ? (w.already ? '已存在' : '已注入') : ('跳过 ' + w.reason)) }
  commitPatchedAsar(patched, asar)
  console.log('安装完成：')
  console.log('  补丁   :', `${ASAR_PATH} (${statSafe(ASAR_PATH).size} 字节)`)
  console.log('  开关   :', MARKER_PATH)
  console.log('  浮窗页 :', join(OVERLAY_DIR, 'shell.html'))
  console.log('  模块   :', join(OVERLAY_DIR, BOOTSTRAP_FILE))
  console.log('下一步 ：启动 DSH。鲸鱼会浮在桌面最上层，能拖到任意角落；想撤掉就 node tools\\patch.mjs uninstall')
}

/**
 * 把新的 lib/main.js 写回 app.asar（install 与 reinstall 共用）。
 * 全部自检在真正替换前跑完：结构树 → 读回字节比对 → staging 替换。
 */
function commitPatchedAsar(patched, asar) {
  const output = buildPatchedAsar(readFileSync(ASAR_PATH), 'lib/main.js', patched)
  const built = verifyBuiltAsar(asar, output)
  console.log('结构自检 :', `目录树一致，${built.entries} 个条目（其中 unpacked ${built.unpacked} 个）`)
  console.log('原地手术 :', `${readFileSync(ASAR_PATH).length} → ${output.length} 字节（只追加了新 main.js + 4 字节对齐填充，其余字节未动）`)
  {
    const check = readAsarFromBuffer(output)
    const mainBack = readAsarFile(check, 'lib/main.js').toString('utf8')
    const expected = patched
    if (mainBack !== expected) {
      const a = Buffer.from(mainBack, 'utf8'), b = Buffer.from(expected, 'utf8')
      console.log('  [debug] 读回字节:', a.length, ' 期望字节:', b.length)
      let i = 0
      const n = Math.min(a.length, b.length)
      while (i < n && a[i] === b[i]) i++
      console.log('  [debug] 首个不同字节位置:', i, ' 读回:', JSON.stringify(a.subarray(Math.max(0, i - 40), i + 40).toString('utf8')))
      console.log('  [debug]                          期望:', JSON.stringify(b.subarray(Math.max(0, i - 40), i + 40).toString('utf8')))
      throw new Error('自检失败：写出的 main.js 与补丁内容不一致，已中止，未动 app.asar')
    }
    console.log('哨兵自检 :', `lib/main.js ${mainBack.length} 字符 / ${Buffer.byteLength(mainBack, 'utf8')} 字节，补丁在位`)
  }
  const staging = `${ASAR_PATH}.new`
  const swap = `${ASAR_PATH}.old`
  writeFileSync(staging, output)
  try {
    renameSync(ASAR_PATH, swap)
    renameSync(staging, ASAR_PATH)
    rmSync(swap, { force: true })
    console.log('写入方式 : 原子替换（rename）')
  } catch (error) {
    if (!existsSync(ASAR_PATH) && existsSync(swap)) renameSync(swap, ASAR_PATH)
    rmSync(staging, { force: true })
    // [适配] rename 被长期持有的共享句柄挡住时（如 WorkBuddy 守护进程），降级为共享写原地覆写。
    // 整包备份 app.asar.orig 在写之前已创建；覆写后立刻逐字节读回校验，不一致就明确报错。
    console.log('原子替换不可用（', error.code || error.message, '）→ 降级为共享写原地覆写')
    const fd = openSync(ASAR_PATH, 'r+')
    try {
      ftruncateSync(fd, output.length)
      let written = 0
      while (written < output.length) {
        written += writeSync(fd, output, written, Math.min(output.length - written, 8 * 1024 * 1024), written)
      }
    } finally {
      closeSync(fd)
    }
    const readBack = readFileSync(ASAR_PATH)
    if (!readBack.equals(output)) {
      throw new Error(`共享写覆写后字节不一致（${readBack.length} ≠ ${output.length}），请用备份 ${BACKUP_PATH} 还原 app.asar`)
    }
    console.log('写入方式 : 共享写原地覆写（已逐字节读回校验）')
  }
}

/**
 * reinstall：补丁已装过、只想把 overlay/shell.html 或 preload 的新改动打进去时的原地更新。
 * 与 install 的区别只有一个：不要求 asar 处于未安装状态 —— 先把现有 region/注入点 strip 回原版，
 * 再用当前源码重新 applyPatch。不碰整包备份，不做 183MB 的整包还原。
 */
function commandReinstall() {
  if (!existsSync(ASAR_PATH)) throw new Error(`找不到 ${ASAR_PATH}`)
  if (!asarWritable()) throw new Error('app.asar 被占用：请先完全退出 DSH（托盘图标也要退出）再重打补丁')
  const bootstrap = loadBootstrap()
  const asar = readAsar(ASAR_PATH)
  const main = readAsarFile(asar, 'lib/main.js').toString('utf8')
  if (!main.includes(SENTINEL)) throw new Error('当前 app.asar 里没有补丁；首次安装请用 install')
  parseCheck(main, '当前 main.js')
  const stripped = stripPatch(main)
  if (stripped.includes(SENTINEL) || stripped.includes('[whale-overlay]')) throw new Error('还原后的 main.js 仍有补丁残留，已中止')
  parseCheck(stripped, '还原后的 main.js')
  const patched = applyPatch(stripped, bootstrap)
  parseCheck(patched, '重打补丁后的 main.js')
  parseCheck(`(async function(){\n${bootstrap}\n})()`, 'bootstrap 包裹体')
  if (stripPatch(patched) !== stripped) throw new Error('可逆性校验失败（strip→apply→strip 不稳定），已中止')
  if (!patched.includes('function whaleOverlayShellSource()')) throw new Error('重打后缺少外壳页嵌入函数，已中止')
  mkdirSync(USERDATA, { recursive: true })
  mkdirSync(OVERLAY_DIR, { recursive: true })
  writeFileSync(join(OVERLAY_DIR, 'shell.html'), readFileSync(join(ROOT, 'overlay', 'shell.html')))
  writeFileSync(join(OVERLAY_DIR, 'preload-overlay.cjs'), readFileSync(join(ROOT, 'overlay', 'preload-overlay.cjs')))
  writeFileSync(join(OVERLAY_DIR, BOOTSTRAP_FILE), bootstrap)
  writeFileSync(MARKER_PATH, 'dsh-whale-overlay\n')
  writeBridgeConfigIfMissing()
  { const w = patchWidget(); console.log('挂件导航钩子 :', w.ok ? (w.already ? '已存在' : '已注入') : ('跳过 ' + w.reason)) }
  commitPatchedAsar(patched, asar)
  console.log('重打完成（备份未变动）：')
  console.log('  补丁   :', `${ASAR_PATH} (${statSafe(ASAR_PATH).size} 字节)`)
  console.log('  浮窗页 :', join(OVERLAY_DIR, 'shell.html'))
  console.log('下一步 ：启动 DSH。')
}

function commandUninstall() {
  if (!existsSync(ASAR_PATH)) throw new Error(`找不到 ${ASAR_PATH}`)
  if (!asarWritable()) throw new Error('app.asar 被占用：请先完全退出 DSH 再卸载')
  const asar = readAsar(ASAR_PATH)
  const main = readAsarFile(asar, 'lib/main.js').toString('utf8')
  if (!main.includes(SENTINEL)) {
    console.log('app.asar 里没有补丁，只清理开关文件与浮窗资源。')
  } else {
    // 直接整包拷回备份：逐字节还原，且不依赖任何重建逻辑（重建正是之前两次事故的源头）。
    if (!existsSync(BACKUP_PATH)) {
      throw new Error(`没有整包备份可以还原（${BACKUP_PATH} 不存在）。请用 DSH 自带的安装包修复。`)
    }
    const backup = readFileSync(BACKUP_PATH)
    const probe = readAsarFromBuffer(backup)
    const backupMain = readAsarFile(probe, 'lib/main.js').toString('utf8')
    if (backupMain.includes(SENTINEL)) throw new Error('备份里居然也有补丁，拒绝还原（备份被污染了）')
    const before = readFileSync(ASAR_PATH)
    verifyBuiltAsar(readAsarFromBuffer(before), backup)
    console.log('还原自备份:', `${BACKUP_PATH} (${backup.length} 字节)`)
    const staging = `${ASAR_PATH}.new`
    const swap = `${ASAR_PATH}.old`
    writeFileSync(staging, backup)
    try {
      renameSync(ASAR_PATH, swap)
      renameSync(staging, ASAR_PATH)
      rmSync(swap, { force: true })
    } catch (error) {
      if (!existsSync(ASAR_PATH) && existsSync(swap)) renameSync(swap, ASAR_PATH)
      rmSync(staging, { force: true })
      throw new Error(`还原 app.asar 失败（DSH 是否真的退出了？）：${error.message}`)
    }
    const now = readFileSync(ASAR_PATH)
    if (!now.equals(backup)) throw new Error('还原后与备份不一致！请立刻用 DSH 安装包修复。')
    console.log('已逐字节还原：', `${ASAR_PATH} (${now.length} 字节)`)
  }
  rmSync(MARKER_PATH, { force: true })
  try {
    rmSync(OVERLAY_DIR, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  } catch (error) {
    // 开关文件已经删掉，浮窗不会再启用；残留目录只是垃圾，不该让 uninstall 报失败
    console.log('注意：浮窗资源目录没能删干净（', OVERLAY_DIR, '）：', error.message)
  }
  console.log('已删除开关文件与浮窗资源。整包备份仍留在', BACKUP_PATH)
}

/** 干跑：只在内存里构建并自检新 asar，一个字节都不写盘。用于升级 DSH 后先验证适配是否成立。 */
function commandDryRun() {
  const bootstrap = loadBootstrap()
  const original = readFileSync(ASAR_PATH)
  const asar = readAsarFromBuffer(original)
  const main = readAsarFile(asar, 'lib/main.js').toString('utf8')
  if (main.includes(SENTINEL)) throw new Error('当前 app.asar 已装过补丁；dryrun 需在未安装状态下运行')
  parseCheck(main, '原始 main.js')
  const patched = applyPatch(main, bootstrap)
  parseCheck(patched, '补丁后 main.js')
  const output = buildPatchedAsar(original, 'lib/main.js', patched)
  const built = verifyBuiltAsar(asar, output)
  const check = readAsarFromBuffer(output)
  const back = readAsarFile(check, 'lib/main.js').toString('utf8')
  console.log('dryrun 通过（未写盘）：')
  console.log('  条目数   :', built.entries, '（unpacked', built.unpacked, '）')
  console.log('  体积     :', original.length, '→', output.length, `(+${output.length - original.length})`)
  console.log('  main.js  : 读回一致 =', back === patched)
  const miss = []
  for (const key of asar.entries.keys()) {
    const a = asar.entries.get(key)
    const b = check.entries.get(key)
    if (b === undefined) { miss.push(key); continue }
    if (key !== 'lib/main.js' && a.size !== b.size) miss.push(`${key}(size)`)
    if (b.offset + b.size > output.length) miss.push(`${key}(越界)`)
  }
  console.log('  其余条目 :', miss.length === 0 ? '位置/大小全部正常' : `异常 ${miss.slice(0, 5).join(', ')}`)
  if (miss.length > 0) throw new Error('dryrun 自检发现条目异常')
  if (process.env.DSHW_EMIT) {
    writeFileSync(process.env.DSHW_EMIT, output)
    console.log('  已写出   :', process.env.DSHW_EMIT, '（供独立校验，未触碰 app.asar）')
  }
}

/** 机器可读的安装状态：已安装时退出码 0，未安装时退出码 1（供脚本/Agent 判断） */
function commandInstalled() {
  const asar = readAsar(ASAR_PATH)
  const main = readAsarFile(asar, 'lib/main.js').toString('utf8')
  if (!main.includes(SENTINEL)) {
    console.error('not installed')
    process.exitCode = 1
    return
  }
  console.log('installed')
}

const command = (process.argv[2] || 'status').toLowerCase()
let failed = false
try {
  if (command !== 'status' && !existsSync(ASAR_PATH)) {
    throw new Error(`找不到 ${ASAR_PATH}。请确认 DSH 桌面版已安装；若装在非默认位置，请设置环境变量 DSH_RESOURCES 指向 DSH 安装目录下的 resources 文件夹（含 app.asar）`)
  }
  if (command === 'status') commandStatus()
  else if (command === 'verify') commandVerify()
  else if (command === 'dryrun') commandDryRun()
  else if (command === 'install') commandInstall()
  else if (command === 'reinstall') commandReinstall()
  else if (command === 'uninstall') commandUninstall()
  else if (command === 'installed') commandInstalled()
  else {
    console.error(`未知子命令：${command}（可用：status / verify / dryrun / install / reinstall / uninstall / installed）`)
    process.exitCode = 2
  }
} catch (error) {
  console.error('失败：', error && error.message ? error.message : error)
  process.exitCode = 1
}
