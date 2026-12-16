/**
 * dsh-whale-overlay — 浮窗专用 preload（CommonJS，sandbox 下运行）
 *
 * 三条能力（通道名与主进程 DESKTOP_IPC 新增项一一对应）：
 *   dshWhaleOverlay.setHitBox(box)             上报「鲸鱼可交互区域」（窗口 CSS 坐标）
 *   dshWhaleOverlay.mountResult(kind, detail)  挂件是否挂上 → 决定保留/撤掉浮窗
 *   dshWhaleOverlay.dragBy(dx, dy)             拖动时按位移搬动这个置顶窗口
 *
 * 设计要点：
 * 1. 浮窗是全屏透明置顶窗，空白处必须把点击交还给下层窗口。鼠标穿透由**主进程**决定：
 *    它每 60ms 轮询一次光标屏幕坐标，和这里上报的 hitBox 比对，再切 setIgnoreMouseEvents。
 *    刻意不用 Electron 的 setIgnoreMouseEvents(true,{forward:true}) —— 转发行为在 Windows 上
 *    对透明窗口的可靠性最差，轮询不依赖它。
 * 2. hitBox 只覆盖「挂件自己会接指针」的东西：.dshwv-img（whale-widget.js:375 声明的
 *    pointer-events:auto；其矩形是 :374 注释说的"凸包"，已裁掉大部分透明边）、
 *    拖动中的 .dshwv-body（:386）、打开中的泡泡（:401 pointer-events:visiblePainted）、
 *    以及任何 computed pointer-events 不为 none 的挂件后代（菜单、面板、输入框……）。
 *    所以菜单/面板一打开，hitBox 自动变大，鼠标立刻能点它。
 * 3. 拖动 = 搬动整个窗口。挂件自己的拖动只改它内部 left/top（:14266/:14271）并被
 *    settle()/snapBounds() 夹在窗口内（:14274/:14326），在浮窗里表现为"一动就弹回右下角"。
 *    这里在**捕获阶段**盯 pointerdown，一旦 pointermove 期间 .dshwv-root 出现 .dshwv-dragging
 *    （:368，挂件按下后加、endDrag 摘）就按指针位移搬窗口；指针不落在挂件上则一律不管，
 *    避免抢挂件自己的点击/菜单逻辑。
 */
const { contextBridge, ipcRenderer } = require('electron')

const CHANNELS = {
  overlayMouse: 'dsh-desktop:overlay-mouse',
  overlayApp: 'dsh-desktop:overlay-app',
  overlayDrag: 'dsh-desktop:overlay-drag',
  overlayDragArm: 'dsh-desktop:overlay-drag-arm',
  overlayDragStart: 'dsh-desktop:overlay-drag-start',
  overlayDragEnd: 'dsh-desktop:overlay-drag-end',
  overlayBox: 'dsh-desktop:overlay-box'
}

const ROOT_SELECTOR = '.dshwv-root'
const DRAGGING_CLASS = 'dshwv-dragging'
const IMG_SELECTOR = '.dshwv-img'
// 这些类名是挂件里「会接指针的容器」：鲸鱼本体、拖动盒、泡泡（whale-widget.js:375/386/401）
const EXTRA_HIT_SELECTOR = '.dshwv-img, .dshwv-body, .dshwv-pop-open, .dshwv-menu, .dshwv-menu-btn, .dshwv-menuview, .dshwv-rolelist, .dshwv-audiolist, .dshwv-cropmask, .dshwv-confirmmask, .dshwv-audiomask, .dshwv-snapmask, .dshwv-bubmask, .dshwv-qedit, .dshwv-usagepanel, .dshwv-usage-mask, .dshwv-resmask, .dshwv-custmenu, .dshwv-custbtn'

function visible(el) {
  const rect = el.getBoundingClientRect()
  if (rect.width <= 0 || rect.height <= 0) return false
  let node = el
  while (node && node.nodeType === 1) {
    const computed = window.getComputedStyle(node)
    if (computed.display === 'none' || computed.visibility === 'hidden' || Number(computed.opacity) === 0) return false
    node = node.parentElement
  }
  return true
}

function grow(box, rect) {
  if (box === null) return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
  if (rect.left < box.left) box.left = rect.left
  if (rect.top < box.top) box.top = rect.top
  if (rect.right > box.right) box.right = rect.right
  if (rect.bottom > box.bottom) box.bottom = rect.bottom
  return box
}

/** 收集所有「会接指针」的挂件元素：已知容器 + body 下所有 pointer-events 非 none 的元素（菜单/设置框/各种面板挂在 body 下，不在鲸鱼根内） */
function collectHitElements() {
  const out = []
  const extras = document.querySelectorAll(EXTRA_HIT_SELECTOR)
  for (let i = 0; i < extras.length; i++) out.push(extras[i])
  if (document.body === null) return out
  const all = document.body.querySelectorAll('*')
  for (let i = 0; i < all.length; i++) {
    const el = all[i]
    let computed = null
    try { computed = window.getComputedStyle(el) } catch (err) { continue }
    if (computed.pointerEvents === 'none') continue
    out.push(el)
  }
  return out
}

