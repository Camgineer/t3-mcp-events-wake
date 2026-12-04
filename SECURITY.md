# Security

OAuth tokens are written mode 0600. Do not commit `.env`, token files, `data/`, webhook secrets, or SQLite files. Wake bodies set `untrusted` to true. This process does not merge, approve, or deploy.

Report vulnerabilities in private. Open a draft security advisory at https://github.com/schrodinger01/t3-mcp-events-wake/security/advisories/new. Do not file a public issue for a vulnerability. If advisories are unavailable, contact the maintainer schrodinger01 on GitHub. Include the version, the impact, and a reproduction that uses placeholder secrets.
