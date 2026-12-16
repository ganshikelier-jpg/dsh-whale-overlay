# WorkBuddy → 鲸鱼挂件 状态桥

把 WorkBuddy 的「等待授权 / 任务完成 / 本轮消耗」喂给 DSH 的鲸鱼挂件，
挂件用它**原生**的等待泡、任务结束音、消耗泡来提示 —— `dsh-whale-widget` 插件和
`whale-widget.js` 一行都没改。

## 它是怎么工作的

```
WorkBuddy hooks ──stdin JSON──▶ wb-whale-bridge.mjs
                                     │ 写
                                     ▼
              %APPDATA%\@deepseek-ai\dsh-desktop\whale-overlay\wb-state.json
                                     │ 读（1s）
                                     ▼
        浮窗外壳页 shell.html（fetch 拦截器）
                                     │ 合并进
                                     ▼
        /dsh-whale/wait.json  +  /dsh-whale/last-turn.json
                                     │
                                     ▼
        鲸鱼挂件原生气泡 / 音效（它以为收到了 DSH 宿主事件）
```

关键点：挂件每秒轮询那两个接口，`pending` 出现就弹常驻等待泡 + 授权音，
`seq` 变大就响任务结束音（`amount` 非空时再弹消耗泡）。我们在外壳页包了一层
`fetch`，把 WorkBuddy 的状态合并进响应，于是完全复用了挂件自己的渲染与去重。

## 装上（3 步）

1. **hooks**：把下面这段合并进 `~/.workbuddy/settings.json`（已装好的机器可以跳过）：

```json
{
  "hooks": {
    "PermissionRequest": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": "node \"<项目>\bridge\wb-whale-bridge.mjs\" PermissionRequest", "timeout": 10 }] }],
    "Notification":      [{ "matcher": ".*", "hooks": [{ "type": "command", "command": "node \"<项目>\bridge\wb-whale-bridge.mjs\" Notification", "timeout": 10 }] }],
    "PostToolUse":       [{ "matcher": ".*", "hooks": [{ "type": "command", "command": "node \"<项目>\bridge\wb-whale-bridge.mjs\" PostToolUse", "timeout": 10 }] }],
    "PostToolUseFailure":[{ "matcher": ".*", "hooks": [{ "type": "command", "command": "node \"<项目>\bridge\wb-whale-bridge.mjs\" PostToolUseFailure", "timeout": 10 }] }],
    "UserPromptSubmit":  [{ "matcher": ".*", "hooks": [{ "type": "command", "command": "node \"<项目>\bridge\wb-whale-bridge.mjs\" UserPromptSubmit", "timeout": 10 }] }],
    "Stop":              [{ "matcher": ".*", "hooks": [{ "type": "command", "command": "node \"<项目>\bridge\wb-whale-bridge.mjs\" Stop", "timeout": 10 }] }]
  }
}
```

2. **补丁**：`node --experimental-vm-modules tools/patch.mjs reinstall`（需先完全退出 DSH）。
   这一步会给 `app.asar` 加一条只读路由 `dsh-app://app/__wb/state.json`，并更新外壳页。

3. **配置单价**（可选）：`%APPDATA%\@deepseek-ai\dsh-desktop\whale-overlay\wb-bridge.json`

```json
{
  "enabled": true,
  "label": "WorkBuddy",
  "idlePrompt": false,
  "pendingTtlMs": 1200000,
  "price": { "inputPerMTok": 0, "cacheReadPerMTok": 0, "outputPerMTok": 0 },
  "minTurnMs": 0
}
```

| 字段 | 说明 |
|---|---|
| `enabled` | 总开关，false = 桥不写任何状态 |
| `label` | 等待泡里的会话名前缀，显示为 `<label> · <工作目录名>` |
| `idlePrompt` | 把 `Notification.idle_prompt`（空闲等回复）也算等待；默认关，噪音大 |
| `pendingTtlMs` | 等待状态最长存活，hook 漏事件时靠它自愈 |
| `useCredits` | 优先用 WorkBuddy 自己算好的「积分」（默认开）。关掉或读不到时，按下面的单价换算 |
| `creditDelayMs` | Stop 之后等多久再读积分表（默认 600ms，等它落库） |
| `price.*` | 每百万 token 的**空闲时段**单价（默认 = DeepSeek V4.1-Flash 官方价，元） |
| `peakMultiplier` | 高峰时段倍率（官方 2 倍） |
| `peakWindows` | 高峰时段（北京时间，周一至周五），默认 `9-12`、`14-18` |
| `minTurnMs` | 短于这个时长的回合不提醒（0 = 每轮都提醒） |

### 免费模型：按 V4.1-Flash 价换算成「等价积分」

免费模型（或任何 `credit_json` 为 null 的会话）WorkBuddy 不给积分，这时桥会用本轮真实 token
按 DeepSeek-V4.1-Flash 的价格折算成人民币（≈ 积分，1:1）：

| 每百万 token | 空闲时段 | 高峰时段 |
|---|---|---|
| 输入·缓存命中 | ¥0.02 | ¥0.04 |
| 输入·缓存未命中 | ¥1 | ¥2 |
| 输出 | ¥4 | ¥8 |

高峰 = 北京时间周一至周五 9:00–12:00、14:00–18:00（不判法定节假日）。`lastTurn.creditSource`
会写 `account`（WorkBuddy 记的）或 `estimated`（折算的），便于排查。

### 积分从哪来

WorkBuddy 每轮结束后会把「本轮积分」写进本地库：

