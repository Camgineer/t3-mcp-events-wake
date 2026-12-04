<img src="assets/icon.svg" width="64" height="64" alt="">

# t3-mcp-events-wake

[English](README.md) | **简体中文**

一个默认只读的异步唤醒桥：将 **T3 Code MCP Events** 转换为唤醒通知。Cloudflare Workers 的 `/setup` 与 Node CLI 都支持 **ntfy.sh、Discord、Slack、飞书 / Lark、Telegram**，以及 **Grok Bot Routines、Cursor Automations 和任何 Bearer JSON Webhook**。Node 侧通过 `WEBHOOK_KIND`（`bearer` | `ntfy` | `discord` | `slack` | `feishu` | `telegram`）和 `WEBHOOK_CHAT_ID` 选择渠道。

- **Node CLI / Docker / systemd / launchd**：通过 `events/poll` 持续轮询，渠道与 `/setup` 的 6 种预设相同。
- **Cloudflare Workers（免费版即可运行，内置 Durable Object SQLite）**：优先协商 **SEP-3415 `events/subscribe`**（Standard Webhooks 实时推送、零轮询）；当服务端仅支持轮询时自动回退到 `events/poll`。
- **v0.4 可选 `/mcp` 代理模式**：默认关闭（`ENABLE_MCP_PROXY=false`），开启后可作为统一 MCP 入口自动绑定线程并拦截指定高危工具。
- **v0.6.1 内置 `/setup` 网页向导**：点击 **Deploy to Cloudflare** 时**不填任何 Secret、不填任何环境变量**。第一次打开页面时自己创建访问密码，全程在浏览器内完成 T3 连接、通知渠道校验与可选代理配置，**0 终端、0 Node 环境、0 `wrangler`**。
- **v0.7.0 多渠道与双语**：6 种 1-URL / 少字段预设、按浏览器语言切换 **简体中文 / English**、最近事件面板，以及输入自动修正（补 `/mcp`、去掉 `Bearer ` 前缀、把 ntfy 主题名展开成 URL）。
- **v0.8.0**：登录防爆破锁定、`*/25` Cron 双保险续约、多渠道同时推送（最多 16 个额外渠道）、页面上的一键静音、修改密码、失败重发、立即同步，以及子机器人在共享 `/mcp` 上自助登记。Deploy to Cloudflare 仍是零提示：所有 Secret 与环境变量都不要填。
- **v0.9.0**：`/mcp` 成为 **MCP OAuth 2.1** 服务。Grok Bot 与其他 OAuth MCP 客户端只需添加 `https://<worker>.<subdomain>.workers.dev/mcp`，在浏览器里点 **连接 / Connect** 并批准，不必再手填 HTTP `Authorization` 头。每个客户端的令牌可单独吊销。脚本和 CLI 仍使用静态 Bearer。额外渠道也可按项目 ID（如 `proj-alpha`）或标题前缀（如 `[bot-alpha]`）自动路由，不开 `/mcp` 代理也能把多个机器人分开。第 3 步写明了建议拦截的工具。伴侣模板保持只读。
- **v0.9.1**：支持**无密钥预登记**。子机器人调用 `t3_wake_register_channel` 时可以不传 `webhookSecret`（传 `name`、`webhookUrl`、`fanOut: false`，以及可选的 `projectIds` / `titlePrefixes`）。返回 `needsSecret: true` 和 `setupUrl`。OAuth 2.1 仍然让 `/mcp` 连接不需要手填 HTTP 头。Grok Bot 平台的 Secret 沙箱不允许机器人读取自己 Webhook Routine 的加密 Bearer，也不能把该密钥放进外部 MCP 工具参数，所以不能把多机器人 Webhook 说成零粘贴全自动。使用者打开返回的 `https://<worker>.<subdomain>.workers.dev/setup` 一次，在每张预登记卡片的 **待补密钥 / Needs secret** 框里只粘贴 Webhook Secret，再点 **保存并测试 / Save & Test**。密钥保存前，`configured: false` 的渠道会被 `fanOut` 和项目 / 标题自动路由跳过。再次不带 `webhookSecret` 调用会保留已经保存的密钥。多数单独使用的人只需要一个伴侣机器人，或一个不需要密钥的渠道（ntfy.sh、飞书、Discord、Slack）。

