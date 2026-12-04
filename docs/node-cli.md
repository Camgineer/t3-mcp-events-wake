# Node CLI

`init`, `doctor`, `service`, `register`, `replay`, and `status` run on the host. They do not run inside the Worker. `cf-init` is the terminal deploy for that Worker.

The process does not read `.env` by itself. Start with `node --env-file=.env --experimental-strip-types src/cli.ts` when the values live in a file. `npm start` does not add `--env-file`. Environment variables win over `CONFIG_PATH`. The key list is [config-reference.generated.md](config-reference.generated.md). Copy [deploy/node.env.example](../deploy/node.env.example) to `.env`.

`auth` needs `T3_MCP_URL`. `run` on the Bearer path also needs a webhook URL, a webhook secret, and `ENVIRONMENT_ID`. HTTP 401 or 403 exits 2 and does not open a browser after the poll loop has started. A terminal OAuth wait that times out exits 1. Transient connect failures on a terminal exit 1. Off a terminal they retry `STARTUP_RECONNECT_MAX_ATTEMPTS` (default 5, `0` disables them) with a wait from 1000 milliseconds doubling to 30 seconds.

`npm start -- service install --apply` writes a user systemd unit or a launchd agent. Exit 2 is excluded from the systemd restart. The macOS agent sets `T3_WAKE_SUPERVISED=launchd` so that same reauth exit is 0 and KeepAlive does not loop. The checked-in examples are [examples/systemd/t3-mcp-events-wake.service](../examples/systemd/t3-mcp-events-wake.service) and [examples/launchd/com.example.t3-mcp-events-wake.plist](../examples/launchd/com.example.t3-mcp-events-wake.plist). Docker Compose sets `restart: "no"` for the same reason.

`status` prints cursor age and outbox counts and does not print secrets or the raw cursor. `replay` retries failed outbox rows and does not use the outbox delay schedule. Wake semantics are in [protocol.md](protocol.md).
