/**
 * dsh-whale-overlay — DSH 桌面外壳补丁模块（main.js 片段）
 *
 * 用途：在 DSH 桌面外壳里开一个「全屏透明 + 无边框 + 置顶 + 不进任务栏」的浮窗，
 * 在里面加载原版 dsh-whale-widget 挂件脚本（插件零改动），并把挂件从主窗口搬到浮窗。
 *
 * 由 tools/patch.mjs 注入 app.asar 内的 lib/main.js，注入位置紧随 assertDesktopSender 之后
 * （见 tools/patch.mjs 的 ANCHORS）。
 *
 * 依赖 main.js 顶层的既有导入：app / BrowserWindow / ipcMain / screen / session / nativeImage /
 * readFileSync / writeFileSync / appendFileSync / existsSync / rmSync / mkdirSync / dirname / join / resolve。
 */
// dsh-whale-overlay-bootstrap-start
/**
 * 开关文件：存在 = 启用浮窗并把挂件从主窗口搬走；不存在 = 一切照旧（主窗口里那只鲸鱼）。
 * 放在 userData 下，卸载/回滚只需删掉这个文件。
 */
const WHALE_OVERLAY_MARKER = join(app.getPath("userData"), "whale-overlay.enabled");
/** 浮窗外壳页在磁盘上的位置（同时供 tools/diagnose-overlay.mjs 用）*/
const WHALE_OVERLAY_SHELL_PATH = join(app.getPath("userData"), "whale-overlay", "shell.html");
/** 浮窗 preload（必需，缺了就只做鼠标穿透，不做拖动）*/
const WHALE_OVERLAY_PRELOAD = join(app.getPath("userData"), "whale-overlay", "preload-overlay.cjs");
/** 浮窗资源目录（boot 时写 shell.html / preload / bootstrap 副本用）*/
const OVERLAY_DIR = join(app.getPath("userData"), "whale-overlay");
/**
 * 浮窗位置持久化文件。必须放在 OVERLAY_DIR 内——uninstall 会递归删掉这个目录，
 * 位置文件跟着一起清掉，「卸载零残留」才继续成立。
 */
const WHALE_OVERLAY_POSITION_PATH = join(OVERLAY_DIR, "position.json");
/**
 * 位置持久化开关。写盘频率极低：一次拖动只写一次，位置没变则一个字节都不写；
 * 绝不在 60ms 穿透轮询 tick 或 setBounds 热路径里写盘（见坑 14：高频 appendFileSync
 * 曾引发 GPU 进程崩溃风暴）。若怀疑文件 I/O 又出问题，这里置 false 即可，
 * 行为立刻退回「每次重建都回工作区原点」。
 */
const WHALE_OVERLAY_POSITION_ENABLED = true;
/** 补丁日志文件（stdout 管道不可靠，落盘保平安）*/
const WHALE_OVERLAY_LOG_PATH = join(app.getPath("userData"), "whale-overlay", "patch.log");
/** 主窗口与浮窗的文档 URL；参数 dshw-overlay 让协议处理器直接吐外壳页 */
const WHALE_OVERLAY_URL = `${SCHEME}://app/?dshw-overlay=1`;
const WHALE_OVERLAY_WIDGET = "dsh-whale/widget.js";
const WHALE_OVERLAY_LOG_LIMIT = 200;
let whaleLogLineCount = 0;
const overlayLogs = [];
const overlayState = {
	/** 浮窗是否启用（读开关文件）*/
	enabled: false,
	/** 浮窗实例 */
	window: void 0,
	/** 浮窗外壳页内容（内存缓存，避免每次请求读盘）*/
	shellHtml: void 0,
	/** 挂件可交互区域（窗口 CSS 坐标），由浮窗 preload 上报 */
	hitBox: void 0,
	/** 当前是否处于「忽略鼠标」状态 */
	ignoringMouse: void 0,
	/** 光标轮询定时器 */
	pointerTimer: void 0,
	/** 挂件是否已在浮窗里挂载成功 */
	mounted: false,
	/** 已失败过（不再重复弹窗，避免反复闪一个玻璃罩）*/
	failed: false,
	/** 拖拽中标志（由 overlayDragArm/overlayDragStart 置位、overlayDragEnd 清除，穿透轮询据此锁定）*/
	dragging: false,
	/** 拖拽武装起始时刻（安全超时用：信号丢失也不让窗口卡在可命中态）*/
	draggingSince: void 0,
	/** 拖拽锁定截止时间戳（兜底：即使拖拽信号丢失，收到拖拽事件也锁 300ms）*/
	draggingUntil: void 0,
	/** 拖拽开始时的光标屏幕点（DIP，主进程 screen.getCursorScreenPoint）*/
	dragStartPoint: void 0,
	/** 拖拽开始时的窗口 bounds（DIP）*/
	dragStartBounds: void 0,
	/** 创建浮窗时锁定的基准尺寸：搬窗时每次回写，防止 DPI 虚拟化把窗口缩放漂移*/
	baseBounds: void 0,
	/** 最近一次已知的窗口左上角（DIP）；拖动时更新，拖动结束 / 隐藏 / 重建时落盘*/
	position: void 0,
	/** 已成功落盘的位置（去重用：位置没变就不写盘）*/
	persistedPosition: void 0,
	/** 搬窗诊断计数（前 3 次 + 每 25 次打一条详细日志；重建时归零）*/
	dragDiag: 0
};
function whaleOverlayLog(message) {
	try {
		const line = `[whale-overlay] ${String(message)}`;
		overlayLogs.push(line);
		if (overlayLogs.length > WHALE_OVERLAY_LOG_LIMIT) overlayLogs.shift();
		console.log(line);
	} catch (error) {}
}
function whaleOverlayMarkerPresent() {
	try {
		return existsSync(WHALE_OVERLAY_MARKER);
	} catch (error) {
		return false;
	}
}
/**
 * 从主窗口的 boot 注入表里摘掉挂件脚本 —— 这就是「鲸鱼搬家」。
 * 主机把注入项当作字符串行下发（插件侧 lib/index.js:644-647 造的那一行），
 * 所以按子串识别最稳，不需要解析 HTML。
 */
