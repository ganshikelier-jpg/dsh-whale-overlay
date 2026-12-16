/**
 * 给 whale-widget.js 打两个「导航钩子」（只新增分支，默认行为不变）：
 *   · 点鲸鱼：只在三张余额卡之间循环（0 DSH / 1 WB CN / 2 WB AI），永不落到名言
 *   · 点气泡：不管当前哪张卡，直接跳到队列最后一项（名言）；已经在名言 → 再点就收起
 *
 * 为什么必须在挂件内部做：队列下标（bubbleSeqIdx）是闭包变量，外壳页只能靠合成点击"猜步数"，
 * 而挂件的换卡是异步渲染，连点会被后一次渲染覆盖 —— 实测怎么调都不稳。这里直接改下标，瞬时且确定。
 *
 * 幂等；改前留 .orig 备份。插件升级会覆盖 whale-widget.js，升级后重跑本脚本即可。
 */
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const WIDGET_JS = process.env.DSH_WHALE_ASSETS
  ? join(process.env.DSH_WHALE_ASSETS, 'whale-widget.js')
  : join(process.env.USERPROFILE, '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-whale-widget', 'assets', 'whale-widget.js')

const MARK = 'window.__wbNavTap ='

const SNIPPET = `
// —— dsh-whale-overlay 桥：两个操作分开（不装本补丁时行为完全不变）——
try {
  window.__wbNavTap = function () {
    try {
      if (!bubbleOn) return false
      var n = bubbleSeq.length
      var balances = Math.max(1, Math.min(3, n - 1)) // 最后一项是名言，前面都是余额卡
      var cur = bubbleSeqIdx - 1                        // 正在显示的下标
      var next = cur < 0 ? 0 : (cur + 1) % balances
      bubbleRoundOn = true
      bubbleSeqIdx = next
      bubbleShowSeqNext()
      return true
    } catch (err) { return false }
  }
  window.__wbNavPop = function () {
    try {
      if (!bubbleOn) return false
      // 消耗 / 预警 / 等待 这三类系统泡泡不接管：点它就是"关掉它"（挂件原逻辑）
      var kind = bubbleScene && bubbleScene.kind
      if (kind === 'cost' || kind === 'alert' || kind === 'wait') return false
      var last = bubbleSeq.length - 1
      if (last < 0) return false
      // 已经在最后一项（名言）：再点一下 = 收起，而不是换下一条名言。
      // 注意 bubbleSeqIdx 是"下一项"的下标，所以当前项 = bubbleSeqIdx - 1。
      if (bubbleSeqIdx - 1 >= last) { hideBubble(); return true }
      bubbleRoundOn = true
      bubbleSeqIdx = last
      bubbleShowSeqNext()
      return true
    } catch (err) { return false }
  }
} catch (err) {}
`

const TAP_OLD = 'if (bubbleTapAdvance) { bubbleNext(); return }'
const TAP_NEW = 'if (bubbleTapAdvance) { if (window.__wbNavTap && window.__wbNavTap()) return; bubbleNext(); return }'

const POP_OLD = '  // 点击泡泡 = 跳到下一项；已是最后一项则关闭（点鲸鱼才是从队列开头开始）\n  bubbleNext()'
const POP_NEW = '  // 点击泡泡 = 直接看名言（桥接管）；没装桥时保持原逻辑\n  if (window.__wbNavPop && window.__wbNavPop()) return\n  bubbleNext()'

export function patchWidget(file = WIDGET_JS) {
  if (!existsSync(file)) return { ok: false, reason: 'widget.js 不存在：' + file }
  const src = readFileSync(file, 'utf8')
  if (src.indexOf(MARK) >= 0) return { ok: true, already: true, file }
  if (src.indexOf(TAP_OLD) < 0) return { ok: false, reason: '找不到 whaleClick 的 tapAdvance 分支' }
  if (src.indexOf(POP_OLD) < 0) return { ok: false, reason: '找不到气泡点击的 bubbleNext' }

  const backup = file + '.orig'
  if (!existsSync(backup)) copyFileSync(file, backup)

  let out = src.replace(TAP_OLD, TAP_NEW).replace(POP_OLD, POP_NEW)
  // 钩子定义放在文件靠后、且确定在 IIFE 内、所有变量已初始化之后
  const anchor = 'setInterval(function () { pollLastTurn(); pollWaitState() }, 1000)'
  const idx = out.indexOf(anchor)
  if (idx < 0) return { ok: false, reason: '找不到注入锚点' }
  out = out.slice(0, idx) + SNIPPET + '\n' + out.slice(idx)

  writeFileSync(file, out)
  return { ok: true, already: false, file, backup }
}

if (process.argv[1] && process.argv[1].endsWith('patch-whale-widget.mjs')) {
  console.log(JSON.stringify(patchWidget()))
}
