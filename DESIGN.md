# dsh-whale-overlay 设计说明（路线 D′）

> 目标：让 dsh-whale-widget 的鲸鱼挂件**在 DSH 窗口之外独立浮于其他窗口之上**，可全屏自由拖动；
> **原插件渲染代码（whale-widget.js 17294 行 / lib/index.js）一个字符都不改。**

> **状态：本文档描述的设计已全部实现并在实机验证通过（2026-10-14）。**
> 本文档只讲**为什么这么设计**与**架构与关键机制**；
> 安装使用看 [README.md](README.md)。
>
> ⚠️ **§八「设计与实现的偏差」必读**——原设计有 3 处判断被实测推翻，已在那里逐条更正。

## 一、用户需求（原始意图，勿改）

1. 鲸鱼能脱离 DSH 主窗口，自由拖动到桌面任意位置。
2. 始终显示在其他窗口**上面**。
3. 主要动机（按优先级）：
   - **权限/提问提醒**：任务在等用户授权或回答时要提醒（这是第一动机）。
   - **任务完成提醒**。
   - 萌（视觉上好看、可自定义）。
4. 用户是小白，需要能一键安装/一键回滚；DSH 升级后能一键重打。
5. 已选定「**鲸鱼搬家**」：浮窗出现后，DSH 主窗口内**不再**显示挂件，避免双实例冲突。

## 二、为什么不能走"纯外部小程序"

实测（2026-xx）：

```
GET http://127.0.0.1:19387/dsh-whale/wait.json   →   401 Unauthorized
```

`lib/index.js:774-800` 的 `rejected(req,res)` 给每条 `/dsh-whale/*` 路由套了信任栅栏：
`selfRejection` + `writeRejection` + 宿主 `connection.requestRejection(req)`（fail-closed）。
**结论：只有"从 DSH 自己的渲染进程内部"发起的请求才放行。**

而且"等待授权"状态只存在于 DSH 进程内存（`lib/index.js:919` 的 `waitState`，
`/dsh-whale/wait.json` 见 `:3423-3436`），**磁盘上没有落盘文件**（`.dsh` 下只有
`.dshw-turn.json` / `.dshw-usage.json` / `.dshw-size.json`）。

→ 所以浮窗**必须是 DSH 外壳自己的渲染进程**，共享同一个会话。

## 三、为什么"不用重写插件"

原挂件的自检（`whale-widget.js:8-40` 的 `dshwIsChatRoot`，调用点 `:49`、`:54`）：
在 `document.getElementById('root')` 里找
`textarea` / `[contenteditable="true"]` / `[data-composer-input]` /
`[data-composer-seat],[data-composer-card]` / `[role="textbox"][aria-multiline="true"]`，
找不到就**一行 DOM 都不碰**并在 MutationObserver 里无限等待（`:41-77`）。

→ 浮窗页面里只要放一个 `<div id="root">`（内含一个隐形 `textarea` 占位），
原版 `whale-widget.js` 就会**原封不动地完整初始化**：泡泡、菜单、音效、角色、
配置面板、拖动、吸附、每轮消耗、提问/授权提醒，全部照常。

挂件自己负责 DOM：`dshwBodyAppend(root)`（`:11905`，`root` 在 `:953` 创建，
`className='dshwv-root'`），样式注入 `<head>`（`:896-903`），
根节点暴露为 `window.__dshWhaleRoot`（`:11917`）。

## 四、架构（已实现）

```
DSH 桌面外壳（Electron 主进程，app.asar 的 lib/main.js 打补丁）
  └── 新增：overlay BrowserWindow
        transparent:true / frame:false / alwaysOnTop('screen-saver') / skipTaskbar:true / focusable:false
        全屏覆盖（= 主显示器 workArea），setIgnoreMouseEvents(true) 默认穿透
        加载 → dsh-app://app/?dshw-overlay=1（走既有自定义协议 handler，**与主窗口同源**）
           └── shell.html = 隐形 composer 占位 + 加载 /dsh-whale/widget.js
                 └── 原版挂件（不改一行）在浮窗内渲染、轮询、响铃
  └── 主窗口：不再注入挂件（鲸鱼搬家）——从 boot 注入表里按子串摘掉那一行
```

补丁形态：`//#region dsh-whale-overlay` … `//#endregion` 包裹的独立模块，
注入到 `lib/main.js` 的 `assertDesktopSender` 之后，**与宿主代码零耦合**。
开关文件 `userData/whale-overlay.enabled`（存在=启用，删除=回滚）。

### 四个关键技术点（实现后的结论）

1. **401 消失**：请求由 DSH 外壳自己的渲染进程发出，带会话，走同一套栅栏 → 放行。✅ 已验证
2. **鼠标穿透**：全屏透明窗口必须让空白处把点击交还给下层窗口。
   - 主进程 **60ms 光标轮询**：`screen.getCursorScreenPoint()` 与页面上报的 `hitBox` 比对，
     命中 → `setIgnoreMouseEvents(false)`，离开 → `true`。
   - hitBox 由浮窗 preload 侧用 `getBoundingClientRect` 取「computed `pointer-events !== none`」
     的元素并集，主进程缓存；状态去重缓存避免每 tick 重复 IPC。
   - ⚠️ **刻意不用 `setIgnoreMouseEvents(true, { forward: true })`**——转发行为在 Windows
     透明窗口上最不可靠，轮询不依赖它。（原设计曾计划用它，见 §八.1）