function whaleOverlayStripWidgetInjections(list) {
	if (!Array.isArray(list)) return list;
	const kept = list.filter((row) => {
		if (row === null || row === void 0) return true;
		if (typeof row === "object") {
			if (typeof row.text === "string" && row.text.includes(WHALE_OVERLAY_WIDGET)) return false;
			if (typeof row.src === "string" && row.src.includes(WHALE_OVERLAY_WIDGET)) return false;
			return true;
		}
		return !String(row).includes(WHALE_OVERLAY_WIDGET);
	});
	const removed = list.length - kept.length;
	if (removed > 0) whaleOverlayLog(`已从主窗口注入表摘掉 ${String(removed)} 条挂件注入（挂件改由浮窗承载）`);
	return kept;
}
/** 随读现取外壳页，确保 patch 脚本改完立刻生效（不用重启）*/
function whaleOverlayLoadShell() {
	try {
		const html = readFileSync(WHALE_OVERLAY_SHELL_PATH);
		overlayState.shellHtml = html;
		return html;
	} catch (error) {
		whaleOverlayLog(`外壳页读取失败：${String(error && error.message ? error.message : error)}`);
		return null;
	}
}
/**
 * 读回上次保存的浮窗位置。
 * 文件缺失 / 内容损坏 / 字段非法一律返回 void 0，调用方退回工作区原点——
 * 位置这种东西不值得为它冒「启动时报错」的风险。
 */
function overlayReadPosition() {
	if (WHALE_OVERLAY_POSITION_ENABLED !== true) return void 0;
	try {
		if (!existsSync(WHALE_OVERLAY_POSITION_PATH)) return void 0;
		const parsed = JSON.parse(readFileSync(WHALE_OVERLAY_POSITION_PATH, "utf8"));
		if (parsed === null || typeof parsed !== "object") return void 0;
		const x = Number(parsed.x);
		const y = Number(parsed.y);
		if (!Number.isFinite(x) || !Number.isFinite(y)) return void 0;
		return { x: Math.round(x), y: Math.round(y) };
	} catch (error) {
		whaleOverlayLog(`浮窗位置读取失败：${String(error && error.message ? error.message : error)}`);
		return void 0;
	}
}
/**
 * 把浮窗当前位置落盘（同步写，但调用点只有「拖动结束 / 主窗口隐藏 / 重建前」三处，
 * 且和上次写入的位置一样就直接跳过）。任何异常只记日志，绝不影响调用方。
 */
function overlayPersistPosition() {
	if (WHALE_OVERLAY_POSITION_ENABLED !== true) return;
	const target = overlayState.window;
	let next = overlayState.position;
	if (target !== void 0 && !target.isDestroyed()) {
		try {
			const bounds = target.getBounds();
			next = { x: Math.round(bounds.x), y: Math.round(bounds.y) };
		} catch (error) {}
	}
	if (next === void 0) return;
	const last = overlayState.persistedPosition;
	if (last !== void 0 && last.x === next.x && last.y === next.y) return;
	try {
		writeFileSync(WHALE_OVERLAY_POSITION_PATH, JSON.stringify(next));
		overlayState.persistedPosition = next;
		overlayState.position = next;
	} catch (error) {
		whaleOverlayLog(`浮窗位置落盘失败：${String(error && error.message ? error.message : error)}`);
	}
}
/**
 * WorkBuddy 桥：把 hook 脚本写的 wb-state.json 原样吐给浮窗外壳页（同源，不经过 /dsh-whale/* 的信任栅栏）。
 * 外壳页拿到后会在 fetch 层把它合并进挂件自己的 wait.json / last-turn.json（见 overlay/shell.html）。
 * 只读、缺文件返回空状态 —— 这条路由永远不该让浮窗挂掉。
 */