/** 计算并上报鲸鱼可交互区域（窗口 CSS 坐标） */
function publishHitBox() {
  let box = null
  let debug = ''
  try {
    const candidates = collectHitElements()
    debug = 'cand=' + candidates.length
    let visibleCount = 0
    for (let j = 0; j < candidates.length; j++) {
      const el = candidates[j]
      if (!visible(el)) continue
      visibleCount++
      box = grow(box, el.getBoundingClientRect())
    }
    debug += ' vis=' + visibleCount
  } catch (err) { debug += ' ERR=' + (err && err.message) }
  const payload = box === null
    ? { left: 0, top: 0, right: 0, bottom: 0, empty: true, debug: debug }
    : { left: box.left, top: box.top, right: box.right, bottom: box.bottom, empty: false, debug: debug }
  try {
    ipcRenderer.send(CHANNELS.overlayBox, payload)
  } catch (err) {}
}

function startPublishedHitBox() {
  let scheduled = false
  const kick = () => {
    if (scheduled) return
    scheduled = true
    setTimeout(() => { scheduled = false; publishHitBox() }, 60)
  }
  window.addEventListener('pointerdown', kick, true)
  window.addEventListener('pointerup', kick, true)
  window.addEventListener('load', kick)
  try {
    const observer = new MutationObserver(kick)
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style'] })
  } catch (err) {}
  setInterval(publishHitBox, 200)
  publishHitBox()
}

// —— 拖动 = 搬动窗口 ——
// 关键教训（2026-10-13 实测）：页面只有在光标位于鲸鱼 clip-path 凸包内时才收得到
// pointermove；光标一离开鲸鱼不透明区域，Chromium 就判指针离开文档（mouseleave），
// 后续 pointermove 全部不再派发。所以拖动不能依赖页面的 pointermove 流：
//   · pointerdown 落在 .dshwv-img 上 → 立刻给主进程发「武装」信号；
//   · 主进程武装后自己盯光标（60ms 轮询），光标位移超阈值就直接搬窗；
//   · pointerup 由 Windows 隐式捕获保证送达（按下时窗口可命中），一定发「结束」。
// 页面侧的 pointermove→overlayDrag 保留为低延迟补充（光标在凸包内时生效）。
let drag = null

window.addEventListener('pointerdown', function (event) {
  if (event.button !== 0) return
  const target = event.target
  if (!(target && target.nodeType === 1)) return
  // 只在鲸鱼图片本体上拖拽；菜单按钮/泡泡/菜单都在 .dshwv-img 之外，天然不触发
  if (target.closest(IMG_SELECTOR) === null) return
  drag = { x0: event.screenX, y0: event.screenY, moved: false, active: false }
  // 立即武装主进程：此后搬窗由主进程光标轮询驱动，不依赖本页 pointermove。
  // 必须把 pointerdown 的准确屏幕坐标一起发过去——主进程此刻读 getCursorScreenPoint()
  // 可能拿到尚未处理完的旧队列位置（Windows 已知怪癖），拖拽起点会漂。
  try { ipcRenderer.send(CHANNELS.overlayDragArm, { x: event.screenX, y: event.screenY }) } catch (err) {}
}, true)

window.addEventListener('pointermove', function (event) {
  if (drag === null) return
  if (event.buttons !== 1) { drag = null; return }
  if (!drag.moved) {
    if (Math.abs(event.screenX - drag.x0) < 3 && Math.abs(event.screenY - drag.y0) < 3) return
    drag.moved = true
  }
  if (!drag.active) {
    drag.active = true
    try { ipcRenderer.send(CHANNELS.overlayDragStart) } catch (err) {}
  }
  try {
    ipcRenderer.send(CHANNELS.overlayDrag)
  } catch (err) {}
}, true)

function endDrag(reason) {
  // 无论拖动是否真的激活，都必须给主进程发结束信号（否则主进程的 hittable 锁定不放）
  try { ipcRenderer.send(CHANNELS.overlayDragEnd) } catch (err) {}
  drag = null
}

window.addEventListener('pointerup', endDrag, true)
window.addEventListener('pointercancel', endDrag, true)
// 注意：这里刻意不监听 mouseleave —— 光标离开鲸鱼凸包时它就会触发，
// 而彼时拖动可能才刚刚开始（主进程驱动），会被它误杀。

function num(value) {
  const n = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(n) ? n : 0
}

contextBridge.exposeInMainWorld('dshWhaleOverlay', {
  /** @param {{left:number,top:number,right:number,bottom:number,empty?:boolean}} box */
  setHitBox: (box) => {
    const source = box && typeof box === 'object' ? box : {}
    try {
      ipcRenderer.send(CHANNELS.overlayBox, {
        left: num(source.left),
        top: num(source.top),
        right: num(source.right),
        bottom: num(source.bottom),
        empty: source.empty === true
      })
    } catch (err) {}
  },
  /** 立即重算并上报命中框（外壳页在关键时机主动调用） */
  refreshHitBox: publishHitBox,
  /** @param {'ok'|'fail'|'error'} kind @param {string} detail */
  mountResult: (kind, detail) => {
    const safeKind = kind === 'ok' ? 'ok' : kind === 'error' ? 'error' : 'fail'
    return ipcRenderer.invoke(CHANNELS.overlayApp, 'mount-result', {
      kind: safeKind,
      detail: String(detail == null ? '' : detail).slice(0, 400)
    })
  },
  /** @param {boolean} inside */
  mouseInWhale: (inside) => {
    ipcRenderer.send(CHANNELS.overlayMouse, !!inside)
  },
  /** @param {number} dx @param {number} dy 相对上一次调用的增量（CSS 像素） */
  dragBy: (dx, dy) => {
    ipcRenderer.send(CHANNELS.overlayDrag, num(dx), num(dy))
  },
  protocolVersion: 1
})

startPublishedHitBox()