3. **同源与 localStorage**：最终**没有**采用独立 host。
   `dsh-app://app/?dshw-overlay=1` 与主窗口**同源**，共享 `localStorage` 与会话；
   因为主窗口那份挂件已被摘掉，不会出现音效响两次、账本互撞。✅ 比原设计更优（见 §八.2）
4. **鲸鱼搬家**：主窗口不再注入。不能让主窗口的挂件也活着，否则
   音效响两次、`~/.dsh/.dshw-turn.json` 与用量账本互相覆盖。
   实现：`whaleOverlayStripWidgetInjections(...)` 在 `injections = ready.injections;` 处
   按子串摘掉 `dsh-whale/widget.js` 那一行，**插件零改动**。✅ 已验证

### 另外两个实现期才浮现的机制（原设计未预见）

- **拖动 = 搬窗口**：挂件自己只改内部 `left/top` 且被 `settle()` 夹在窗口内，
  所以浮窗里"拖鲸鱼"必须搬整个窗口。做法：页面 `pointerdown` 落在 `.dshwv-img` 上时
  **立即 IPC 武装主进程**（带上 pointerdown 的精确屏幕坐标当起点），主进程接管光标跟踪，
  位移超 3px 即 `setBounds()` 搬窗。
- **位置持久化**：`position.json` 记录 x/y，只在「拖动结束 / 主窗口隐藏 / 重建前」三处落盘，
  创建时读回并做边界钳制（与拖动共用同一份 `overlayClampPosition` 实现）。

## 五、风险与回滚

- 唯一被改的官方文件：DSH 安装目录下的 `resources\app.asar`（内含 `lib/main.js`）。
  - 改动前**整包备份**；DSH 升级会覆盖补丁 → 提供一键重打脚本。
  - 补丁失败/异常时：浮窗不弹或 DSH 启动异常 → 一键还原脚本。
- 浮窗崩溃不影响 DSH 本体；浮窗创建失败只表现为"没有浮窗"。
- 原插件包**零改动**，升级插件不受影响。

## 六、验证边界（重要）

本会话本身跑在 DSH 里：改 `app.asar` 必须重启 DSH，而重启会终止当前会话。
所以改动只能：

1. 在 DSH **外部**（pwsh）完成打补丁 / 备份 / 回滚；
2. 语法与逻辑自检（Node 解析 main.js 补丁后代码、协议 handler 单测等）；
3. 由用户关闭并重启 DSH（或我在会话外启动一个新实例验证）；
4. 上机细节（穿透手感、贴边吸附、透明残影）由用户回一句反馈，我再迭代。

## 七、进度（✅ 全部完成）

- [x] 勘察插件与外壳（代价约 6 万词元）
- [x] 确认 401 栅栏、确认自检门槛、确认 localStorage 影响面
- [x] 外壳补丁情报（Electron 版本 / 协议 handler / 窗口生命周期 / IPC 通道）
- [x] 浮窗外壳页 `shell.html` + preload 补丁
- [x] 主进程补丁脚本 + 备份 / 回滚 / 重打脚本（`tools/patch.mjs` + 两个一键 `.cmd`）
- [x] 鲸鱼搬家开关（`whaleOverlayStripWidgetInjections` + `whale-overlay.enabled`）
- [x] 穿透与拖动上机调试（2026-10-14 实机全绿，双向位移误差 ≤1px）

> 实现过程中踩过的 15 个坑、8 个 bug（B1–B8）与两轮方案重写，其结论已体现在本节与上文的实现说明中。

## 八、设计与实现的偏差（原设计被实测推翻的 3 处）

> 这三条是本文档最该记住的部分：**原设计的判断有两处是错的，一处被更好的方案替代**。

### 8.1 穿透：`forward: true` 被弃用（原设计第 2 点）

- **原设计**：用 `setIgnoreMouseEvents(true, { forward: true })` 转发 mousemove，再动态开关。
- **实际**：**刻意不用**。转发行为在 Windows 透明窗口上最不可靠，改为纯主进程 60ms 光标轮询，
  不依赖转发。判定也不用 `elementsFromPoint` 算像素 alpha，而是页面侧直接上报
  `pointer-events !== none` 的元素并集。

### 8.2 同源：从「独立 host」改为「复用 `dsh-app://app`」（原设计第 3 点，判断反了）

- **原设计**：以为浮窗要用 `dsh-app://<overlay-host>`，与主窗口**不同源**，
  于是推导出「角色要重选一次、位置/响铃配置各自独立」。
- **实际**：浮窗走 **`dsh-app://app/?dshw-overlay=1`**，与主窗口**同源**，
  共享 `localStorage` 与会话。原设计列的那一堆「不共享影响面」**全部不成立**——
  不需要重选角色，位置与响铃去重也天然一致。

### 8.3 拖动：原设计未预见「必须搬窗口」

- **原设计**只写了「可全屏自由拖动」，没意识到挂件自己只改内部 `left/top`
  且被 `settle()` 夹在窗口内 → 在浮窗里拖鲸鱼**必然弹回**。
- **实际**：改为「页面 arm + 主进程轮询搬窗 + baseBounds 尺寸锁定」，重写过三轮。

> 另外还有一处**原设计正确但被低估**：§六「验证边界」说上机细节要用户反馈迭代——
> 实际这个补丁真正难的地方不是穿透手感，而是**透明窗口 hide→show 后输入区不可逆丢失**
> （B1），最终解法是**销毁重建**而非修复。