function whaleOverlayServeWbState() {
	const file = join(OVERLAY_DIR, "wb-state.json");
	let body = '{"pending":null,"lastTurn":null,"ok":false,"reason":"missing"}';
	try {
		const text = readFileSync(file, "utf8");
		if (text.length < 20000) body = text;
	} catch (error) {}
	return new Response(body, {
		headers: {
			"content-type": "application/json; charset=utf-8",
			"cache-control": "no-store"
		}
	});
}
/** 协议处理器分支：dsh-app://app/?dshw-overlay=1 → 直接吐外壳页 */
function whaleOverlayServeShell() {	const cached = overlayState.shellHtml;
	const html = cached === void 0 ? whaleOverlayLoadShell() : cached;
	if (html === null) return new Response("dsh-whale-overlay: shell.html 缺失", {
		status: 500,
		headers: { "content-type": "text/plain; charset=utf-8" }
	});
	return new Response(html, {
		headers: {
			"content-type": "text/html; charset=utf-8",
			"cache-control": "no-store"
		}
	});
}
function overlayAllowsHitBox() {
	const box = overlayState.hitBox;
	if (box === void 0 || box.empty === true) return false;
	return box.right - box.left > 1 && box.bottom - box.top > 1;
}
/**
 * 把窗口左上角钳制到合法范围：鲸鱼本体（窗口右下角约 200×200）始终完整留在工作区内。
 * 拖动搬窗和「创建时恢复上次位置」共用这一份实现，避免两处边界公式各改各的、越改越漂。
 */
function overlayClampPosition(position, size) {
	if (position === void 0) return void 0;
	let wa;
	try {
		wa = screen.getPrimaryDisplay().workArea;
	} catch (error) {
		return void 0;
	}
	const whaleW = 200;
	const whaleH = 200;
	return {
		x: Math.max(wa.x - size.width + whaleW, Math.min(Math.round(position.x), wa.x + wa.width - size.width)),
		y: Math.max(wa.y - size.height + whaleH, Math.min(Math.round(position.y), wa.y + wa.height - size.height))
	};
}
/**
 * 创建浮窗时的最终 bounds：尺寸永远取工作区（baseBounds 锁尺寸的前提，绝不能带上
 * 上次的尺寸），位置取钳制后的上次位置；没有可用位置就回工作区原点。
 */
function overlayResolveCreateBounds(area, saved) {
	const size = { width: area.width, height: area.height };
	const clamped = overlayClampPosition(saved, size);
	if (clamped === void 0) return { x: area.x, y: area.y, width: size.width, height: size.height };
	return { x: clamped.x, y: clamped.y, width: size.width, height: size.height };
}
function overlaySetIgnoreMouse(ignore, force) {
	const target = overlayState.window;
	if (target === void 0 || target.isDestroyed()) return;
	if (force !== true && overlayState.ignoringMouse === ignore) return;
	overlayState.ignoringMouse = ignore;
	whaleOverlayLog(`穿透切换：setIgnoreMouseEvents(${ignore})${force === true ? "（强制重放）" : ""}`);
	try {
		target.setIgnoreMouseEvents(ignore);
	} catch (error) {
		whaleOverlayLog(`setIgnoreMouseEvents 失败：${String(error && error.message ? error.message : error)}`);
	}
}
let lastCursorHit = false;
let cursorTickCount = 0;
function overlayCursorHitsWhale() {
	const target = overlayState.window;
	if (target === void 0 || target.isDestroyed()) return false;
	if (!overlayAllowsHitBox()) return false;
	let point;
	try {
		point = screen.getCursorScreenPoint();
	} catch (error) {
		whaleOverlayLog(`getCursorScreenPoint 异常：${String(error && error.message ? error.message : error)}`);
		return false;
	}
	let bounds;
	try {
		bounds = target.getContentBounds();
	} catch (error) {
		whaleOverlayLog(`getContentBounds 异常：${String(error && error.message ? error.message : error)}`);
		return false;
	}
	const x = point.x - bounds.x;
	const y = point.y - bounds.y;
	const box = overlayState.hitBox;
	const hit = x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
	cursorTickCount++;
	if (cursorTickCount % 50 === 0) {
		whaleOverlayLog(`光标轮询：point=(${point.x},${point.y}) bounds=(${bounds.x},${bounds.y}) x=${x} y=${y} box=(${box.left},${box.top},${box.right},${box.bottom}) hit=${hit}`);
	}
	if (hit !== lastCursorHit) {
		lastCursorHit = hit;
		whaleOverlayLog(`光标命中变化：${hit} point=(${point.x},${point.y}) bounds=(${bounds.x},${bounds.y},${bounds.width},${bounds.height}) box=(${box.left},${box.top},${box.right},${box.bottom})`);
	}
	return hit;
}
/**
 * 按当前光标位置搬动浮窗（拖动核心）。窗口位置 = 拖拽开始时的窗口位置 + 光标位移，
 * 并夹在工作区内（鲸鱼本体 200×200 始终完全可见）。位移不足 3px 视为还没开始拖。
 * 页面 pointermove 流（overlayDrag）和主进程轮询（overlayPointerTick）都走这里。
 * 这里用 setBounds 而不是 setPosition：位置要夹工作区、尺寸要用 baseBounds 钉死
 * （主进程非 per-monitor-DPI-aware，窗口移到负坐标后被 DPI 虚拟化缩放，
 * 实测每拖一次物理尺寸 +44x64 地涨，鲸鱼越拖越胖越漂，点击全对不上），
 * 一次调用把位置和尺寸一起写回最省事。
 * 注意：这里只更新内存里的 overlayState.position，不写盘——落盘由
 * overlayPersistPosition 在「拖动结束 / 主窗口隐藏 / 重建前」负责，避免热路径碰文件 I/O。
 */
