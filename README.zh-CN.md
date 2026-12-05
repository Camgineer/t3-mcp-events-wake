<img src="assets/icon.svg" width="64" height="64" alt="">

# t3-mcp-events-wake

[English](README.md) | **简体中文**

## 这是什么

一个只读的唤醒桥，把 T3 Code MCP Events 变成唤醒通知。当 T3 线程结束一轮、需要输入或审批，或被监视的 Pull Request 有变化时，桥会把一段小的、不可信的 JSON 通知 POST 到你选择的接收端：**ntfy.sh、Discord、Slack、飞书 / Lark、Telegram、Grok Bot Routine、Cursor Automations，或任何 Bearer JSON Webhook**。接收端随后用 `t3_thread_read` 核实真实状态。

| 层级 | 运行位置 | 职责 |
| --- | --- | --- |
| 控制面 | 连接到 T3 Code MCP 的 Grok Bot（或其他客户端） | 通过 `t3_thread_launch`、`t3_thread_send`、`t3_thread_wait`、`t3_thread_read` 发起和操控任务 |
| 唤醒桥（本仓库） | Cloudflare Worker，或 Node 进程（systemd、launchd、Docker） | 读取 MCP Events `2026-07-28`（`io.modelcontextprotocol/events`）并发送唤醒 |

![唤醒流程：T3 Code 线程结束，经 Cloudflare Worker 桥，即时通知到接收端](assets/wake-flow-preview.svg)

Worker 优先使用 SEP-3415 `events/subscribe`，不可用时回退到 `events/poll`。Node 使用 `events/poll`。Grok Bot MCP 没有原生 MCP Events，本仓库也不调用任何私有 Grok Bot API。守护进程从不写入 T3。字段、去重与安全模型见 [docs/protocol.md](docs/protocol.md)，版本说明见 [CHANGELOG.md](CHANGELOG.md)。

<a id="setup-quick-start"></a>

## 60 秒上手（Cloudflare Worker）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/schrodinger01/t3-mcp-events-wake)

![/setup 完成态：已连接 T3、测试唤醒已接受](assets/setup-preview.svg)

不需要终端、Node、`wrangler`，也不需要在 Cloudflare 填任何 Secret。Deploy 表单上的变量一律不要改。

1. 点击 **Deploy to Cloudflare**，什么都不改，直接点 Deploy。如果 Cloudflare 停在 **「部署」** 日志页，点 **「概述」** 或 **「域」** 找到 `workers.dev` 链接。
2. 打开 `https://<你的-worker>.workers.dev`，它会跳转到 `/setup`。创建访问密码（至少 8 位）。如果部署设置了 `SETUP_CLAIM_CODE`，第一次设置密码时还要输入该领取码（页面上的 **领取码** 框）。
3. **第 1 步。** 粘贴你的 T3 MCP URL，保持勾选 **监听全部线程**，点 **保存并连接 T3**，并在 T3 页面点同意。
4. **第 2 步。** 选一个接收端，点 **保存并发送测试唤醒**。卡片会显示测试是否被接受。ntfy 只需要主题名，Discord、Slack、飞书只需要一个 URL。
5. 可选，**第 3 步。** 当机器人需要通过这个 Worker 连接时，开启 `/mcp` 代理。在机器人里添加 `https://<worker>.<subdomain>.workers.dev/mcp` 并点 **连接**。授权页有一个可选区块 **这个机器人的唤醒发到哪里？**：在那里填这个机器人的 Webhook 再批准。如果第 2 步已经完成，而这个机器人还没有自己的渠道，打开 **机器人**，点击 **让这个 Bot 使用默认通道**。这会复制默认通道。之后修改默认通道不会更新这份副本。机器人通过 `/mcp` 发起的线程会自动唤醒它自己。`/setup` 的 **机器人** 视图列出每个机器人。**撤销访问** 只吊销令牌，机器人仍保留在列表中。**删除机器人** 会把它和它的渠道一并删除。

`ADMIN_SECRET` 是可选的。只有忘记访问密码，或需要调用 `/admin/*` 与 `cf-init` 时才设置。路由、响应头和 `/setup` 的全部控件见 [deploy/cloudflare.md](deploy/cloudflare.md)。

## 选择你的路径

| 路径 | 适用场景 | 入口 |
| --- | --- | --- |
| Cloudflare Worker + Grok Bot | 不想自己运行服务器，并由 Grok Bot 接收唤醒 | 按上面部署，然后用 [recipes/grok-bot-companion-template.md](recipes/grok-bot-companion-template.md) 做引导式设置机器人（写入模式默认关闭），或用 [recipes/grok-bot-notify-only.md](recipes/grok-bot-notify-only.md) 做普通 Routine |
| Node 守护进程 | 想在 Linux、macOS 或 Docker 上自己运行 | [docs/node-cli.md](docs/node-cli.md) |
| 通用 Webhook | 接收端是 ntfy、Discord、Slack、n8n、Cursor Automations 或你自己的 HTTPS 接口 | 唤醒 JSON 见 [recipes/generic-webhook.md](recipes/generic-webhook.md)，然后在 `/setup` 或用 `WEBHOOK_KIND` 选择接收端类型 |

