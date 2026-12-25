# Security policy

## Reporting

Report vulnerabilities privately through this repository's GitHub Security tab when private vulnerability reporting is enabled. Otherwise contact the maintainer through an existing private channel and request a reporting channel. Never open a public issue containing exploit-sensitive details, tokens, sessions, phone numbers, login codes, or media.

Include the affected commit/version, expected and actual behavior, impact, and a minimal reproduction using fake credentials. There is no guaranteed response time or paid support commitment.

## Credentials and deployment

`.dev.vars`, its `.dev.vars.*` variants, and Telegram session files are ignored by Git. Keep them private with restrictive filesystem permissions. A Telegram user session can provide broad account access; a bot token controls the bot. The webhook secret also authorizes administrator diagnostics.

Use a dedicated account/session for each live deployment, HTTPS webhook endpoints, and a strong random webhook secret. Do not run another instance with the same session while a Worker uses it. Never print authenticated Bot API URLs or secret-bearing command arguments.

If a credential is exposed, revoke or rotate it before relying on repository cleanup. Revoke bot tokens with BotFather, terminate compromised Telegram sessions through Telegram's device/session controls, update Cloudflare secrets, and re-register the webhook when its secret changes. Review copies in logs and clone history. Follow Telegram's account-recovery guidance if access is lost.

GitHub Actions validates code with mocks and has no production deployment credentials. Do not add secrets to workflows triggered by untrusted pull requests. Read-only workflow permissions are intentional.

## Maintenance and privacy

The current main branch is the maintenance target; there is no promised long-term support window. Dependency updates need normal regression review, especially the pinned teleproto codec adapter.

Read README.md for queue retention and media handling. Returning only public stories does not remove operators' responsibility for users' submitted phone numbers and chat identifiers. Review platform and privacy requirements for your deployment.
