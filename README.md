# dsh-whale-overlay
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-blue)](https://github.com/the-shop/mitnc/blob/main/LICENSE)


让 DSH 桌面版里的「小鲸鱼记账挂件」（`dsh-whale-widget`）**脱离 DSH 主窗口，变成一只独立悬浮在所有窗口之上、可拖到桌面任意角落的挂件**。

> 本仓库只做「浮窗化」：通过给 DSH 桌面外壳的 `app.asar` 打补丁，新开一个全屏透明、无边框、置顶、点击穿透的 Electron 窗口来承载鲸鱼，并把主窗口里那份挂件摘掉（**鲸鱼搬家**）。原挂件插件 `dsh-whale-widget` 一行代码都不用改。

- 适用：**Windows + DSH 桌面版（Electron 客户端）**
- 实测通过：DSH 桌面版 `0.3.0-rc.2` + `dsh-whale-widget 0.4.3`（Windows 11 x64）
- 未实践：DSH Web / TUI、macOS / Linux、其它 DSH 桌面版本（锚点可能对不上，见「兼容性」）

---

## ⚠️ 先看风险

- 安装会**修改 DSH 安装目录下的 `resources\app.asar`**（只改其中 `lib/main.js` 一个条目，其余内容一字节不动）。
- 安装前会先整包备份到 `backup\app.asar.orig`（约 200+ MB，在仓库目录内）；卸载会把备份**逐字节还原**并校验。
- **DSH 升级会整个换掉 `app.asar`，补丁随之消失**；升级后重新跑一次安装即可。
- 安装期间必须**完全退出 DSH**（含托盘退出）；脚本会自动尝试关闭 DSH。
- `backup/`、`work/`、`install-log.txt`、`uninstall-log.txt` 是本地运行产物，不要提交到 git。

---

## 前置条件

1. **Windows 10/11**，已安装 **DSH 桌面版**（`DeepSeek Harness.exe` 所在目录下应有 `resources\app.asar`）。
2. **DSH 桌面版已安装小鲸鱼挂件插件** `dsh-whale-widget`（本仓库不包含挂件本身；浮窗只是给挂件换个容器）。桌面版安装后一般在：
   `%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-whale-widget`
3. **Node.js 22+**（系统 `node.exe` 可用；或脚本会尝试使用 DSH 安装目录下自带的 node 运行时）。
4. PowerShell：有 PowerShell 7（`pwsh`）会用 7，否则用系统自带的 Windows PowerShell 5.1 也可以。

---

## 给 AI Agent 的安装步骤

按下面顺序执行即可（在仓库根目录运行）：

```powershell
# 0. 克隆仓库并进入目录
git clone https://github.com/ganshikelier-jpg/dsh-whale-overlay.git
cd dsh-whale-overlay

# 1. 确认前置：挂件插件已在桌面版 profile 里
Test-Path "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-whale-widget\assets\whale-widget.js"

# 2. 一键安装（自动定位 DSH → 校验 → 关闭 DSH → 打补丁 → 重启 DSH）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-and-restart.ps1 -NoPause

# 3. 验证
node --experimental-vm-modules tools\patch.mjs installed   # 输出 installed，退出码 0
node --experimental-vm-modules tools\patch.mjs status      # 补丁状态 : 已安装
```

说明：

- `-NoPause` 让脚本结束后不等待回车（非交互/Agent 场景必加）；人工双击 `.cmd` 不需要这个参数。
- 如果不想让脚本自动重启 DSH，加 `-NoRestart`，之后自己启动 `DeepSeek Harness.exe`。
- 如果脚本提示找不到 DSH，手动指定 DSH 安装目录（里面有 `DeepSeek Harness.exe` 与 `resources\app.asar`）：
  ```powershell
  powershell -NoProfile -ExecutionPolicy Bypass -File .\install-and-restart.ps1 -NoPause -DshRoot "C:\Users\<你>\AppData\Local\Programs\DeepSeek Harness"
  ```
- 目录下只有 Windows PowerShell 5.1 时把 `powershell` 换成 `powershell` 即可（本来就是它），命令不变。

安装成功后：启动 DSH，鲸鱼应该**浮在桌面最上层、可以拖到任意位置**。DSH 主窗口里不再有那只鲸鱼（避免双实例响两次铃）。

### 手动分步（等价于脚本做的事）

```powershell
# 指定 DSH 的 resources 目录（含 app.asar）；不设则自动探测常见安装位置
$env:DSH_RESOURCES = "C:\Users\<你>\AppData\Local\Programs\DeepSeek Harness\resources"

node --experimental-vm-modules tools\patch.mjs status    # 只读：开关 / 备份 / 补丁状态
node --experimental-vm-modules tools\patch.mjs installed # 只读：已装=退出码 0，未装=1
node --experimental-vm-modules tools\patch.mjs verify    # 只读：锚点 + 解析 + 可逆性校验（未安装状态）
node --experimental-vm-modules tools\patch.mjs install   # 安装（需先完全退出 DSH）
node --experimental-vm-modules tools\patch.mjs reinstall # 补丁已在 asar 里时就地重打
node --experimental-vm-modules tools\patch.mjs uninstall # 卸载（从整包备份还原）
```

Node 22 里 `--experimental-vm-modules` 可加可不加；低版本 Node 必须加，否则只能做降级语法校验。

---

## 安装后是什么样

| 行为 | 说明 |
|---|---|
| 独立浮窗 | 主显示器工作区大小的透明置顶窗口；鲸鱼本体固定在窗口右下角，**拖动鲸鱼 = 搬动整个窗口**，可拖到屏幕任意位置 |
| 空白处穿透 | 除鲸鱼/泡泡/菜单/面板等可交互区域外，鼠标点击全部穿透给下层窗口（主进程 60ms 轮询光标位置切换 `setIgnoreMouseEvents`） |
| 位置记忆 | 拖动结束/隐藏/重建时把窗口坐标写入 `%APPDATA%\@deepseek-ai\dsh-desktop\whale-overlay\position.json`，重启后回到原位 |
| 无边框/无任务栏 | `frame:false`、`skipTaskbar:true`、`focusable:false`、`alwaysOnTop(true,'screen-saver')`，不抢输入焦点 |
| 生命周期 | DSH 关闭到托盘 → 浮窗隐藏；托盘重开/恢复 → 浮窗销毁重建（规避透明窗口 hide→show 后输入区失效）；退出 DSH 即消失 |
| 安全兜底 | 浮窗 60 秒内没等到挂件挂载就自动销毁，避免留一层看不见的“玻璃罩”；失败原因写入 `whale-overlay/patch.log` 与主进程日志（前缀 `[whale-overlay]`） |
| 体积 | 浮窗与主窗口同源（`dsh-app://app/?dshw-overlay=1`），共享会话与 `localStorage`，挂件的 `/dsh-whale/*` 路由和账户数据照常可用 |

安装后还会生成运行期副本（`%APPDATA%\@deepseek-ai\dsh-desktop\whale-overlay\`）：`shell.html`、`preload-overlay.cjs`、`dsh-whale-overlay-bootstrap.mjs`、`position.json`、`patch.log`。
⚠️ 这些副本**每次启动 DSH 都会被 asar 里的版本覆盖**；要改样式/逻辑请改仓库里的 `overlay/`、`patch/` 后跑 `reinstall` 并重启 DSH，直接改磁盘副本无效。

另外安装时会给本机已安装的挂件脚本 `assets/whale-widget.js` 打一个**可选的点击导航钩子**（点鲸鱼只在余额卡之间循环、点气泡直接跳到队列末条；首次修改前备份为 `.orig`，找不到锚点就跳过、不影响浮窗本身）。挂件更新会覆盖它，重跑 `reinstall`/`install` 会重新注入。

---

## 卸载

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall-and-restart.ps1 -NoPause
# 或者双击 uninstall-and-restart.cmd
```

脚本会关闭 DSH → 从 `backup\app.asar.orig` 整包拷回并校验 SHA 一致 → 删除开关文件与 `whale-overlay` 目录 → 重启 DSH（`-NoRestart` 可禁止）。
卸载后鲸鱼回到 DSH 主窗口内，行为恢复原样；`backup\app.asar.orig` 会保留，确认没问题后可手动删掉。

---

## DSH 升级 / 更新后

1. `node --experimental-vm-modules tools\patch.mjs installed` 返回非 0 → 说明补丁已丢（正常现象）。
2. `verify` 通过 → 重新安装：`install-and-restart.ps1 -NoPause`（或 `patch.mjs install`）。
3. `verify` 报「找不到锚点」→ 新版本 DSH 改了 `lib/main.js` 相关代码，锚点需要重新对齐（见 `tools/patch.mjs` 顶部 `CHANNEL_ANCHOR` / `PROTOCOL_ANCHOR` / `INJECT_ANCHOR` / `HOOK_ANCHOR` / `INIT_ANCHOR`，文件后部的 `patch.mjs` 顶部注释说明了 5 处注入点）。**不要硬改头部/重建整个 asar**，补丁用「只追加新 main.js + 头部单条 offset/size 改写」的原地手术。

---

## 它到底改了什么

只改 `app.asar` 内的 `lib/main.js`：**4 处锚点插入/替换 + 文件末尾 1 段 `//#region dsh-whale-overlay`**：

| # | 位置 | 改动 |
|---|---|---|
| 1 | IPC 通道常量表 | 新增 `overlay-mouse` / `overlay-app` / `overlay-drag` / `overlay-drag-arm` / `overlay-drag-start` / `overlay-drag-end` / `overlay-box` 通道 |
| 2 | `protocol.handle(SCHEME, …)` | 新增分支：`dsh-app://app/?dshw-overlay=1` 返回浮窗外壳页；`dsh-app://app/__wb/state.json` 返回可选状态桥数据 |
| 3 | `injections = ready.injections;` | 改为 `whaleOverlayStripWidgetInjections(ready.injections)`，从主窗口注入表摘掉挂件脚本 |
| 4 | `createMainWindow()` | 给主窗口挂上 `overlayAttachLifecycle(window)`（隐藏/显示/恢复同步浮窗） |
| 5 | app ready（`ipcMain.handle(DESKTOP_IPC.boot, …)` 之前） | 读开关文件 `whale-overlay.enabled` → 写浮窗运行文件 → 装浮窗 IPC → 创建浮窗 |
| 6 | 文件末尾 region | 内联浮窗 bootstrap、外壳页 `shell.html`、preload 源码（延迟下一轮初始化） |

`app.asar` 写入采用**原地手术**：只把新的 `lib/main.js` 追加到文件末尾，并改写头部里 `lib/main.js` 这一条的 offset/size（保留其他条目与原有字节），头部长度用 JSON 尾部空格补回原值；写盘前做目录树逐条比对、条目指针校验、读回字节级比对，最后原子替换（被占用时降级为共享写并逐字节读回校验）。

浮窗行为代码在 `patch/overlay-bootstrap.mjs`（主进程侧）与 `overlay/preload-overlay.cjs`（浮窗 preload）、`overlay/shell.html`（外壳页）。设计取舍见 [DESIGN.md](DESIGN.md)。

---

## 目录结构

```
dsh-whale-overlay/
├─ README.md                      本文档（安装 / 卸载 / 排查）
├─ DESIGN.md                      设计说明（为什么这么做）
├─ install-and-restart.cmd        双击安装（自动关闭并重启 DSH）
├─ install-and-restart.ps1        安装脚本（纯 ASCII！）
├─ uninstall-and-restart.cmd      双击卸载
├─ uninstall-and-restart.ps1      卸载脚本（纯 ASCII！）
├─ overlay/
│  ├─ shell.html                  浮窗外壳页（#root + 隐形 composer 占位 + 状态桥 fetch 拦截）
│  └─ preload-overlay.cjs         浮窗 preload（命中框上报 / 拖拽武装 / 挂载回报）
├─ patch/
│  └─ overlay-bootstrap.mjs       注入 main.js 的补丁模块
├─ tools/
│  ├─ patch.mjs                   安装/卸载/校验（含 asar 读写，无第三方依赖）
│  └─ patch-whale-widget.mjs      给已安装挂件的 whale-widget.js 打可选的点击导航钩子
├─ bridge/                        WorkBuddy 状态桥（可选，见 bridge/README.md）
│  ├─ wb-whale-bridge.mjs
│  ├─ config.json
│  └─ README.md
└─ （local only，git 忽略）
   ├─ backup/app.asar.orig        install 时自动生成的整包备份（唯一的原版还原依据）
   ├─ work/                       临时产物
   └─ install-log.txt / uninstall-log.txt
```

---

## 可选：接入 WorkBuddy 状态提醒

`bridge/` 可以把 WorkBuddy 的「等待授权 / 任务完成 / 本轮消耗」复用为鲸鱼挂件原生的等待泡、任务结束音与消耗泡。它依赖浮窗 patch 新增的 `__wb/state.json` 路由，**装不装都不影响浮窗本身的拖动功能**。配置见 [bridge/README.md](bridge/README.md)。

---

## 已知限制

1. **仅 Windows + DSH 桌面版实测有效**（实测 DSH `0.3.0-rc.2`）；DSH Web/TUI 没有 Electron 外壳与 `app.asar`，不适用；macOS/Linux 未验证；其它 DSH 桌面版本锚点可能变化。
2. **单显示器**：浮窗只铺主显示器的 `workArea`；多屏需要改 `overlayCreate()` 里 `screen.getPrimaryDisplay()` 的用法（未实现）。
3. **DSH 升级覆盖**：升级后补丁消失，需要重新 `install`；锚点失效需要适配新版本 `lib/main.js`。
4. **个别机器的 GPU 启动问题与补丁无关**：如果 DSH 启动撞 GPU 崩溃，用目标机器上原本能启动 DSH 的方式启动即可（例如某些老 Intel 驱动需要 `--in-process-gpu --disable-gpu`）。
5. 卸载依赖 `backup/app.asar.orig`；如果备份丢失，只能用 DSH 安装包修复/重装。

---

## 排查

```powershell
# 状态（只读）
node --experimental-vm-modules tools\patch.mjs status

# 是否已安装（退出码 0 = 已安装）
node --experimental-vm-modules tools\patch.mjs installed

# 补丁日志
Get-Content "$env:APPDATA\@deepseek-ai\dsh-desktop\whale-overlay\patch.log" -ErrorAction SilentlyContinue | Select-Object -Last 50
# 或在 DSH 主进程日志里搜 [whale-overlay]
```

| 现象 | 原因 / 处理 |
|---|---|
| `找不到 ...\app.asar` | DSH 装在非默认位置：设 `DSH_RESOURCES`（指向 `resources` 目录）或给脚本传 `-DshRoot` |
| `app.asar 被占用` | DSH 没退干净（含托盘图标）：完全退出 DSH 后重跑 |
| 脚本窗口一闪而过 | `.ps1` 含非 ASCII 字符会被 PowerShell 5.1 按 GBK 读坏；本仓库两个 `.ps1` 必须保持纯 ASCII |
| `verify` 报找不到锚点 | DSH 版本与补丁锚点不匹配：需要按新版本 `lib/main.js` 重新对齐锚点，不要硬写 |
| 装完没看到鲸鱼 | 看 `whale-overlay.enabled` 开关是否在、看 `patch.log` / 主进程日志的 `[whale-overlay]`；确认挂件插件 `dsh-whale-widget` 已装在桌面版 profile |
| 鲸鱼能看见但点不到/拖不动 | 浮窗 `hide→show` 后透明窗口输入区会失效，正常路径会自动销毁重建；若卡住，重启 DSH 即可 |
| 卸载后想彻底删除本仓库 | 确认 DSH 已恢复原样后，删除整个仓库目录（含 `backup\`）即可 |

---

## 致谢

- 本补丁面向的挂件为 [MeteorNOX/DeepSeek-Balance-Whale-Widget](https://github.com/MeteorNOX/DeepSeek-Balance-Whale-Widget)（MIT）及其分支。
- 浮窗实现思路：不修改挂件渲染代码，用 Electron 外壳新窗口 + 点击穿透 + 搬窗实现「鲸鱼搬家」。详见 [DESIGN.md](DESIGN.md)。