Node 路径需要 Node.js 22.6 或更新版本：

```sh
npm install
npm start -- init
npm start -- doctor --ping
npm start -- run
```

`init` 会写入环境文件，并可执行 T3 授权。`npm start -- service install --apply` 安装用户级 systemd 或 launchd 单元。在终端部署 Worker 用 `npx wrangler login`，然后 `npm start -- cf-init --deploy`。参数和全部命令见 [docs/node-cli.md](docs/node-cli.md)。

<a id="webhook-receiver"></a>

## 接收端

Worker 把 HTTP 200 到 299 视为接收成功，并且不会跟随重定向。Bearer 接收端会收到 `Authorization: Bearer <secret>`，其他类型收到一段简短的可读消息。

| 接收端 | 获取路径 |
| --- | --- |
| **ntfy.sh** | ntfy App 的主题名或 `https://ntfy.sh/<主题>`。免注册。Token 可选 |
| **Discord** | 频道 → 整合 → Webhook，复制 URL。不需要密钥 |
| **Slack** | Incoming Webhooks，复制 URL。不需要密钥 |
| **飞书 / Lark** | 群 → 设置 → 群机器人 → 自定义机器人，复制 URL。不需要密钥 |
| **Telegram** | @BotFather 的 Token 和 Chat ID |
| **Cursor Automations** | 来自 `https://cursor.com/automations` 的 Webhook 触发器 URL 和 Bearer Secret |
| **Grok Bot Routines** | Routine 里的 Webhook 触发器 URL 和 Secret |
| **任意其他 Bearer JSON 接收端** | 接受 `Authorization: Bearer` 并返回 `2xx` 的 `https` `POST` 接口 |

## 接收端接下来做什么

桥只负责投递，收到唤醒后做什么由 Routine Prompt 决定。

| 配方 | 等级 | 写操作 |
| --- | --- | --- |
| [recipes/grok-bot-notify-only.md](recipes/grok-bot-notify-only.md) | 默认，只读 | 仅汇报 |
| [recipes/grok-bot-assist.md](recipes/grok-bot-assist.md) | 辅助决策 | 给出建议，由人确认 |
| [recipes/grok-bot-autopilot.md](recipes/grok-bot-autopilot.md) | 可选自治 | 带护栏的合并与 `t3_thread_send` |
| [recipes/grok-bot-companion-template.md](recipes/grok-bot-companion-template.md) | 引导式设置机器人 | 引导你完成设置。写入模式默认关闭，唤醒永不写入 |
| [recipes/generic-webhook.md](recipes/generic-webhook.md) | 任意 Bearer 接收端 | 由接收端自行定义 |

## 能力边界

- 桥不替代 `t3_thread_wait`：如果调用方本来就能阻塞等待当前轮次，继续用它。
- 唤醒只会触发 Routine 或 Automation，不会向发起线程的聊天里注入文本。
- 守护进程不合并、不审批、不部署，也不写入 T3。写入只存在于可选配方。Companion 在操作者把 `Write mode: off` 改成 `on` 之前保持只读，唤醒运行永不写入。
- 代理开启之前 `/mcp` 返回 404。开启时请设置 `MCP_PROXY_DENY_TOOLS`。
- 唤醒 JSON 不可信。行动前先用 `t3_thread_read` 核实。云端 Routine 读不到本机磁盘上的注册表。

## 链接

- [deploy/cloudflare.md](deploy/cloudflare.md)：Worker 路由、密钥、`/setup` 控件和可选 `/mcp` 代理
- [docs/node-cli.md](docs/node-cli.md)：`init`、`doctor`、`service`、`cf-init`、`register`、`replay`、`status`、环境文件、systemd、launchd、Docker Compose
- [docs/protocol.md](docs/protocol.md)：MCP Events、通知分类、Webhook JSON、去重、冷却、安全模型
- [docs/config-reference.generated.md](docs/config-reference.generated.md)：代码读取的全部设置
- [CHANGELOG.md](CHANGELOG.md)：版本说明
- [SECURITY.md](SECURITY.md)：私下上报漏洞。Token、`.env`、Webhook 密钥和 SQLite 文件不要提交到 Git

本仓库采用 MIT 协议。`package.json` 保留 `"private": true`，请从 GitHub 仓库地址安装。

```sh
npm test
npm run typecheck
```

`npm test` 使用进程内 Mock，不访问外网。部署之后，请在 `/setup` 用 **保存并发送测试唤醒** 自检。
