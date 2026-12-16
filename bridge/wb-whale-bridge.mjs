/**
 * WorkBuddy → 鲸鱼挂件 桥接（hooks 入口）
 *
 * 由 ~/.workbuddy/settings.json 的 hooks 调用，每次事件一个短命进程：
 *   PermissionRequest / Notification(permission_prompt) → 写「等待授权」
 *   PostToolUse / PostToolUseFailure / UserPromptSubmit  → 清「等待授权」
 *   Stop                                                → 写「本轮完成 + 消耗」
 *
 * 只做两件事：读 transcript 算本轮用量；把状态原子写进
 *   %APPDATA%\@deepseek-ai\dsh-desktop\whale-overlay\wb-state.json
 * 浮窗外壳页会读这个文件，并在 fetch 层合并进挂件自己的 wait.json / last-turn.json。
 *
 * 约定：永远 exit 0、不向 stdout 写任何东西（stdout 会被 WorkBuddy 当成 hook 的控制输出解析）。
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'

const require = createRequire(import.meta.url)

const OVERLAY_DIR = process.env.WB_WHALE_DIR || join(process.env.APPDATA || '', '@deepseek-ai', 'dsh-desktop', 'whale-overlay')
const STATE_FILE = join(OVERLAY_DIR, 'wb-state.json')
const CONFIG_FILE = join(OVERLAY_DIR, 'wb-bridge.json')
const LOCK_FILE = join(OVERLAY_DIR, 'wb-bridge.lock')

const DEFAULT_CONFIG = {
  // 总开关：false 时桥接不写任何状态（挂件完全不受影响）
  enabled: true,
  // 会话名前缀，挂件等待泡里显示成 "<前缀> · <目录名>"
  label: 'WorkBuddy',
  // 国际版（WorkBuddy AI）的前缀；数据目录也是独立的
  labelIntl: 'WorkBuddy AI',
  // 「空闲等待回复」也当成等待提醒（Notification.idle_prompt）。默认关：噪音大
  idlePrompt: false,
  // 等待状态最长存活（毫秒）。hook 漏事件时靠它自愈
  pendingTtlMs: 20 * 60 * 1000,
  // 单价（元 / 百万 token）——下面是 DeepSeek-V4.1-Flash（deepseek-flash）**空闲时段**的官方价，
  // 高峰时段按 peakMultiplier 翻倍。只在「拿不到积分」时才用它换算（免费模型就是这种情况）。
  price: { inputPerMTok: 1, cacheReadPerMTok: 0.02, outputPerMTok: 4 },
  // 高峰时段倍率。官方：北京时间周一至周五 9:00-12:00、14:00-18:00 为高峰（法定节假日除外，这里不判节假日）
  peakMultiplier: 2,
  peakWindows: [[9, 12], [14, 18]],
  // 北京时间相对 UTC 的偏移（用于判断高峰）
  beijingOffsetHours: 8,
  // 优先用 WorkBuddy 自己的「积分」（workbuddy.db 的 session_usage.credit_json）
  useCredits: true,
  // Stop 之后等多久再读积分表（毫秒，等它落库）
  creditDelayMs: 600,
  // 少于这个时长的回合不提醒（毫秒，0 = 每轮都提醒）
  minTurnMs: 0
}

/**
 * 两个客户端各有一套 home（国内版 ~/.workbuddy，国际版 ~/.workbuddy-ai），
 * 库、transcript、设置全部独立。用 hook payload 里的 transcript_path 判断这轮属于谁；
 * 路径认不出来时按国内版处理。
 */
function resolveHome(payload, cfg) {
  const profile = process.env.USERPROFILE || ''
  const intlHome = join(profile, '.workbuddy-ai')
  const cnHome = join(profile, '.workbuddy')
  const tp = String((payload && payload.transcript_path) || '').replace(/\\/g, '/').toLowerCase()
  const isIntl = tp.indexOf('/.workbuddy-ai/') >= 0
  return isIntl
    ? { dir: intlHome, source: 'workbuddy-ai', label: String(cfg.labelIntl || 'WorkBuddy AI') }
    : { dir: cnHome, source: 'workbuddy', label: String(cfg.label || 'WorkBuddy') }
}