function overlayMoveWindowToCursor() {
	const target = overlayState.window;
	if (target === void 0 || target.isDestroyed()) return;
	if (overlayState.dragStartPoint === void 0 || overlayState.dragStartBounds === void 0) return;
	try {
		// 主进程自己用 screen.getCursorScreenPoint() 算窗口位置，单位与 setBounds 一致
		const point = screen.getCursorScreenPoint();
		const dx = point.x - overlayState.dragStartPoint.x;
		const dy = point.y - overlayState.dragStartPoint.y;
		if (dx * dx + dy * dy < 9) return; // 还没超过 3px 拖动阈值
		let nx = Math.round(overlayState.dragStartBounds.x + dx);
		let ny = Math.round(overlayState.dragStartBounds.y + dy);
		// 尺寸一律用创建时锁定的 baseBounds（每次搬窗都回写基准尺寸，把 DPI 缩放压回去）；
		// 边界钳制走 overlayClampPosition，和「创建时恢复上次位置」共用同一份公式。
		const base = overlayState.baseBounds ?? overlayState.dragStartBounds;
		const clamped = overlayClampPosition({ x: nx, y: ny }, base);
		if (clamped !== void 0) {
			nx = clamped.x;
			ny = clamped.y;
		}
		overlayState.draggingUntil = Date.now() + 300;
		overlaySetIgnoreMouse(false);
		if (overlayState.dragDiag === void 0) overlayState.dragDiag = 0;
		overlayState.dragDiag++;
		target.setBounds({ x: nx, y: ny, width: base.width, height: base.height });
		overlayState.position = { x: nx, y: ny };
		if (overlayState.dragDiag <= 3 || overlayState.dragDiag % 25 === 0) {
			const after = target.getBounds();
			whaleOverlayLog(`搬窗#${overlayState.dragDiag}：光标(${point.x},${point.y}) 位移(${dx},${dy}) → 窗口 (${after.x},${after.y}) ${after.width}x${after.height}`);
		}
	} catch (error) {}
}
let lastVisible = void 0;
let pointerTickCount = 0;
function overlayPointerTick() {
	if (overlayState.window === void 0 || overlayState.window.isDestroyed()) return;
	const visible = overlayState.window.isVisible();
	if (visible !== lastVisible) {
		lastVisible = visible;
		whaleOverlayLog(`浮窗可见性变化：isVisible()=${visible}`);
		if (visible) {
			// hide→show 之后 Chromium 输入区可能已丢（见 overlayShow 注释）：
			// 作废缓存，本次 tick 末尾就会真调用一次 setIgnoreMouseEvents 把状态压回去。
			overlayState.ignoringMouse = void 0;
		}
	}
	pointerTickCount++;
	if (pointerTickCount % 100 === 0) {
		const hb = overlayState.hitBox;
		whaleOverlayLog(`穿透轮询 tick#${pointerTickCount}：visible=${visible} hitBox=${hb ? (hb.empty ? 'empty' : `nonempty(${hb.left},${hb.top},${hb.right},${hb.bottom})`) : 'none'}`);
	}
	if (!visible) {
		overlaySetIgnoreMouse(true);
		return;
	}
	if (overlayState.dragging === true || (overlayState.draggingUntil !== void 0 && Date.now() < overlayState.draggingUntil)) {
		// 安全阀：武装后超过 8 秒还没收到结束信号（理论上 pointerup 由隐式捕获保证送达），
		// 强制解除拖动态，避免浮窗卡在可命中、挡住其他窗口的点击。
		if (overlayState.dragging === true && overlayState.draggingSince !== void 0 && Date.now() - overlayState.draggingSince > 8e3) {
			whaleOverlayLog("拖拽安全超时（8s 未收到结束信号），强制解除拖动态");
			overlayState.dragging = false;
			overlayState.draggingUntil = void 0;
			overlayState.dragStartPoint = void 0;
			overlayState.dragStartBounds = void 0;
			overlaySetIgnoreMouse(true);
			return;
		}
		overlaySetIgnoreMouse(false);
		// 主进程驱动拖动：光标位移超阈值就搬窗，不等页面的 pointermove
		if (overlayState.dragging === true) overlayMoveWindowToCursor();
		return;
	}
	overlaySetIgnoreMouse(!overlayCursorHitsWhale());
}
function overlayStartPointerLoop() {
	if (overlayState.pointerTimer !== void 0) return;
	overlayState.pointerTimer = setInterval(overlayPointerTick, 60);
	whaleOverlayLog("鼠标穿透轮询已启动（60ms）");
}
function overlayStopPointerLoop() {
	if (overlayState.pointerTimer === void 0) return;
	clearInterval(overlayState.pointerTimer);
	overlayState.pointerTimer = void 0;
}
function overlayHide() {
	// 隐藏前先把位置落盘：主窗口关到托盘时用户刚拖完的位置不能丢
	overlayPersistPosition();
	const target = overlayState.window;
	if (target === void 0 || target.isDestroyed()) return;
	try {
		target.hide();
	} catch (error) {}
	overlaySetIgnoreMouse(true);
}
/** 首次显示（挂载成功时调用） */
function overlayFirstShow() {
	const target = overlayState.window;
	if (target === void 0 || target.isDestroyed()) return;
	try {
		// 用 show() 而不是 showInactive()：实测重建路径上 showInactive 之后
		// Electron 内部 isVisible() 会卡在 false（原生窗口明明可见），
		// 穿透轮询据此永久强制透明——鲸鱼看得见但点不到。show() 走 SW_SHOW，
		// 浮窗 focusable:false（WS_EX_NOACTIVATE），不会抢主窗口焦点。
		target.show();
	} catch (error) {
		whaleOverlayLog(`show 失败：${String(error && error.message ? error.message : error)}`);
	}
	overlayState.ignoringMouse = void 0;
	if (!overlayAllowsHitBox()) overlaySetIgnoreMouse(true);
	// 自检+兜底：个别启动路径下 show 不翻内部可见位，补一次再确认
	setTimeout(() => {
		const w = overlayState.window;
		if (w === void 0 || w.isDestroyed()) return;
		try {
			if (!w.isVisible()) {
				whaleOverlayLog("firstshow 自检：isVisible 仍为 false，补一次 show");
				w.show();
			}
		} catch (error) {}
	}, 600);
}

