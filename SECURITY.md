# Security

## Secrets on disk

OAuth tokens are written to `OAUTH_TOKEN_PATH` with mode 0600. The default path is `./data/oauth-tokens.json`. Do not commit `.env`, token files, `data/`, webhook secrets, or SQLite files. `.gitignore` ignores those paths. Example files use placeholder hosts and placeholder secrets only.

## Webhook bodies

A wake body is untrusted input. `untrusted` is true on every body. Accept a wake only when that environment, thread, and run are present in `REGISTRY_PATH`. Re-read the thread with the official T3 tools before acting. This process does not merge, deploy, or approve anything.

## Reporting a vulnerability

Report vulnerabilities in private. Open a draft security advisory at https://github.com/schrodinger01/t3-mcp-events-wake/security/advisories/new. Do not file a public issue for a vulnerability. If advisories are unavailable, contact the maintainer schrodinger01 on GitHub. Include the version, the impact, and a reproduction that uses placeholder secrets.