本仓库采用 MIT 开源协议。`package.json` 保留 `"private": true`（不发布到 npm），直接从 GitHub 仓库部署或安装即可。

### 双层架构分工

| 层级 | 运行位置 | 职责 |
| --- | --- | --- |
| **控制面** | Grok Bot（或其他连接 T3 Code MCP 的客户端） | 通过 `t3_thread_launch`、`t3_thread_send`、`t3_thread_wait`、`t3_thread_read` 发起和操控任务 |
| **异步唤醒桥（本仓库）** | Cloudflare Workers / 本机 Node / Docker（见[部署方式](#部署方式)） | 监听 MCP Events 规范 `2026-07-28`（`io.modelcontextprotocol/events`），在任务结束、等待审批/输入或 CI 变化时向你的 Webhook 发送唤醒通知 |

Grok Bot MCP 目前尚未原生支持 MCP Events 或订阅推送，本仓库专门补齐这块缺口。本仓库不调用任何私有 Grok Bot API。事件字段、去重与安全模型见 [docs/protocol.md](docs/protocol.md)。

---

<a id="setup-quick-start"></a>

## 60 秒零终端上手（Cloudflare Workers + 内置 `/setup` 网页向导）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/schrodinger01/t3-mcp-events-wake)

> 提示：GitHub 渲染 Markdown 时会统一过滤 `target="_blank"`。建议按住 **Cmd**（macOS）或 **Ctrl**（Windows/Linux）点击按钮（或鼠标中键点击），在新标签页打开部署页，方便保留本页对照步骤。

![/setup 完成态：已连接 T3、测试唤醒已接受](assets/setup-preview.svg)

无需终端、无需安装 Node 22+、无需 `wrangler`、无需在 Cloudflare 填写任何 Secret 或环境变量，也无需手填 `PUBLIC_BASE_URL` 或 36 位 `ENVIRONMENT_ID` UUID。[`wrangler.toml`](wrangler.toml) 里的占位符保留原样即可，`/setup` 与自动发现会在 Worker 内部自动覆盖。完整路由与安全头细节见 [deploy/cloudflare.md](deploy/cloudflare.md)。

1. 点击 **Deploy to Cloudflare**。所有环境变量和 Secret **一律不要改**，直接点 Deploy。
2. 部署完成后在浏览器打开 `https://<你的-worker>.workers.dev`（Cloudflare 部署完默认停在 **「部署」** 日志页：点左上角 **「概述」** 或 **「域」** 标签页即可看到可点击链接，或在构建日志末尾 `Deployed ...` 下一行直接复制）。`GET /` 自动 `302` 跳转到 `/setup`。第一次访问时**在页面上创建自己的访问密码**（至少 8 位，再输入一次确认）。Worker 用 Web Crypto PBKDF2-SHA256（10 万次迭代）计算哈希，并在 Durable Object SQLite 里一次性原子锁定。重复创建返回 `409`。登录后签发 12 小时 `HttpOnly; Secure; SameSite=Strict` 的 `t3_wake_session` Cookie，页面不保存明文密码。`/setup` 按浏览器语言自动在 **简体中文 / English** 之间切换（`navigator.language` 以 `zh` 开头为中文，否则为英文），页顶 **中文 / EN** 按钮可随时切换，选择记在 `wake-setup-lang`。
3. 按页面上的卡片依次完成：
   - **第 1 步（连接 T3 Code）**：粘贴 T3 MCP URL（`https://...`，不含用户名密码）。路径如果是 `/`，会自动补成 `/mcp`。保持 **监听全部线程**（英文界面为 **Watch all threads**）勾选，点击 **保存并连接 T3**（**Save & Connect T3**），并在 T3 授权页点同意。
     - Worker 会自动从当前 HTTPS 域名记录 `PUBLIC_BASE_URL`（忽略 `.internal` 与 `.example.invalid` 占位域名）；
     - 授权回调后自动执行一次同步，调用 `t3_environment_read` 自动识别并保存 `ENVIRONMENT_ID` 和机器名，默认开启该环境自动纳管，并协商 **SEP-3415 `events/subscribe`**（实时推送，零轮询）；完成后页面自动跳回 `/setup?oauth=ok`。
   - **第 2 步（连接通知渠道）**：从下面 **6 个预设**里选一个，然后点击 **保存并发送测试唤醒**（**Save & Send Test Wake**）。卡片会立刻显示测试唤醒已接受或失败。
     - **ntfy.sh**：5 秒手机推送，免注册。填写主题名或主题 URL。纯主题名会展开成 `https://ntfy.sh/<主题>`。Token 可选。
     - **Discord**：只填 1 个 Webhook URL，不需要密钥。
     - **Slack**：只填 1 个 Incoming Webhook URL，不需要密钥。
     - **飞书 / Lark**：只填 1 个自定义机器人 Webhook URL，不需要密钥。
     - **Telegram**：填写 Bot Token 和 Chat ID。
     - **Grok Bot Routine / Cursor Automations / Bearer Webhook**：填写 URL 和 Bearer Secret。误粘贴的 `Authorization: Bearer ` 或 `Bearer ` 前缀会自动去掉；若测试失败会直接显示具体状态码（如 `HTTP 401`）。
   - **顶部总状态横幅**：完成第 1 步和第 2 步后，页面最顶部会亮起绿色 **「全部配置完成！」** 横幅。勾选 **监听全部线程** 时，新开启的 T3 线程会在收到首条实时推送时自动纳管，无需等待 Cron。
   - **第 3 步（可选 `/mcp` 代理，默认折叠）**：如需让 Bot 通过 Worker 调用 T3，展开并开启 **启用 /mcp 代理**。v0.9.0 起，在 Grok Bot 里添加 `https://<worker>.<subdomain>.workers.dev/mcp`，点 **连接 / Connect**，再用 `/setup` 密码在浏览器里批准。不必填写 HTTP `Authorization` 头。每个 OAuth 客户端可单独吊销。页面仍会给出给脚本和 CLI 用的静态 Bearer，**轮换 / Rotate** 只更换这枚静态密钥。建议勾选拦截 `pull_request_merge` 和 `t3_project_delete`；若机器人需要开 PR，不要勾选 `pull_request_create`。v0.9.1 起，连上之后子机器人调用 `t3_wake_register_channel` 时不传 `webhookSecret`。使用者在该卡片的 **待补密钥 / Needs secret** 框里只粘贴 Webhook Secret，再点 **保存并测试 / Save & Test**。页面向 `POST /setup/api/channels` 提交 `{ name, webhookSecret, test: true }`，并去掉误粘贴的 `Authorization: Bearer ` 前缀。密钥保存前该渠道保持未配置，`fanOut` 与项目 / 标题路由都会跳过它。再次不带 `webhookSecret` 调用会保留已保存的密钥。保存成功后，机器人再调用 `t3_wake_bind_thread`，或改用返回的 `/mcp/<name>`。`fanOut` 默认 false，最多 16 个额外渠道。Grok Bot 的 Secret 沙箱不能替机器人填这枚密钥。多数单独使用的人只需要一个伴侣机器人，或一个不需要密钥的渠道（ntfy.sh、飞书、Discord、Slack）。即使不开启代理，第 2 步的额外渠道也可以填写项目 ID（`proj-alpha`）或标题前缀（`[bot-alpha]`）来自动路由。
   - **最近事件**：同一页直接列出最近 10 条唤醒和投递状态。点 **刷新** 重新加载。
   - **v0.8.0 控件**：同一页可一键静音、修改密码、失败重发、立即同步。连续输错访问密码会触发防爆破锁定。多渠道扇出会把同一次唤醒推到每个选中的渠道。Worker 用 `*/25` Cron 为订阅续约再加一层定时器。

`ADMIN_SECRET` 只是可选退路。只有忘记页面密码、要用 CLI 调 `/admin/*`，或运行 `cf-init` 时，才在 Cloudflare Settings 里设置它。普通上手不要填。

> **Grok Bot 用户专属模板**：可参考 [recipes/grok-bot-companion-template.md](recipes/grok-bot-companion-template.md) 制作并分享 **Add to Grok Bot** 伴侣机器人（预装安装引导 Skill + 唤醒分级核验 Skill + Webhook Routine）。该伴侣故意只读，不向 T3 线程发消息，也不合并 PR。每个使用者仍独立部署自己的 Cloudflare Worker（不填 Secret），在页面上创建密码，并授权自己的 T3。Token 完全留在各自账号内。

---

<a id="webhook-receiver"></a>

## 从哪里获取通知渠道？

在 `/setup` 第 2 步选择一个预设。`init` 和 `cf-init` 仍然要求 Bearer URL 和 Secret。Worker 将 HTTP `200–299` 视为接收成功。Bearer 预设会发送 `Authorization: Bearer <secret>`。ntfy.sh、Discord、Slack 和飞书 / Lark 不需要密钥。Telegram 使用 Bot Token 和 Chat ID。

| 接收端 | 获取路径 |
| --- | --- |
| **ntfy.sh** | 安装 ntfy App，选定主题，把主题名或 `https://ntfy.sh/<主题>` 贴进 `/setup`。免注册。Token 可选。 |
| **Discord** | 频道 → 整合 → Webhook → 新建 → 复制 Webhook URL。不需要密钥。 |
| **Slack** | 应用 → Incoming Webhooks → 添加到频道 → 复制 Webhook URL。不需要密钥。 |
| **飞书 / Lark** | 群 → 设置 → 群机器人 → 自定义机器人 → 复制 Webhook URL。不需要密钥。 |
| **Telegram** | 用 @BotFather 创建机器人，然后粘贴 Bot Token 和 Chat ID。 |
| **Cursor Automations** | 打开 `https://cursor.com/automations`，新建 Automation 并选择 **Webhook** 触发器，复制 Webhook URL 与 Bearer Secret（`Authorization: Bearer <secret>`）。 |
| **Grok Bot Routines** | 直接在 Grok Bot 里让它创建一个带 **Webhook trigger** 的 Routine（或打开 Automations / Routines 面板），复制生成的 POST URL 与 Secret。 |
| **任意其他 Bearer JSON 接收端** | n8n 或自建服务：任意支持 `POST` JSON + `Authorization: Bearer <secret>` 并返回 `2xx` 的 `https://` 接口。 |

---

<a id="cli-path"></a>

## CLI 快捷部署路径：`cf-init --deploy`

如果你更习惯本地命令行部署 Cloudflare Workers，同样**不需要手动建 Cloudflare API Token，也不需要查 Account ID**：

```sh
npx wrangler login
npm start -- cf-init --deploy
```

- `npx wrangler login` 通过浏览器一键登录 Cloudflare；
- `npm start -- cf-init`（不带 `--deploy`）只会生成被 `.gitignore` 忽略、权限为 `0600` 的 `wrangler.local.toml`（不含任何密钥），方便先预览再部署；
- 默认开启 `AUTO_ENROLL_ENVIRONMENT_IDS`（传 `--no-auto-enroll` 可关闭），无需手动调 `POST /admin/register`；
- 带 `--deploy` 时会自动部署、通过 stdin 安全写入 `ADMIN_SECRET` / `GROK_BOT_WEBHOOK_URL` / `GROK_BOT_WEBHOOK_SECRET`（及可选 `MCP_PROXY_SECRET`，绝不出现在命令行参数中）、将本地管理密钥保存到 `0600` 权限的 `.env.cf-local`、立刻调用 `POST /admin/ping` 自检，并打印可点击的 `/oauth/start` 授权链接。

完整参数与手动 CI 部署指南（含创建 API Token 时务必留空 **TTL Start Date** 以免时区延迟生效的提醒）见 [deploy/cloudflare.md](deploy/cloudflare.md)。

---

## 能力边界（Limitations）

- **不替代 `t3_thread_wait`**：如果当前对话本就可以同步阻塞等待短任务，继续直接用 `t3_thread_wait`。
- **唤醒 Routine 而非强插原对话**：Webhook POST 会唤醒你配置的 Routine / Automation，不会直接向原发起聊天的上下文注入消息；但会透传 `chatId`、`conversationId`、`sessionId`、`replyTo`、`title`、`link` 等路由元数据供 Routine 使用。
- **默认纯只读安全边界**：守护进程本身不合并 PR、不审批、不部署、不改写 T3 环境。可选的审批建议与受限自动合 PR 仅存在于 [`recipes/`](recipes/) 的显式 Routine 配方中，需你主动启用。
- **可选 `/mcp` 代理默认关闭**：只有在 `/setup` 第 3 步开启或设置 `ENABLE_MCP_PROXY=true` 时才启用 `/mcp` 与 `/mcp/:target`（默认返回 `404`）。v0.9.0 的 OAuth 登录和静态 Bearer 都要等这个开关打开。建议用 `MCP_PROXY_DENY_TOOLS` 拦截 `pull_request_merge` 与 `t3_project_delete`。
- **协议差异**：Node 运行时使用 `events/poll`；Cloudflare Workers 运行时优先使用 SEP-3415 `events/subscribe`（Standard Webhooks），服务端不支持时自动降级 `events/poll`。两者均不使用 `events/stream`。

---

## 本地 Node CLI 快速使用

环境要求：**Node.js ≥ 22.6**（仅依赖 `@modelcontextprotocol/client`，零额外运行时依赖）。

```sh
npm install

# 交互式初始化 .env（权限 0600）并打印预填好的 Routine Prompt
npm start -- init

# 或纯命令行非交互生成（传齐 4 个必填项或加 --yes/-y 均不阻塞询问可选项）
npm start -- init --yes \
  --t3-mcp-url https://mcp.example.invalid/t3 \
  --webhook-url https://hooks.example.invalid/routine \
  --webhook-secret replace-with-secret \
  --environment-id 00000000-0000-4000-8000-000000000000 \
  --auto-enroll-all \
  --skip-auth

# 完成 OAuth 授权、体检并发送一次测试 Ping
npm start -- auth
node --env-file=.env --experimental-strip-types src/cli.ts doctor --ping

# 启动轮询守护进程，或安装为系统用户服务（systemd / launchd）
node --env-file=.env --experimental-strip-types src/cli.ts run
npm start -- service install --apply
```

常用运维命令：
- `npm start -- status` / `status --json`：查看游标年龄、最后轮询时间、outbox 队列计数与授权状态（不泄露密钥或原始游标）。
- `npm start -- register --thread-id <uuid>` / `unregister`：手工注册或取消监听某个线程（支持 `--webhook-target <name>` 路由到命名目标）。
- `npm start -- replay`（别名 `retry-failed`）：重放失败的 outbox 通知，支持 `--dry-run` 与 `--id`。
- `npm start -- doctor --offline --json`：离线自检配置、Token 文件权限、单实例 PID 锁和 SQLite 存储。

`init`、`doctor`、`service`、`cf-init`、`register`、`replay`、`status`、systemd、launchd、Docker Compose 与 [`deploy/node.env.example`](deploy/node.env.example) 见 [docs/node-cli.md](docs/node-cli.md)。Webhook JSON、通知分类（`coding_round_finished`、`ci_succeeded`、`user_question` 等）、去重键（`settled:`、`input:`、`watch:`）、冷却与限流、安全模型见 [docs/protocol.md](docs/protocol.md)。接收端字段仍见 [recipes/generic-webhook.md](recipes/generic-webhook.md)。

---

## 配方模板（Recipes）

本桥只负责可靠推送，收到唤醒后执行什么动作完全由你的 Routine Prompt 决定：

| 配方文件 | 自治等级 | 写操作权限 |
| --- | --- | --- |
| [recipes/grok-bot-notify-only.md](recipes/grok-bot-notify-only.md) | 默认，纯只读 | 仅核验真值并汇报 |
| [recipes/grok-bot-assist.md](recipes/grok-bot-assist.md) | 推荐，辅助决策 | 核验后给出建议，由人确认执行 |
| [recipes/grok-bot-autopilot.md](recipes/grok-bot-autopilot.md) | 可选，带护栏自治 | 仅在 Grok Bot 连接器内执行受限 `t3_thread_send` 与合 PR |
| [recipes/grok-bot-companion-template.md](recipes/grok-bot-companion-template.md) | 可分享的 Grok Bot 伴侣模板 | 引导部署与唤醒分级汇报。故意保持只读 |
| [recipes/generic-webhook.md](recipes/generic-webhook.md) | 任意 Bearer JSON 接收端 | 由接收端自行定义 |

---

<a id="部署方式"></a>

## 部署方式

提供 4 种可选运行时，按你的场景任选其一即可：

| 运行时 | 配置文件 / 指南 | 事件接入方式 |
| --- | --- | --- |
| **Cloudflare Workers + Durable Object SQLite（推荐）** | [`wrangler.toml`](wrangler.toml)、[deploy/cloudflare.md](deploy/cloudflare.md) | SEP-3415 `events/subscribe` + Standard Webhooks 实时推送 + `*/25` Cron 双保险续约；自动降级 `events/poll`；内置 `/setup` 网页与可选 `/mcp` 代理 |
| **Linux 主机（systemd）** | [`examples/systemd/t3-mcp-events-wake.service`](examples/systemd/t3-mcp-events-wake.service)、`npm start -- service install` | `events/poll` |
| **macOS（launchd）** | [`examples/launchd/com.example.t3-mcp-events-wake.plist`](examples/launchd/com.example.t3-mcp-events-wake.plist)、`npm start -- service install` | `events/poll` |
| **Docker / PaaS** | [`Dockerfile`](Dockerfile)、[`docker-compose.yml`](docker-compose.yml) | `events/poll` |

### 默认只读旁路 vs 可选统一 `/mcp` 代理

| 模式 | 适用位置 | 调用方式 |
| --- | --- | --- |
| **默认只读唤醒旁路** | Node CLI、systemd、launchd、Docker 或 Cloudflare Workers 默认配置 | 客户端继续直连 T3 MCP；本桥只读事件并按所选渠道推送唤醒 |
| **可选统一 MCP 代理** | 仅 Cloudflare Worker（`https://<worker>.<subdomain>.workers.dev/mcp` 与 `/mcp/:target`） | 客户端用 OAuth 2.1 **连接 / Connect**，或由脚本发送静态 Bearer。Worker 注入上游 T3 Token 转发、按 `MCP_PROXY_DENY_TOOLS` 拦截工具，在 `tools/list` 中追加 `t3_wake_register_channel` 与 `t3_wake_bind_thread`，并在调用 `t3_thread_launch`/`t3_thread_send`/`t3_wake_bind_thread` 时自动注册并绑定对应目标 |

---

## 当前状态与测试

```sh
npm run typecheck
npm test
```

- `npm test` 通过进程内 Mock（含 SQLite shim）覆盖全部运行时逻辑，包含 Node 守护、CLI 向导、Workers `events/subscribe`、可选 `/mcp` 代理、`POST /admin/ping`、`cf-init`、零密钥 `/setup` 首启密码，以及 v0.7.0 的 6 种通知渠道、双语页面和最近事件（182 项测试全绿，不访问外网）。
- Cloudflare Workers 免费版 + T3 Code `v0.1.13` 已完成实机端到端冒烟验证（OAuth PKCE 动态注册、SEP-3415 `events/subscribe` + Standard Webhooks challenge 握手、Cron 自动续约、真实 `thread.run_settled` 推送投递、可选 `/mcp` 代理拦截与转发、以及 `/setup` 网页登录与 CSRF 防护）。v0.8.0 起续约定时器为 `*/25`。部署到你自己的账号后，建议仍通过 `/setup` 的 **Save & Send Test Wake** 或 `POST /admin/ping` 做一次自检。

## 安全

安全策略与漏洞私下上报请见 [SECURITY.md](SECURITY.md)。OAuth Token、`.env`、`wrangler.local.toml`、`.env.cf-local`、Webhook 密钥与 SQLite 数据文件均已加入 `.gitignore`，严禁提交至 Git。
