# Cloudflare Workers

Deploy with every secret and variable left untouched, then open `/setup`. Placeholders in `wrangler.toml` are overridden there. The cron is `*/25 * * * *`, two ticks inside the 60-minute subscription TTL.

`GET /` is 302 to `/setup`. The first visit creates a setup password of 8 or more characters. The hash is PBKDF2-SHA256, 100,000 iterations. A repeat create is 409. The `t3_wake_session` cookie is `HttpOnly; Secure; SameSite=Strict` and lasts 12 hours. Five bad passwords return 429 before another PBKDF2. A correct password during that window stays 429. `ADMIN_SECRET`, when set, still signs in during the window. It is the forgot-password path. It is never accepted on `/mcp`.

`/mcp` and the MCP OAuth routes are 404 until the proxy is enabled. With the proxy on and `MCP_PROXY_SECRET` unset, only MCP OAuth can call `/mcp`.

The public `fetch` handler returns 404 `{"error":"not found"}` for every hostname that ends in `.internal`. It does not forward those requests. Cron calls the Durable Object at `https://wake-bridge.internal/admin/sync`.

`/setup` stores the password hash in Durable Object SQLite. The page does not keep the plaintext. Mute stops delivery without deleting the T3 connection. A pending extra channel (no secret yet) is skipped by fan-out and by project or title routing. The extra-channel cap is 16.

`npm test` does not deploy and does not prove that T3 can reach the Worker. After deploy, use **Save & Send Test Wake** on `/setup`.

Route status codes for `/`, `/admin/sync` without a bearer, `/mcp` while the proxy is off, a bad `Content-Type`, a mismatched `Origin`, and an `.internal` host are pinned by `test/agent-text-contract.test.ts`. The key list is [docs/config-reference.generated.md](../docs/config-reference.generated.md).