/** 重建周期号：overlayShow 的延迟重建之间只认最新一次（旧的轮次到点直接放弃）*/
let overlayShowCycle = 0;
/** show/restore 防抖：两个事件常常连着来，只排一次重建 */
let overlayShowPending = false;
/** [0.3.0 适配] 启动流程里的第一次 show 只负责把主窗口显示出来，此时浮窗可能仍在首次加载/等待宿主机就绪；
 * 这里跳过首次 show 的重建，避免把正在加载的浮窗撞毁（表现为 loadURL ERR_FAILED / 渲染进程崩溃）。 */
let overlayMainShownOnce = false;
/**
 * 销毁并重建浮窗（不带 failed 永久标记，和 overlayDismiss 区分）。
 * 为什么不在坏窗口上修：2026-10-14 实测，透明浮窗 hide→show 之后 Chromium 的
 * 输入区会渐进性损坏——前两次外部 hide+show 还能救活，之后再连外部循环都无效
 * （窗口可见、可命中、WindowFromPoint 也命中，但点击全部穿透）。唯一可靠的办法
 * 是换一个全新的 BrowserWindow。成本是重新挂载（通常几秒），换来确定性正确。
 * 注意：必须先建新窗口再拆旧窗口——主窗口隐藏期间如果浮窗也被拆掉，会出现
 * 「所有窗口都没了」的瞬间，触发 DSH 的 window-all-closed 直接退出整个应用。
 */
function overlayRecreate(reason) {
	// 第一件事：把旧窗口当前的位置落盘。必须在下面把 overlayState.window 摘成 void 0
	// 之前做，否则 overlayPersistPosition 读不到窗口，重建后位置就丢了。
	overlayPersistPosition();
	const old = overlayState.window;
	// 必须先把引用摘掉：overlayCreate 见 window 还活着会直接跳过不建
	overlayState.window = void 0;
	overlayState.mounted = false;
	overlayState.hitBox = void 0;
	overlayState.ignoringMouse = void 0;
	overlayState.dragging = false;
	overlayState.draggingSince = void 0;
	overlayState.draggingUntil = void 0;
	overlayState.dragStartPoint = void 0;
	overlayState.dragStartBounds = void 0;
	// 归零：新窗口的前几次搬窗也要打详细日志，否则排障时会误以为拖拽没生效
	overlayState.dragDiag = 0;
	lastVisible = void 0;
	overlayShowCycle++;
	whaleOverlayLog(`浮窗重建（${String(reason)}）`);
	overlayCreate();
	if (overlayState.window !== void 0 && !overlayState.window.isDestroyed() && overlayState.window !== old) {
		// 新窗口就位，现在拆旧的——绝不出现「一个窗口都没有」的瞬间
		// （否则主窗口隐藏期间会触发 DSH 的 window-all-closed 直接退出整个应用）
		if (old !== void 0 && !old.isDestroyed()) {
			try { old.destroy(); } catch (error) {}
		}
	} else {
		// 新窗口没建成：把旧的还回去继续用（输入区再坏也比没有强）
		if (old !== void 0 && !old.isDestroyed()) overlayState.window = old;
		whaleOverlayLog('浮窗重建：新窗口未就绪，保留旧窗口');
	}
}

