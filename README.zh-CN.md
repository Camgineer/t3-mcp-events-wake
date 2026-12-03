<img src="assets/icon.svg" width="64" height="64" alt="">

# t3-mcp-events-wake

[English](README.md) | **简体中文**

一个默认只读的异步唤醒桥：将 **T3 Code MCP Events** 转换为带 Bearer 鉴权的 JSON Webhook 唤醒通知，支持 **Grok Bot Routines、Cursor Automations 以及任何支持 Bearer JSON Webhook 的接收端**。

- **Node CLI / Docker / systemd / launchd**：通过 `events/poll` 持续轮询。
- **Cloudflare Workers（免费版即可运行，内置 Durable Object SQLite）**：优先协商 **SEP-3415 `events/subscribe`**（Standard Webhooks 实时推送、零轮询、40 分钟 Cron 自动续约）；当服务端仅支持轮询时自动回退到 `events/poll`。
- **v0.4 可选 `/mcp` 代理模式**：默认关闭（`ENABLE_MCP_PROXY=false`），开启后可作为统一 MCP 入口自动绑定线程并拦截指定高危工具。
- **v0.6 内置 `/setup` 网页 3 步向导**：点击 **Deploy to Cloudflare**，仅填 1 个 `ADMIN_SECRET` 密码，全程在浏览器内完成 T3 连接、Webhook 校验与可选代理配置，**0 终端、0 Node 环境、0 `wrangler`**。

本仓库采用 MIT 开源协议。`package.json` 保留 `"private": true`（不发布到 npm），直接从 GitHub 仓库部署或安装即可。

### 双层架构分工

