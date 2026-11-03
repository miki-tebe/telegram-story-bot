# Project guidance

- Use Cloudflare's `cf` CLI for development, builds and deployment. Discover commands with `cf --help` or `cf cli search`; do not introduce Wrangler as a fallback.
- Run `npm test`, `npm run typecheck`, `npm run test:runtime`, and `npm run build` for relevant changes. Runtime tests use mocked Telegram APIs and require no credentials.
- Keep tokens, user sessions, phone/login codes and `.dev.vars` out of commits, logs, tool output and command arguments. Use synthetic data in tests.
- No CI workflow deploys. Deploy only when the user requests it, with a unique Worker name and the intended account/session. Do not reuse a production user session for local tests.
- Keep teleproto pinned until the Vite codec adapter and runtime regressions have been reviewed together.
- Preserve the MIT license and third-party notices. Keep docs/PUBLICATION_CHECKLIST.md accurate. Repository visibility stays private until the owner changes it manually.