```
~/.workbuddy/workbuddy.db → 表 session_usage → 字段 credit_json
{"<conversationRequestId>": 8.16, "<另一个>": 1.07, …}
```

key 是本轮最后一次模型调用的 `conversationRequestId`（在 transcript 的 `providerData` 里），
桥用 `node:sqlite` 只读打开、按 key 精确取值 —— 所以拿到的就是你在消息末尾看到的那个数字。
实测「积分」与人民币基本 1:1（拿 token 按公开价反算，误差在几分钱内），
所以挂件按 `¥ x.xx` 显示时数值是对的，只是单位写的是人民币符号。

### 消耗泡上的「来源」那一行

如果你的「每轮消耗」模板里有一行占位文字（例如 `新内容`，或写成 `{client}`），
外壳页会在**渲染后**把它替换成这一轮的真实来源：

| 来源 | 显示 |
|---|---|
| DSH 自己的一轮 | `大肥鱼` |
| WorkBuddy 国内版 | `WB CN` |
| WorkBuddy 国际版（`source` 里带 `-ai`） | `WB AI` |

实现：壳页观察 `.dshwv-trow` 的文本，发现 `{client}` 或 `新内容` 就换掉（40ms 合批）。
所以模板里那行不用写死任何客户端名 —— 想改文案，写成 `{client}` 最直观。

## 国内版 / 国际版同时支持

两个客户端的数据目录完全独立，桥用 hook payload 里的 `transcript_path` 判断这一轮属于谁：

| | 国内版 | 国际版（WorkBuddy AI） |
|---|---|---|
| 数据目录 | `~/.workbuddy` | `~/.workbuddy-ai` |
| hooks 写在哪 | `~/.workbuddy/settings.json` | `~/.workbuddy-ai/settings.json` |
| 积分库 | `workbuddy.db` | 同名同表，独立一份 |
| 会话名前缀 | `WorkBuddy · 目录名` | `WorkBuddy AI · 目录名` |
| 消耗泡来源行 | `WB CN` | `WB AI` |

两套 hooks 指向同一个 `wb-whale-bridge.mjs`，互不干扰；两个应用同时开着也没问题（挂件只显示最新一条）。
国际版读不到积分时（它的 `credit_json` 经常是 null）会自动退回按 token 估算。

## 三张余额卡（点挂件循环 / 点气泡看名言）

`~/.dsh/.dshw-bubble.json` 的队列是 4 项：`[DSH 余额, WB CN, WB AI, 名言]`。

| 操作 | 结果 |
|---|---|
| **点鲸鱼** | DSH → WB CN → WB AI → DSH 循环（**不会**进名言） |
| **点气泡** | 不管当前是哪张卡，直接跳到名言 |
| **名言状态下再点气泡** | 收起泡泡（不会换下一条名言），下次点鲸鱼从 DSH 卡重开 |

第 1 项是**出厂原版余额卡**：`work/gen-bubble-config.mjs` 直接从 `whale-widget.js` 的
`BUBBLE_DEFAULT_ITEMS[0].modules` 抄模块（余额 / 今日已用 / 峰谷徽标 / 倒计时）。
不要写成 `{ kind: 'normal' }` —— 那样会走旧的 `bubbleRenderDefault`，只剩「标题 + 金额 + 本地估算」三行，
和原来那张卡不是同一个东西。

WB 两张卡的「累计消耗」数字用浅红 `#f0756e`，标题/小字仍是蓝。

这两个语义靠 `tools/patch-whale-widget.mjs` 给挂件注入两个钩子实现
（`window.__wbNavTap` / `__wbNavPop`，直接设 `bubbleSeqIdx`）——
外壳页只能合成点击"猜步数"，而挂件换卡是异步渲染，连点会被后一次覆盖，实测不稳。
钩子在 `install` / `reinstall` 时自动重打（插件升级覆盖 `whale-widget.js` 后重跑一次即可）。

WB 两张卡的占位由外壳页填：

| 占位 | 含义 |
|---|---|
| `{wbc_total}` / `{wba_total}` | 累计消耗积分 = 积分表真实记录 + 免费模型按 V4.1-Flash 价折算 |
| `{clock}` | 当前北京时间 `HH:MM` |

**注意**：这里显示的是「累计消耗」，不是账户剩余额度 —— 后者只有服务端有，本地拿不到
（`AccountPanel` 是实时拉的，不落盘）。如果之后用挂件自己的「泡泡内容编辑器」改队列，这三张卡会被覆盖。

## 已知边界

- **金额 = WorkBuddy 的积分**：直接读 `session_usage.credit_json`，与消息末尾显示的数字一致；
  挂件默认框写的是 `¥`，实测积分与人民币基本 1:1，所以数值可信，单位只是符号。
  想显示成别的货币，用挂件自己的「泡泡框编辑器」改消耗框文案即可（会影响 DSH 自己的消耗泡）。
- **挂件的「用量/账本」面板不会有 WorkBuddy 的账**：那属于插件自己的账本，本桥只驱动提醒。
- **这是「伪装」**：挂件若改了 `wait.json` / `last-turn.json` 的字段或轮询地址，桥会失效
  （症状：桥状态一直在更新，但鲸鱼没反应）。排查时先看 `wb-state.json` 有没有在变。
- **单槽位**：挂件只认最新一条挂起，多任务并发时后到的覆盖先到的（与 DSH 自身语义一致）。
- **hook 路径写死在 settings.json**：项目目录改名/搬走要同步改 hooks。