function readJson(file) {
  try {
    if (!existsSync(file)) return null
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (err) {
    return null
  }
}

function config() {
  const raw = readJson(CONFIG_FILE)
  const merged = { ...DEFAULT_CONFIG, ...(raw || {}) }
  merged.price = { ...DEFAULT_CONFIG.price, ...((raw && raw.price) || {}) }
  return merged
}

function ensureDir() {
  try { mkdirSync(OVERLAY_DIR, { recursive: true }) } catch (err) {}
}

/** 读-改-写：多个 hook 进程可能并发，用锁文件串行化（拿不到锁就跳过写，下个事件会补） */
function updateState(mutate, source) {
  ensureDir()
  let fd = null
  try {
    fd = openSync(LOCK_FILE, 'wx')
  } catch (err) {
    return false
  }
  try {
    const prev = readJson(STATE_FILE) || { pending: null, lastTurn: null }
    const next = mutate({ pending: null, lastTurn: null, ...prev }) || prev
    next.updatedAt = Date.now()
    next.source = source || 'workbuddy'
    const tmp = STATE_FILE + '.tmp'
    writeFileSync(tmp, JSON.stringify(next))
    renameSync(tmp, STATE_FILE)
    return true
  } catch (err) {
    return false
  } finally {
    try { closeSync(fd) } catch (err) {}
    try { unlinkSync(LOCK_FILE) } catch (err) {}
  }
}

/** 兜底清锁（正常路径在 updateState 的 finally 里已经删掉） */
function releaseLock() {
  try { unlinkSync(LOCK_FILE) } catch (err) {}
}

function sessionNameOf(payload, label) {
  let base = ''
  try { base = basename(String(payload.cwd || '')) } catch (err) {}
  if (!base) {
    try { base = basename(String(payload.transcript_path || '').replace(/\.jsonl$/, '')) } catch (err) {}
  }
  return (label ? label + ' · ' : '') + (base || '当前任务')
}

/** 从 transcript 里累加「最近一条用户消息之后」的所有模型调用用量 */
function turnUsage(transcriptPath) {
  const empty = { input: 0, output: 0, total: 0, cacheRead: 0, calls: 0 }
  try {
    if (!transcriptPath || !existsSync(transcriptPath)) return empty
    const size = statSync(transcriptPath).size
    if (size > 64 * 1024 * 1024) return empty
    const text = readFileSync(transcriptPath, 'utf8')
    const lines = text.split('\n')
    let start = 0
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (!line || line.indexOf('"type":"message"') < 0) continue
      try {
        const row = JSON.parse(line)
        if (row && row.type === 'message' && row.role === 'user') { start = i + 1; break }
      } catch (err) {}
    }
    const sum = { ...empty }
    for (let i = start; i < lines.length; i++) {
      const line = lines[i]
      if (!line || line.indexOf('"usage"') < 0) continue
      try {
        const row = JSON.parse(line)
        const usage = row && row.message && row.message.usage
        if (!usage) continue
        sum.input += Number(usage.input_tokens) || 0
        sum.output += Number(usage.output_tokens) || 0
        sum.total += Number(usage.total_tokens) || 0
        sum.cacheRead += Number(usage.cache_read_input_tokens) || 0
        sum.calls += 1
      } catch (err) {}
    }
    if (!sum.total) sum.total = sum.input + sum.output
    return sum
  } catch (err) {
    return empty
  }
}

/** 现在是否落在高峰时段（北京时间，工作日的两个窗口；不判法定节假日） */
function isPeakNow(cfg) {
  try {
    const offset = Number(cfg.beijingOffsetHours)
    const d = new Date(Date.now() + (Number.isFinite(offset) ? offset : 8) * 3600 * 1000)
    const day = d.getUTCDay()
    if (day === 0 || day === 6) return false
    const hour = d.getUTCHours() + d.getUTCMinutes() / 60
    const windows = Array.isArray(cfg.peakWindows) ? cfg.peakWindows : DEFAULT_CONFIG.peakWindows
    return windows.some((w) => Array.isArray(w) && hour >= Number(w[0]) && hour < Number(w[1]))
  } catch (err) {
    return false
  }
}

/** 按 token 估算金额（元）。价格是空闲时段基价，高峰时整体乘倍率 */
function estimateAmount(usage, price, cfg, atMs) {
  const p = price || {}
  const inP = Number(p.inputPerMTok) || 0
  const cacheP = Number(p.cacheReadPerMTok) || 0
  const outP = Number(p.outputPerMTok) || 0
  if (inP === 0 && cacheP === 0 && outP === 0) return null
  const cached = usage.cacheRead || 0
  const fresh = Math.max(0, (usage.input || 0) - cached)
  let amount = (fresh / 1e6) * inP + (cached / 1e6) * cacheP + ((usage.output || 0) / 1e6) * outP
  const multiplier = isPeakNow(cfg || {}) ? (Number((cfg || {}).peakMultiplier) || 1) : 1
  amount *= multiplier
  if (!Number.isFinite(amount) || amount <= 0) return null
  // 保留 4 位：免费模型一轮可能只有几分钱，2 位会被抹成 0.00
  return Math.round(amount * 1e4) / 1e4
}

