# Contributing

Use Node.js 22.18+ and install from the lockfile with `npm ci`. Keep changes focused and explain the behavior, motivation, and validation in your pull request.

Before submitting:

```sh
npm test
npm run typecheck
npm run test:runtime
npm run build
```

Tests must run without production credentials or real Telegram messages. Use synthetic users, phone numbers, and media; do not add real account details, copied story files, sessions, tokens, or `.dev.vars`.

Use Cloudflare's `cf` CLI. Discover commands with `cf --help` or `cf cli search`; this project does not use Wrangler. Never deploy someone else's production Worker to verify a change.

Changes to Telegram access, phone lookup, protected-story behavior, queueing, uploads, or credential handling should include focused regression coverage. Review the publication checklist when changing platform-sensitive behavior.

Keep teleproto pinned unless its codec adapter and runtime tests are reviewed together. Preserve third-party copyright notices. Do not upgrade dependencies just to silence the pinned-version constraint.

Report security vulnerabilities privately using SECURITY.md rather than opening a public issue. Submitted contributions are intended to be licensed under the repository's MIT license; do not submit code you do not have permission to license.