function overlayShow() {
	// [0.3.0 适配] 启动流程里的首次 show 不是 hide→show：此时跳过重建，让首次浮窗安心走完加载/重试。
	if (!overlayMainShownOnce) {
		overlayMainShownOnce = true;
		whaleOverlayLog('主窗口首次显示：跳过浮窗重建（启动流程）');
		return;
	}
	// 托盘重开/最小化恢复：不修那个越用越坏的窗口，直接销毁重建。
	// show/restore 常连着触发，防抖只排一次；延迟 200ms 让主窗口先完成显示。
	if (overlayShowPending) return;
	overlayShowPending = true;
	setTimeout(() => {
		overlayShowPending = false;
		const current = overlayState.window;
		if (current === void 0 || current.isDestroyed()) {
			overlayState.window = void 0;
			overlayCreate();
		} else if (!overlayState.mounted) {
			// [0.3.0 适配] 启动时主窗口 show 可能发生在浮窗首次加载途中；此时重建会打断外壳页加载（ERR_FAILED）。
			// 首次挂载完成后 mounted=true，之后 hide→show 再正常重建。
			whaleOverlayLog('主窗口显示：浮窗尚未挂载完成，跳过重建');
		} else {
			overlayRecreate('主窗口重新显示（hide→show 后输入区不可靠，重建保平安）');
		}
	}, 200);
}
function overlayDismiss(reason) {
	if (overlayState.failed) return;
	overlayState.failed = true;
	whaleOverlayLog(`浮窗撤下：${String(reason)}`);
	const target = overlayState.window;
	if (target !== void 0 && !target.isDestroyed()) {
		try {
			target.destroy();
		} catch (error) {}
	}
	overlayStopPointerLoop();
}
/** 把光标位置和拖动请求接到浮窗上；主窗口显示/隐藏时同步浮窗 */
function overlayAttachLifecycle(mainTarget) {
	try {
		mainTarget.on("hide", overlayHide);
		mainTarget.on("show", overlayShow);
		mainTarget.on("restore", overlayShow);
	} catch (error) {}
}
async function overlayCreate() {
	if (!overlayState.enabled || overlayState.failed) return void 0;
	if (overlayState.window !== void 0 && !overlayState.window.isDestroyed()) return overlayState.window;
	if (!existsSync(WHALE_OVERLAY_PRELOAD)) whaleOverlayLog(`缺少 preload：${WHALE_OVERLAY_PRELOAD}（浮窗仍会创建，但拖动与穿透判定不可用）`);
	whaleOverlayLoadShell();
	let area = {
		x: 0,
		y: 0,
		width: 1280,
		height: 800
	};
	try {
		area = screen.getPrimaryDisplay().workArea;
	} catch (error) {}
	// 位置持久化：优先回到用户上次拖到的位置（超出当前工作区就钳制到「鲸鱼 200×200
	// 仍完整可见」），没有可用记录才回工作区原点。尺寸永远取工作区，绝不带上上次的尺寸
	// ——baseBounds 锁尺寸的前提不能被破坏。
	const savedPosition = overlayReadPosition();
	const bounds = overlayResolveCreateBounds(area, savedPosition);
	whaleOverlayLog(`创建浮窗 ${String(bounds.width)}x${String(bounds.height)} @ ${String(bounds.x)},${String(bounds.y)}${savedPosition === void 0 ? "" : "（恢复上次位置）"}`);
	const target = new BrowserWindow({
		x: bounds.x,
		y: bounds.y,
		width: bounds.width,
		height: bounds.height,
		show: false,
		frame: false,
		transparent: true,
		hasShadow: false,
		resizable: false,
		movable: false,
		minimizable: false,
		maximizable: false,
		fullscreenable: false,
		skipTaskbar: true,
		// 永不抢焦点：否则你每次点鲸鱼都会把焦点从别的窗口抢过来
		focusable: false,
		acceptFirstMouse: true,
		alwaysOnTop: true,
		backgroundColor: "#00000000",
		webPreferences: {
			preload: WHALE_OVERLAY_PRELOAD,
			nodeIntegration: false,
			contextIsolation: true,
			sandbox: true,
			webSecurity: true,
			webviewTag: false,
			devTools: true,
			backgroundThrottling: false
		}
	});
	overlayState.window = target;
	overlayState.ignoringMouse = void 0;
	overlayState.hitBox = void 0;
	// 锁定基准尺寸：搬窗时每次都用这个尺寸强制 setBounds。
	// 踩过的坑：Electron 主进程非 per-monitor-DPI-aware 时，setPosition/setBounds 在窗口
	// 部分移出屏幕（负坐标）后会被 DPI 虚拟化缩放——实测每次拖动窗口物理尺寸固定
	// +44x64 地涨（1536x816 十几次拖动后就胖一圈，鲸鱼跟着漂，点击全对不上）。
	// 用创建时的固定尺寸回写，缩放会被每一次搬窗纠正，尺寸永远钉死不漂。
	overlayState.baseBounds = { width: bounds.width, height: bounds.height };
	try {
		target.setAlwaysOnTop(true, "screen-saver");
	} catch (error) {
		try {
			target.setAlwaysOnTop(true);
		} catch (nested) {}
	}
	try {
		target.setIgnoreMouseEvents(true);
		overlayState.ignoringMouse = true;
	} catch (error) {}
	if (process.platform === "win32") try {
		target.setSkipTaskbar(true);
	} catch (error) {}
	try {
		target.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		target.webContents.on("will-navigate", (event, url) => {
			if (url !== WHALE_OVERLAY_URL) event.preventDefault();
		});
		target.webContents.on("console-message", (details) => {
			if (details.level === "error" || details.level === "warn" || String(details.message || "").indexOf("[whale-preload]") >= 0) whaleOverlayLog(`浮窗信息 ${String(details.lineNumber)} ${String(details.message)}`);
		});
		target.webContents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
			if (!isMainFrame) return;
			whaleOverlayLog(`浮窗加载失败 ${String(url)} (${String(code)}: ${String(description)})`);
			overlayDismiss(`did-fail-load ${String(code)}`);
		});
		target.webContents.on("preload-error", (_event, preloadPath, error) => {
			whaleOverlayLog(`浮窗 preload 出错 ${String(preloadPath)}：${String(error && error.message ? error.message : error)}`);
		});
		target.webContents.on("render-process-gone", (_event, details) => {
			whaleOverlayLog(`浮窗渲染进程退出：${String(details && details.reason)}`);
		});
	} catch (error) {}
	target.on("closed", () => {
		// 注意：绝不能在这里停掉穿透轮询！轮询是全局共享的（一个 interval 管所有
		// 浮窗实例），而「销毁旧窗口」正是重建流程的一步——旧窗口的 closed 会把
		// 轮询杀掉，新窗口从此收不到 tick，卡死在穿透态（鲸鱼可见但完全点不到）。
		// 停循环只归 overlayDismiss（永久放弃路径）负责。
		if (overlayState.window === target) {
			overlayState.window = void 0;
			overlayState.mounted = false;
			overlayState.hitBox = void 0;
			overlayState.ignoringMouse = void 0;
		}
	});
	overlayStartPointerLoop();
	// 挂载等待窗口。注意：外壳页自己的 widget.js 失败重试循环最长就要 20 秒（10 次 ×2s），
	// 早先这里只给 20 秒，慢启动（宿主未就绪、系统卡顿）时浮窗会被误杀，
	// 而主窗口最小化/ hide 期间页面挂载本来就会更慢。放宽到 45 秒。
	const timeout = setTimeout(() => {
		if (!overlayState.mounted) overlayDismiss("45 秒内没等到挂件挂载（避免留一层看不见的玻璃罩）");
	}, 60e3);
	target.once("closed", () => {
		clearTimeout(timeout);
	});
	try {
		await target.loadURL(WHALE_OVERLAY_URL);
		whaleOverlayLog("浮窗已加载外壳页");
	} catch (error) {
		whaleOverlayLog(`浮窗加载异常：${String(error && error.message ? error.message : error)}`);
		overlayDismiss("loadURL 失败");
	}
	return target;
}
/** 装三条 IPC：命中框上报 / 挂载回报 / 拖动搬窗。只在浮窗启用的会话里有效 */
function whaleOverlayInstallIpc() {
	ipcMain.on(DESKTOP_IPC.overlayBox, (event, payload) => {
		const target = overlayState.window;
		if (target === void 0 || target.isDestroyed() || event.sender !== target.webContents) return;
		if (payload === null || typeof payload !== "object") return;
		const number = (value) => typeof value === "number" && Number.isFinite(value) ? value : 0;
		const isFirst = overlayState.hitBox === void 0;
		const wasEmpty = isFirst ? true : overlayState.hitBox.empty;
		overlayState.hitBox = {
			left: number(payload.left),
			top: number(payload.top),
			right: number(payload.right),
			bottom: number(payload.bottom),
			empty: payload.empty === true
		};
		if (isFirst || wasEmpty !== overlayState.hitBox.empty) {
			whaleOverlayLog(`hitBox：empty=${overlayState.hitBox.empty} left=${overlayState.hitBox.left} top=${overlayState.hitBox.top} right=${overlayState.hitBox.right} bottom=${overlayState.hitBox.bottom} [${payload.debug}]`);
		}
	});
	ipcMain.on(DESKTOP_IPC.overlayMouse, (event, inside) => {
		const target = overlayState.window;
		if (target === void 0 || target.isDestroyed() || event.sender !== target.webContents) return;
		overlaySetIgnoreMouse(inside !== true);
	});
	ipcMain.on(DESKTOP_IPC.overlayDrag, (event) => {
		const target = overlayState.window;
		if (target === void 0 || target.isDestroyed() || event.sender !== target.webContents) return;
		if (overlayState.dragStartPoint === void 0 || overlayState.dragStartBounds === void 0) return;
		overlayMoveWindowToCursor();
	});
	ipcMain.on(DESKTOP_IPC.overlayDragArm, (event, point) => {
		// 页面在 .dshwv-img 上收到 pointerdown 即武装：主进程接手光标跟踪。
		// 为什么不依赖页面的 pointermove 流：光标一离开鲸鱼 clip-path 凸包，Chromium 就判
		// 指针离开文档（mouseleave），后续 pointermove 全部不再派发——实测拖动必死。
		const target = overlayState.window;
		if (target === void 0 || target.isDestroyed() || event.sender !== target.webContents) return;
		overlayState.dragging = true;
		overlayState.draggingSince = Date.now();
		overlayState.draggingUntil = Date.now() + 300;
		try {
			// 拖拽起点优先用页面送来的 pointerdown 坐标（准确）；读不到再退回光标轮询值
			if (point && typeof point.x === "number" && typeof point.y === "number") {
				overlayState.dragStartPoint = { x: point.x, y: point.y };
			} else {
				overlayState.dragStartPoint = screen.getCursorScreenPoint();
			}
			overlayState.dragStartBounds = target.getBounds();
		} catch (error) {
			overlayState.dragStartPoint = void 0;
			overlayState.dragStartBounds = void 0;
		}
		overlaySetIgnoreMouse(false);
		whaleOverlayLog("拖拽武装（pointerdown on whale，主进程接管光标跟踪）");
	});
	ipcMain.on(DESKTOP_IPC.overlayDragStart, (event) => {
		const target = overlayState.window;
		if (target === void 0 || target.isDestroyed() || event.sender !== target.webContents) return;
		if (overlayState.dragging !== true) {
			overlayState.dragging = true;
			overlayState.draggingSince = Date.now();
			try {
				overlayState.dragStartPoint = screen.getCursorScreenPoint();
				overlayState.dragStartBounds = target.getBounds();
			} catch (error) {
				overlayState.dragStartPoint = void 0;
				overlayState.dragStartBounds = void 0;
			}
			whaleOverlayLog("拖拽开始信号");
		}
		overlaySetIgnoreMouse(false);
	});
	ipcMain.on(DESKTOP_IPC.overlayDragEnd, (event) => {
		const target = overlayState.window;
		if (target === void 0 || target.isDestroyed() || event.sender !== target.webContents) return;
		if (overlayState.dragging !== true) return;
		overlayState.dragging = false;
		overlayState.draggingUntil = void 0;
		overlayState.dragStartPoint = void 0;
		overlayState.dragStartBounds = void 0;
		// 一次拖动结束落一次盘（位置没变则内部直接跳过）——位置持久化的主入口
		overlayPersistPosition();
		whaleOverlayLog("拖拽结束信号");
	});
	ipcMain.handle(DESKTOP_IPC.overlayApp, async (event, action, payload) => {
		const target = overlayState.window;
		if (target === void 0 || target.isDestroyed() || event.sender !== target.webContents) throw new Error("dsh desktop: rejected overlay IPC");
		if (action === "mount-result") {
			const kind = payload && typeof payload.kind === "string" ? payload.kind : "fail";
			const detail = payload && typeof payload.detail === "string" ? payload.detail : "";
			if (kind === "ok") {
				overlayState.mounted = true;
				overlaySetIgnoreMouse(true);
				overlayFirstShow();
				whaleOverlayLog("挂件已在浮窗挂载成功，鼠标穿透默认开启");
			} else if (kind === "error") {
				// [0.3.0 适配] 启动期宿主未就绪时 widget.js 会短暂 503，不能把脚本报错当成「已挂载」：
				// 否则主窗口 show 事件会误触 overlayRecreate，打断首次重试（表现为 loadURL ERR_FAILED）。
				// 这里只记日志，等外壳页自动重试到宿主就绪后由 kind="ok" 置 mounted=true。
				whaleOverlayLog(`浮窗内脚本报错：${detail}`);
			} else {
				overlayDismiss(`挂件未挂载：${detail}`);
			}
			return { ok: true };
		}
		if (action === "log") {
			whaleOverlayLog(`浮窗日志：${payload && payload.message ? String(payload.message) : ""}`);
			return { ok: true };
		}
		if (action === "state") return {
			mounted: overlayState.mounted,
			enabled: overlayState.enabled
		};
		throw new Error(`dsh desktop: unknown overlay action ${String(action)}`);
	});
}
return { enabled: overlayState.enabled, window: overlayState.window, log: whaleOverlayLog };