/** 本轮最后一次模型调用的 conversationRequestId —— 也是积分表里的 key */
function lastRequestId(transcriptPath) {
  try {
    if (!transcriptPath || !existsSync(transcriptPath)) return ''
    const lines = readFileSync(transcriptPath, 'utf8').split('\n')
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]
      if (!line || line.indexOf('conversationRequestId') < 0) continue
      try {
        const row = JSON.parse(line)
        const id = row && row.providerData && row.providerData.conversationRequestId
        if (id) return String(id)
      } catch (err) {}
    }
  } catch (err) {}
  return ''
}

/**
 * 读 WorkBuddy 的积分表：~/.workbuddy/workbuddy.db 的 session_usage.credit_json
 * 结构是 { conversationRequestId: 积分 }，一个请求一条（实测一轮对话一条）。
 * 这段是"可失败"的：读不到就返回 null，桥退回按 token 估算/只响铃。
 */
function readCredits(sessionId, transcriptPath, homeDir) {
  const reqId = lastRequestId(transcriptPath)
  if (!reqId) return null
  // 国内版、国际版各一个 workbuddy.db；优先用调用方算出来的 home，再兜底另一个
  const profile = process.env.USERPROFILE || ''
  const candidates = [process.env.WB_WORKBUDDY_DB, homeDir && join(homeDir, 'workbuddy.db'),
    join(profile, '.workbuddy', 'workbuddy.db'), join(profile, '.workbuddy-ai', 'workbuddy.db')]
    .filter((p) => p && existsSync(p))
  const seen = new Set()
  for (const dbPath of candidates) {
    if (seen.has(dbPath)) continue
    seen.add(dbPath)
    const found = readCreditFrom(dbPath, sessionId, reqId)
    if (found) return found
  }
  return null
}

function readCreditFrom(dbPath, sessionId, reqId) {
  let db = null
  try {
    const { DatabaseSync } = require('node:sqlite')
    db = new DatabaseSync(dbPath, { readOnly: true })
    let raw = null
    try {
      const row = db.prepare('select credit_json from session_usage where session_id = ?').get(String(sessionId || ''))
      raw = row && row.credit_json
    } catch (err) {}
    if (!raw) {
      try {
        const rows = db.prepare('select credit_json from session_usage').all()
        for (const row of rows) {
          if (row && row.credit_json && String(row.credit_json).indexOf(reqId) >= 0) { raw = row.credit_json; break }
        }
      } catch (err) {}
    }
    if (!raw) return null
    const map = JSON.parse(String(raw))
    const value = map[reqId]
    const credit = Number(value)
    if (!Number.isFinite(credit) || credit <= 0) return null
    return { credit: Math.round(credit * 100) / 100, reqId, at: Date.now(), db: dbPath }
  } catch (err) {
    return null
  } finally {
    try { if (db) db.close() } catch (err) {}
  }
}

/** 同步小睡：Stop 之后积分表可能还差最后几毫秒才落库 */
function sleepMs(ms) {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch (err) {}
}

/** 某个 home 里「累计记录了多少积分」（所有会话的 credit_json 求和） */
function creditTotals(homeDir) {
  const dbPath = join(homeDir, 'workbuddy.db')
  if (!existsSync(dbPath)) return { credits: 0, sessions: 0 }
  let db = null
  try {
    const { DatabaseSync } = require('node:sqlite')
    db = new DatabaseSync(dbPath, { readOnly: true })
    const rows = db.prepare('select credit_json from session_usage').all()
    let total = 0
    let sessions = 0
    for (const row of rows) {
      if (!row || !row.credit_json) continue
      try {
        const map = JSON.parse(String(row.credit_json))
        for (const value of Object.values(map)) {
          const n = Number(value)
          if (Number.isFinite(n) && n > 0) total += n
        }
        sessions++
      } catch (err) {}
    }
    return { credits: Math.round(total * 100) / 100, sessions }
  } catch (err) {
    return { credits: 0, sessions: 0 }
  } finally {
    try { if (db) db.close() } catch (err) {}
  }
}

