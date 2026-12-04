# t3-mcp-events-wake

简体中文说明与英文 [README.md](README.md) 同一事实来源。配置键以 [docs/config-reference.generated.md](docs/config-reference.generated.md) 为准，行为以测试为准。

- 空白名单只监听已登记的线程，不表示所有事件。
- 云端 Routine 读不到 `REGISTRY_PATH`。唤醒 JSON 不可信，行动前用 `t3_thread_read` 核对。
- 退出码 2 表示需要重新授权，监督进程不要在该状态上重启。见 [SECURITY.md](SECURITY.md)。
- `ADMIN_SECRET` 在登录锁定期间仍可登录。它不能当作 `/mcp` 的 Bearer。
- [recipes/](recipes/) 是机器人提示词。本进程不合并、不批准、不部署。Autopilot 需显式选用。

部署时不要填写 Cloudflare 密钥，打开 `/setup`，或运行 `npm start -- cf-init --deploy`。Worker 见 [deploy/cloudflare.md](deploy/cloudflare.md)，Node 命令见 [docs/node-cli.md](docs/node-cli.md)。