| 层级 | 运行位置 | 职责 |
| --- | --- | --- |
| **控制面** | Grok Bot（或其他连接 T3 Code MCP 的客户端） | 通过 `t3_thread_launch`、`t3_thread_send`、`t3_thread_wait`、`t3_thread_read` 发起和操控任务 |
| **异步唤醒桥（本仓库）** | Cloudflare Workers / 本机 Node / Docker（见[部署方式](#部署方式)） | 监听 MCP Events 规范 `2026-07-28`（`io.modelcontextprotocol/events`），在任务结束、等待审批/输入或 CI 变化时向你的 Webhook 发送唤醒通知 |

Grok Bot MCP 目前尚未原生支持 MCP Events 或订阅推送，本仓库专门补齐这块缺口。本仓库不调用任何私有 Grok Bot API，只发送标准 Bearer JSON Webhook。

---

<a id="setup-quick-start"></a>

## 60 秒零终端上手（Cloudflare Workers + 内置 `/setup` 网页向导）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/schrodinger01/t3-mcp-events-wake)

> 提示：GitHub 渲染 Markdown 时会统一过滤 `target="_blank"`。建议按住 **Cmd**（macOS）或 **Ctrl**（Windows/Linux）点击按钮（或鼠标中键点击），在新标签页打开部署页，方便保留本页对照步骤。

无需终端、无需安装 Node 22+、无需 `wrangler`、无需手填 `PUBLIC_BASE_URL` 或 36 位 `ENVIRONMENT_ID` UUID。[`wrangler.toml`](wrangler.toml) 里的占位符保留原样即可，`/setup` 与自动发现会在 Worker 内部自动覆盖。完整路由与安全头细节见 [deploy/cloudflare.md](deploy/cloudflare.md)。

1. 点击 **Deploy to Cloudflare**，部署时**只需要设置 1 个 Secret**：`ADMIN_SECRET`（自定义一个强密码，用来解锁后续的 `/setup` 页面）。
2. 部署完成后在浏览器打开 `https://<你的-worker>.workers.dev`（`GET /` 自动 `302` 跳转到 `/setup`），输入刚才设的 `ADMIN_SECRET` 登录（签发 12 小时 `HttpOnly; Secure; SameSite=Strict` HMAC 签名 Cookie，不存储明文密码），按页面上的 **3 步卡片**依次点完即可：
   - **第 1 步（连接 T3 Code）**：粘贴你的 T3 MCP URL（`https://...`，不含用户名密码），保持 **Watch all threads** 勾选，点击 **Save & Connect T3** 并在 T3 授权页点同意。
     - Worker 会自动从当前 HTTPS 域名记录 `PUBLIC_BASE_URL`（忽略 `.internal` 与 `.example.invalid` 占位域名）；
     - 授权回调后自动执行一次同步，调用 `t3_environment_read` 自动识别并保存你的 `ENVIRONMENT_ID` 和机器名，默认开启该环境自动纳管，并协商 **SEP-3415 `events/subscribe`**（实时推送，零轮询）；完成后页面自动跳回 `/setup?oauth=ok`。
   - **第 2 步（连接接收端）**：从下方速查表复制 Webhook URL 和 Bearer Secret 填入卡片，点击 **Save & Send Test Wake**。Worker 会立即发出一发真实的 `daemon.ping`，卡片直接亮绿灯提示已接收（或报错方便排查）。
   - **第 3 步（可选 `/mcp` 代理，默认折叠）**：如需让 Bot 通过 Worker 单入口调用 T3 并在发任务时自动绑定线程，展开此项开启 **Enable /mcp proxy**，可一键勾选拦截高危工具（`pull_request_merge`、`pull_request_create`、`t3_project_delete` 或自定义工具名），保存后复制 MCP URL 和仅展示一次的 Bearer Token（点 **Rotate** 可随时轮换）。

> **Grok Bot 用户专属模板**：可参考 [recipes/grok-bot-companion-template.md](recipes/grok-bot-companion-template.md) 制作并分享 **Add to Grok Bot** 伴侣机器人（预装安装引导 Skill + 唤醒分级核验 Skill + Webhook Routine）。每个使用者仍独立部署自己的 Cloudflare Worker 并授权自己的 T3，Token 完全留在各自账号内。

---

<a id="webhook-receiver"></a>

## 从哪里获取 Webhook URL 和 Bearer 密钥？

在填写 `/setup` 第 2 步（或运行 `init` / `cf-init`）前，先从你的接收端复制这两个值。本桥发送 `Authorization: Bearer <secret>`，并将 HTTP `200–299` 视为接收成功。

| 接收端 | 获取路径 |
| --- | --- |
| **Cursor Automations** | 打开 `https://cursor.com/automations`，新建 Automation 并选择 **Webhook** 触发器，复制 Webhook URL 与 Bearer Secret（`Authorization: Bearer <secret>`）。 |
| **Grok Bot Routines** | 直接在 Grok Bot 里让它创建一个带 **Webhook trigger** 的 Routine（或打开 Automations / Routines 面板），复制生成的 POST URL 与 Secret。 |
| **任意 Bearer JSON 接收端** | n8n、Slack / Discord / 飞书中转服务或自建服务：任意支持 `POST` JSON + `Authorization: Bearer <secret>` 并返回 `2xx` 的 `https://` 接口。 |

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
- **可选 `/mcp` 代理默认关闭**：只有在 `/setup` 第 3 步开启或设置 `ENABLE_MCP_PROXY=true` 时才启用 `/mcp` 与 `/mcp/:target`（默认返回 `404`），强烈建议设置独立的 `MCP_PROXY_SECRET` 并配置 `MCP_PROXY_DENY_TOOLS` 屏蔽写/合 PR 工具。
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

完整环境变量表、Webhook JSON 字段与重试退避策略、去重键设计（`settled:`、`input:`、`watch:`）及注册表生命周期规则，请参见英文主文档 [README.md](README.md) 与 [recipes/generic-webhook.md](recipes/generic-webhook.md)。

---

## 配方模板（Recipes）

本桥只负责可靠推送，收到唤醒后执行什么动作完全由你的 Routine Prompt 决定：

| 配方文件 | 自治等级 | 写操作权限 |
| --- | --- | --- |
| [recipes/grok-bot-notify-only.md](recipes/grok-bot-notify-only.md) | 默认，纯只读 | 仅核验真值并汇报 |
| [recipes/grok-bot-assist.md](recipes/grok-bot-assist.md) | 推荐，辅助决策 | 核验后给出建议，由人确认执行 |
| [recipes/grok-bot-autopilot.md](recipes/grok-bot-autopilot.md) | 可选，带护栏自治 | 仅在 Grok Bot 连接器内执行受限 `t3_thread_send` 与合 PR |
| [recipes/grok-bot-companion-template.md](recipes/grok-bot-companion-template.md) | 可分享的 Grok Bot 伴侣模板（只读） | 引导 `/setup` 部署与唤醒分级汇报，不做写操作 |
| [recipes/generic-webhook.md](recipes/generic-webhook.md) | 任意 Bearer JSON 接收端 | 由接收端自行定义 |

---

<a id="部署方式"></a>

## 部署方式

提供 4 种可选运行时，按你的场景任选其一即可：

| 运行时 | 配置文件 / 指南 | 事件接入方式 |
| --- | --- | --- |
| **Cloudflare Workers + Durable Object SQLite（推荐）** | [`wrangler.toml`](wrangler.toml)、[deploy/cloudflare.md](deploy/cloudflare.md) | SEP-3415 `events/subscribe` + Standard Webhooks 实时推送 + 40 分钟 Cron 自动续约；自动降级 `events/poll`；内置 `/setup` 网页与可选 `/mcp` 代理 |
| **Linux 主机（systemd）** | [`examples/systemd/t3-mcp-events-wake.service`](examples/systemd/t3-mcp-events-wake.service)、`npm start -- service install` | `events/poll` |
| **macOS（launchd）** | [`examples/launchd/com.example.t3-mcp-events-wake.plist`](examples/launchd/com.example.t3-mcp-events-wake.plist)、`npm start -- service install` | `events/poll` |
| **Docker / PaaS** | [`Dockerfile`](Dockerfile)、[`docker-compose.yml`](docker-compose.yml) | `events/poll` |

### 默认只读旁路 vs 可选统一 `/mcp` 代理

| 模式 | 适用位置 | 调用方式 |
| --- | --- | --- |
| **默认只读唤醒旁路** | Node CLI、systemd、launchd、Docker 或 Cloudflare Workers 默认配置 | 客户端继续直连 T3 MCP；本桥只读事件并推送 Bearer JSON 唤醒 |
| **可选统一 MCP 代理** | 仅 Cloudflare Worker（`https://<worker>/mcp` 与 `/mcp/:target`） | 客户端把 MCP 指向 Worker；Worker 注入上游 T3 Token 转发、按 `MCP_PROXY_DENY_TOOLS` 拦截工具，并在调用 `t3_thread_launch`/`t3_thread_send` 时自动注册并绑定对应目标 |

---

## 当前状态与测试

```sh
npm run typecheck
npm test
```

- `npm test` 通过进程内 Mock（含 SQLite shim）覆盖全部运行时逻辑，包含 Node 守护、CLI 向导、Workers `events/subscribe`、可选 `/mcp` 代理、`POST /admin/ping`、`cf-init` 与 `/setup` 网页向导（171 项测试全绿，不访问外网）。
- Cloudflare Workers 免费版 + T3 Code `v0.1.13` 已完成实机端到端冒烟验证（OAuth PKCE 动态注册、SEP-3415 `events/subscribe` + Standard Webhooks challenge 握手、40 分钟 Cron 自动续约、真实 `thread.run_settled` 推送投递、可选 `/mcp` 代理拦截与转发、以及 `/setup` 网页登录与 CSRF 防护）。部署到你自己的账号后，建议仍通过 `/setup` 的 **Save & Send Test Wake** 或 `POST /admin/ping` 做一次自检。

## 安全

安全策略与漏洞私下上报请见 [SECURITY.md](SECURITY.md)。OAuth Token、`.env`、`wrangler.local.toml`、`.env.cf-local`、Webhook 密钥与 SQLite 数据文件均已加入 `.gitignore`，严禁提交至 Git。