function pendingId(payload) {
  const raw = payload.call_id || payload.tool_use_id || ''
  if (raw) return 'wb-' + String(raw)
  return 'wb-' + String(payload.session_id || '') + '-' + Date.now()
}

function handle(payload) {
  const cfg = config()
  if (!cfg.enabled) return
  const event = String(payload.hook_event_name || process.argv[2] || '')
  const now = Date.now()

  if (event === 'PermissionRequest') {
    const home = resolveHome(payload, cfg)
    const name = sessionNameOf(payload, home.label)
    updateState((state) => {
      state.pending = {
        kind: 'approval',
        id: pendingId(payload),
        ts: now,
        sessionName: name,
        tool: String(payload.tool_name || ''),
        session: String(payload.session_id || '')
      }
      return state
    }, home.source)
    return
  }

  if (event === 'Notification') {
    const kind = String(payload.notification_type || '')
    const approval = kind === 'permission_prompt'
    const idle = kind === 'idle_prompt'
    if (!approval && !(idle && cfg.idlePrompt === true)) return
    const home = resolveHome(payload, cfg)
    const name = sessionNameOf(payload, home.label)
    updateState((state) => {
      state.pending = {
        kind: approval ? 'approval' : 'question',
        id: pendingId(payload),
        ts: now,
        sessionName: name,
        tool: '',
        session: String(payload.session_id || '')
      }
      return state
    }, home.source)
    return
  }

  if (event === 'PostToolUse' || event === 'PostToolUseFailure' || event === 'UserPromptSubmit') {
    const home = resolveHome(payload, cfg)
    updateState((state) => {
      const p = state.pending
      if (!p) return state
      if (event === 'UserPromptSubmit') { state.pending = null; return state }
      const tool = String(payload.tool_name || '')
      const same = !p.tool || !tool || p.tool === tool
      if (same && p.kind === 'approval') state.pending = null
      return state
    }, home.source)
    return
  }

  if (event === 'Stop') {
    const turnStart = Number(payload.turn_started_at) || 0
    if (cfg.minTurnMs > 0 && turnStart > 0 && now - turnStart < cfg.minTurnMs) return
    const home = resolveHome(payload, cfg)
    if (cfg.useCredits !== false) sleepMs(Math.max(0, Number(cfg.creditDelayMs) || 0))
    const credits = cfg.useCredits === false ? null : readCredits(payload.session_id, payload.transcript_path, home.dir)
    const usage = turnUsage(String(payload.transcript_path || ''))
    // 积分优先（WorkBuddy UI 末尾显示的就是它）；免费模型没有积分 ⇒ 按 token×单价换算成等价积分
    const amount = credits ? credits.credit : estimateAmount(usage, cfg.price, cfg)
    const name = sessionNameOf(payload, home.label)
    // 累计消耗（两张卡用）：积分表里的真实记录 + 免费模型按单价折算的累计值
    const profile = process.env.USERPROFILE || ''
    const summary = {
      cn: creditTotals(join(profile, '.workbuddy')),
      ai: creditTotals(join(profile, '.workbuddy-ai')),
      at: now
    }
    const estimateKey = home.source === 'workbuddy-ai' ? 'ai' : 'cn'
    updateState((state) => {
      state.pending = null
      state.summary = summary
      if (!credits && amount != null) {
        const est = state.estimate && typeof state.estimate === 'object' ? state.estimate : {}
        est[estimateKey] = Math.round(((Number(est[estimateKey]) || 0) + amount) * 100) / 100
        state.estimate = est
      }
      state.lastTurn = {
        seq: now,
        turn: usage.calls,
        tokens: usage.total,
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        credits: credits ? credits.credit : null,
        amount: amount,
        // account = WorkBuddy 自己记的积分；estimated = 免费模型按 V4.1-Flash 价换算的等价积分
        creditSource: credits ? 'account' : (amount === null ? 'none' : 'estimated'),
        model: String(payload.model || ''),
        sessionName: name,
        ts: now,
        at: new Date(now).toISOString()
      }
      return state
    }, home.source)
    return
  }
}

let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { raw += chunk })
process.stdin.on('end', () => {
  try {
    const payload = raw ? JSON.parse(raw) : {}
    handle(payload)
  } catch (err) {}
  releaseLock()
  process.exit(0)
})
// hook 不允许卡住 WorkBuddy：1.5s 内没读完 stdin 也走人
setTimeout(() => { try { releaseLock() } catch (err) {}; process.exit(0) }, 1500)
