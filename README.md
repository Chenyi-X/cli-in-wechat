# cli-in-wechat

在微信中运行主流 AI 编程 CLI 工具 —— 通过微信 ClawBot 官方 iLink Bot API 实现。

**支持的工具：** Claude Code / Codex CLI / Gemini CLI / Kimi Code / OpenCode / **pi**

> 本仓库是 [sgaofen/cli-in-wechat](https://github.com/sgaofen/cli-in-wechat) 的 fork
> （[Chenyi-X/cli-in-wechat](https://github.com/Chenyi-X/cli-in-wechat)），在上游基础上增加
> pi 适配器与 pi 专属功能：`/mode full`（工具集交给 pi settings，含 codemode 扩展）、
> `/history` 正文回看、`/models` 编号选择与 `/models update` 目录同步、
> `/summarizer` Activity 摘要页。命令表见下方完整列表。

## 它是什么

一个运行在你电脑上的桥接服务。微信是遥控器，电脑是执行端。

```
微信 ClawBot (手机)
    ↕  iLink Bot API — 微信官方消息通道 (不封号)
桥接服务 (你的电脑)
    ↕  spawn / Agent SDK
claude -p / codex exec / gemini -p / kimi -p / opencode run / pi (SDK)
```

## 功能

- **6 大 CLI 工具**（含 pi），通过 `@` 前缀随时切换
- **最高权限默认开启**
- **AskUserQuestion**：Claude Code 的交互式提问转发到微信（Agent SDK）
- **会话续接**：连续对话自动保持上下文
- **`/resume`**：浏览所有历史会话，选编号恢复（类似终端的 `/resume`）
- **跨通道漫游**：`/session set <id>` 从终端接续同一会话
- **工具接力**：`>>` 传递上条结果，`@tool1>tool2` 链式调用
- **40+ `/` 命令**覆盖所有 CLI 核心 flag
- **微信引用消息智能路由**：回复哪条消息就由哪个工具接手

## 快速部署

**不想读文档？把下面这段直接发给你的 agent：**

```text
把 https://github.com/Chenyi-X/cli-in-wechat clone 到本地任意目录，执行 npm install，
再 npm start，按仓库 README 验证到最后一行“桥接服务已启动”。微信扫码和 CLI 账号
登录两步留给我，做到启动成功就停。
```

全程只有两件事必须人来做：**微信扫码**、**CLI 账号登录**。其余步骤按
「命令 → 预期输出 → 不对怎么办」列出，每步可自查。

### 第 1 步：检查前置

- `node -v` ≥ 18
- 微信已启用 ClawBot 插件：我 → 设置 → 插件
- 至少一个 CLI 工具（装哪个都行，bridge 启动时自动检测已安装的）：

```bash
npm install -g @anthropic-ai/claude-code   # Claude Code
npm install -g @openai/codex                # Codex CLI
npm install -g @google/gemini-cli           # Gemini CLI
npm install -g @moonshot-ai/kimi-code       # Kimi Code (或 curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash)
brew install opencode-ai/tap/opencode       # OpenCode
npm install -g @earendil-works/pi-coding-agent   # pi
```

### 第 2 步：获取代码并构建

```bash
git clone https://github.com/Chenyi-X/cli-in-wechat.git
cd cli-in-wechat
npm install        # prepare 钩子会自动执行 tsc 构建，产出 dist/
```

- 预期：结束时无 `npm error`，仓库根目录出现 `dist/`
- 不对：卡在 `tsc` 报错 → 重跑一次 `npm install`；仍失败把报错原文贴出来

### 第 3 步：启动

```bash
npm start          # 运行构建产物 dist/index.js
# 或 npm run dev / npm run dev:debug（tsx 直跑源码，无需先构建）
```

- 预期：日志逐行出现 `[ok] 名称`（检测到的工具），最后一行 `桥接服务已启动`
- 不对：全是 ` [--] 名称 未安装` → 回第 1 步至少装一个 CLI 工具，重启
- 不对：输出 `需要登录微信 ClawBot...` 并打印二维码 → **这就是 agent 的终点**，
  把终端留给用户扫码，不要反复重启
- 已登录过则直接显示 `使用已保存的登录凭据`，凭据在 `~/.wx-ai-bridge/credentials.json`

### 第 4 步：人来收尾

1. 微信扫第 3 步的二维码（ClawBot 插件：我 → 设置 → 插件）
2. CLI 账号登录各跑一次：`claude` / `codex` / `gemini` / `kimi login` / `pi`
   （首次启动按引导登录）；OpenCode 设 `ANTHROPIC_API_KEY` 等环境变量
3. 手机微信给 Bot 发 `@claude 你好`（换成实际装的工具名，如 `@pi 你好`），
   收到回复即部署完成

### 失败速查

| 现象 | 处理 |
|---|---|
| 启动即 `ECONNRESET` / `fetch failed` | 见下方「网络与代理」：`HTTPS_PROXY` + `npm i undici` |
| 终端里改了代码，行为没变 | `npm run build` 后重启进程，见「改代码后生效」 |
| 一段时间后要求重新扫码 | token 过期会自动重新出码，扫一次即可，不用重装 |

### 配置

`~/.wx-ai-bridge/config.json`（首次运行自动生成，无配置也能跑）：

```jsonc
{
  "defaultTool": "claude",
  "workDir": "C:\\path\\to\\project",
  "cliTimeout": 3600000,
  "allowedUsers": [],        // 留空时仅允许当前扫码登录用户
  "allowAllUsers": false,    // 仅在明确需要公开访问时设为 true
  "tools": {
    "claude": { "args": ["--max-turns", "50"] }
  }
}
```

> **安全：默认只允许当前扫码登录用户。** 如需增加管理员，填写 `allowedUsers`；
> 只有显式设置 `allowAllUsers: true` 才会让任意好友以完整权限运行 CLI。

### 改代码后生效

改了 `src/` 必须 `npm run build` 然后重启进程——Node 把 `dist/` 读进内存，不重启跑的还是旧代码。

## 使用方法

### 发消息

| 输入 | 行为 |
|---|---|
| 直接打字 | 发给上次使用的工具 |
| `@claude 写排序算法` | Claude Code |
| `@codex fix the bug` | Codex CLI |
| `@gemini 解释代码` | Gemini CLI |
| `@kimi 重构模块` | Kimi Code |
| `@opencode 分析项目` | OpenCode |

切换后后续消息默认发给该工具。

### 工具接力

```
@claude 分析这个项目的架构
>> @codex 根据分析修复代码        ← Claude 输出作为 Codex 上下文
>> 继续优化                       ← 继续用 Codex
@claude>codex 先分析再修复        ← 链式调用
```

### 恢复历史会话

```
/resume                          ← 列出所有历史会话 + 摘要
/resume 3                        ← 恢复第 3 个
/session set <uuid>              ← 从终端接续会话
```

### AskUserQuestion

Claude Code 需要你做选择时，问题自动转发到微信：

```
你发: @claude 帮我新建项目

微信收到:
  Claude Code 需要你的回答:
  ❓ What language?
    1. Python
    2. TypeScript
    3. Rust

你回复: 2
→ Claude 继续执行
```

## 完整命令列表

### 设置

| 命令 | 作用 | 工具 |
|---|---|---|
| `/status` | 查看所有配置 | 通用 |
| `/models` | 列出当前工具的模型；pi 带编号与 ✨ 当前标记 | 所有 |
| `/models update` | 联网同步模型目录后重新列出（pi） | pi |
| `/model [编号\|名]` | 选模型；不带参数显示当前，`default` 回默认 | 所有 |
| `/mode <auto\|safe\|plan\|full>` | 权限模式（full=pi 专属：工具交给 pi 设置） | 所有 |
| `/effort <low\|med\|high\|xhigh\|max>` | 思考深度 | Claude |
| `/turns <数>` | 最大轮次 | Claude |
| `/budget <$>` | API 预算 | Claude |
| `/dir <路径>` | 工作目录 | 通用 |
| `/system <提示>` | 系统提示 | Claude |
| `/tools <列表>` | 允许工具 | Claude |
| `/notool <列表>` | 禁用工具 | Claude |
| `/verbose` | 已弃用（Kimi 新版无 `--verbose`） | — |
| `/bare` | 跳过配置加载 | Claude |
| `/adddir <路径>` | 额外目录 | Claude/Codex |
| `/name <名>` | 会话命名 | Claude |
| `/sandbox <ro\|write\|full>` | 沙箱 | Codex |
| `/search` | web 搜索 | Codex |
| `/ephemeral` | 临时模式 | Codex |
| `/profile <名>` | 配置 | Codex |
| `/thinking` | 已弃用（Kimi 新版无 `--thinking`） | — |
| `/approval <模式>` | 审批模式 | Gemini |
| `/include <目录>` | 上下文目录 | Gemini |
| `/ext <名>` | Extensions | Gemini |
| `/thoughts` | 显示 AI 思考内容 | 通用 |
| `/msgmode <verbose\|normal\|compact\|default>` | 消息详细度 | 通用 |
| `/summarizer` | 查看活动摘要服务配置（默认 `opencode-go\|deepseek-v4.1-flash`，凭据取自 pi） | 通用 |
| `/summarizer <endpoint>\|<model>\|<key>` | 写入摘要服务凭据；也可写 pi provider 名并省 key：`/summarizer opencode-go\|deepseek-v4.1-flash` | 通用 |
| `/summarizer off` / `on` | 关闭 / 重新开启摘要服务 | 通用 |
| `/summarizer style [名\|一句话]` | 摘要文风；预设 `plain` `detailed` `terse` `retro` `report` `diary` `story`，也可直接写要求；`default` 复位 | 通用 |

`verbose` 模式会合并连续的工具调用与结果，从每批第一条工具事件起最多缓存 5 秒后发送 Activity。正文、已开启显示的思考内容到达，或任务完成时，会提前发送当前批次。实际到达时间受发送队列和接口限流影响。

`normal` 模式下 Activity 超过一页（12 行 / 1400 字）时，会调一次独立 LLM 把这段执行写成摘要，作为一条消息发出；超时 60 秒或报错则退回 `Activity (i/n)` 分块，并提示一次。文风分七档：`plain`（平实叙述）、`detailed`（写全文件名与工具原名）、`terse`（电报体）、`retro`（复盘）、`report`（结论先行）、`diary`（值班日志）、`story`（叙事），或自由文本。

### 操作

| 命令 | 作用 |
|---|---|
| `/diff` | 查看 git 差异 |
| `/commit` | 创建 git 提交 |
| `/review` | 代码审查 |
| `/plan [描述]` | 规划 / 切 plan 模式 |
| `/init` | 创建项目配置文件 |
| `/files` | 目录结构 |
| `/compact` | 压缩上下文 |
| `/stats` | 使用统计（`/cost`、`/usage` 同义） |
| `/context` | 会话 token 统计（pi） |
| `/send <文件路径>` | 发送本地文件到微信 |

### 会话

| 命令 | 作用 |
|---|---|
| `/new` | 新会话 |
| `/clear` | 清除所有 |
| `/cancel` | 取消任务 |
| `/history` | 回看 pi 最近 5 条回复正文，`/history more` 继续往前翻 |
| `/fork` | 分支会话 |
| `/resume` | 浏览历史会话，选编号恢复 |
| `/resume <编号\|uuid>` | 恢复指定会话 |
| `/session` | 查看当前会话 ID（`/continue` 同义） |
| `/session set <id>` | 跨通道漫游 |

### 快捷

| 命令 | 等效 |
|---|---|
| `/yolo` | mode=auto + effort=max |
| `/fast` | effort=low |
| `/reset` | 重置所有设置 |
| `/cc` `/cx` `/gm` `/km` `/oc` | 快速切工具 |

## 权限模式

| 模式 | Claude | Codex | Gemini | Kimi | OpenCode |
|---|---|---|---|---|---|
| `auto` | `--dangerously-skip-permissions` | `--yolo` | `--approval-mode yolo` | `-p`（自带 auto） | `--auto` |
| `safe` | 默认权限 | `--sandbox workspace-write` | `--approval-mode default` | `-p` 恒 auto | — |
| `plan` | `--permission-mode plan` | `--sandbox read-only` | `--approval-mode plan` | — | — |
| `full` | 等同 `auto` | 等同 `auto` | 等同 `auto` | `-p` 恒 auto | 等同 `auto` |

> `full`：pi 专属档——不传工具白名单/排除项，工具集由 pi 自身 settings 决定（`defaultTools` + 全部扩展/自定义工具）。bridge 建会话时注册 pi 的 codemode 扩展并用 `defaultTools: ["+codemode"]` 激活。其他工具收到 `full` 时静默按 `auto` 处理。
> Kimi 非交互模式（`-p`）永远是 auto 权限，`--prompt` 不能与 `--yolo/--auto/--plan` 同用，故 `/mode` 对 Kimi 无效。

## 网络与代理（故障排查）

所有对微信接口的请求都带 **超时 + 指数退避抖动重试 + 可读诊断**。瞬时网络抖动
（如 `read ECONNRESET`、`fetch failed`）会被自动重试吞掉，不再像以前那样启动即崩
（[issue #18](https://github.com/sgaofen/cli-in-wechat/issues/18)）。

- **代理**：Node 的全局 `fetch` 默认不读代理环境变量。若你需要走代理访问微信，
  设置 `HTTPS_PROXY`（或 `HTTP_PROXY` / `ALL_PROXY`）并安装可选依赖 `undici`：

  ```bash
  npm i undici                 # 启用代理支持（可选依赖）
  export HTTPS_PROXY=http://127.0.0.1:7890
  npm run dev
  ```

- **仍然 `ECONNRESET` / `fetch failed`**：确认本机可访问 `ilinkai.weixin.qq.com`；
  尝试关闭/更换代理或 VPN；用 `npm run dev:debug` 查看带诊断的日志。
- **会话过期自动重登**：token 失效（errcode -14/-13）时会自动重新出示 QR 码重登，
  而不是直接退出。

## 架构

```
src/
├── index.ts              # 入口
├── config.ts             # 配置 (~/.wx-ai-bridge/config.json)
├── cli/
│   └── send.ts           # wcli send：发送本地文件到微信
├── ilink/                # 微信 iLink Bot API
│   ├── auth.ts           # QR 扫码登录
│   ├── client.ts         # 长轮询 + 发消息 + typing
│   ├── outbox.ts         # 发送队列（存活性与重试）
│   ├── delivery-planner.ts / send-result.ts / text-chunk.ts / quota.ts / diagnostics.ts
│   └── types.ts          # 协议类型
├── adapters/             # CLI 工具适配器
│   ├── base.ts           # 接口 + 共享 helpers (spawnCli: 绕 .cmd shim 直连 node/exe, argv 逐字)
│   ├── claude.ts         # Agent SDK + CLI 降级
│   ├── codex.ts          # codex exec + stdin 传参
│   ├── gemini.ts         # gemini + stdin 传参 (-o json)
│   ├── kimi.ts           # kimi -p (argv 传参, spawnCli 防 cmd.exe 损坏) + --continue 续会话
│   ├── opencode-sdk.ts / opencode.ts / opencode-jsonl.ts   # OpenCode SDK 优先，CLI 回退
│   ├── pi-sdk.ts         # pi SDK 适配器（模型/用量/正文回看/full 档）
│   └── registry.ts       # 自动检测已安装工具
├── bridge/               # 桥接逻辑
│   ├── session.ts        # 会话持久化 (原子写)
│   ├── formatter.ts      # 响应格式化
│   └── router.ts         # @ 路由 + / 命令 + >> 接力 + 链式调用 + AskUserQuestion 微信转发
├── summarizer/           # Activity 超页时的独立 LLM 摘要
│   ├── activity-summary.ts
│   └── credentials.ts    # 凭据解析（配置 / pi auth.json）
└── utils/
    ├── http.ts           # 带超时/重试/代理的 fetch (issue #18)
    ├── media.ts          # 媒体下载 + AES 解密 + 文件名净化
    ├── crypto.ts         # AES-ECB / 签名工具
    ├── secret-scrub.ts   # 日志脱敏
    ├── single-instance.ts
    └── logger.ts         # 分级日志
```

## 微信 iLink Bot API

微信 2026 年 3 月推出的 ClawBot 插件官方 API：

- 域名：`ilinkai.weixin.qq.com`（腾讯官方）
- 认证：QR 扫码 → Bearer token
- 收消息：HTTP 长轮询 (35s)
- 发消息：POST + context_token
- **官方通道，不封号**

## License

MIT
