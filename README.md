# Telegram Story Bot

A self-hosted Telegram bot that retrieves active public stories by `@username` or international phone number. Built with TypeScript, teleproto, and Cloudflare Workers with a SQLite Durable Object.

[MIT license](LICENSE) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Publication checklist](docs/PUBLICATION_CHECKLIST.md)

## Features and limits

- Accepts usernames and phone numbers with a country code, such as `+251 911 234 567`. Spaces, parentheses, and hyphens are accepted. Phone discovery depends on Telegram privacy settings.
- Downloads active public stories accessible to the authenticated Telegram user account. In private chat, a username or phone number returns active stories. Inline search separately browses public stories saved on a profile.
- Streams MP4 videos up to 50 MB into multipart uploads without buffering the entire file. Photos are limited to 10 MB. Unsupported formats and larger files are skipped.
- Serializes the Telegram user session across regions, deduplicates webhook updates for 24 hours, and durably reserves each story before uploading. Confirmed deliveries are checkpointed.
- Processes fresh text messages in private chats, with one pending request per chat and at most 100 globally. Phone lookups are spaced at least three seconds apart.
- Shows typing while looking up stories and refreshes sending-photo/sending-video indicators during media work. One editable progress message tracks checking, downloading, sending and the final result, and is reused after job retries. Status updates are best effort and do not control media retries.
- Uses a five-minute request budget. After a reset or lost upload response, the bot skips that uncertain upload on automatic retry and explains how to request it again if it is missing. This favors avoiding duplicate media; a crash before an upload begins can require a manual retry. Telegram uploads do not provide an exactly-once delivery guarantee.

### Protected public stories

This version preserves direct downloading and re-uploading of accessible public stories marked `noforwards`. It does not use Telegram's forwarding API. Direct retrieval was verified for one protected public profile video; behavior is not guaranteed for every story or future API changes.

Telegram's [content-protection documentation](https://core.telegram.org/api/content-protection) instructs clients to disable downloads for protected stories. This behavior must be reviewed against Telegram's requirements before publication or distribution. An open-source license does not grant rights to other people's media. See the publication checklist.

## Requirements

- Node.js 22.18 or newer; CI uses Node 22.
- A Cloudflare account supporting Workers and SQLite Durable Objects.
- Your own bot token from BotFather, API ID/hash from <https://my.telegram.org>, and a Telegram user session.

The bot token handles replies; the separately authenticated user account retrieves stories. The session provides access to that user account, so use a dedicated account where practical and protect its credentials.

## Install and verify

```sh
git clone https://github.com/miki-tebe/telegram-story-bot.git
cd telegram-story-bot
npm ci
npm test
npm run typecheck
npm run test:runtime
npm run build
```

The repository is private during release preparation, so cloning currently requires repository access. Tests and builds need no Telegram or Cloudflare credentials. Runtime tests use workerd and a mocked Telegram API, including a synthetic 50 MB upload; they send no real messages.

`teleproto` is pinned because its lazy runtime parser generation is incompatible with Workers. The Vite adapter in `build/teleproto-codec.mjs` replaces those compiler functions with static closures. Review the adapter and codec/runtime tests before upgrading that dependency. Cloudflare tooling is currently on beta releases; the lockfile records the tested versions.

## Configure Telegram

```sh
cp .env.example .dev.vars
chmod 600 .dev.vars
```

Fill in `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and `TELEGRAM_BOT_TOKEN`. Generate `WEBHOOK_SECRET` with `openssl rand -hex 32`, then run:

```sh
npm run login
```

Complete the private interactive phone/code/two-step-password prompts. The helper writes `TELEGRAM_SESSION` directly into `.dev.vars` without printing it. Keep `.dev.vars` outside Git. Never run two instances using the same user session at the same time; authenticate a separate session for a separate deployment.

## Develop and deploy

The Worker name defaults to `telegram-story-bot-preview`. Set `STORY_BOT_WORKER_NAME` to choose a unique name or to explicitly target an existing Worker. No workflow deploys automatically.

```sh
npx cf auth login
npm run dev
npm run deploy
```

Telegram is disabled by default and no secrets are required. Enable it explicitly after configuring your own credentials:

```sh
npm run deploy -- --mode telegram --secrets-file .dev.vars
npm run webhook -- https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev
```

The webhook script registers `/webhook`, preserves pending updates, limits delivery to one connection, and sets up the private-chat command menu. To refresh just the command menu, run `npm run commands`. Test manually with `/start` and an account with an active public story. For configured local development, use `npm run dev -- --mode telegram` with a separate Telegram session. To disable Telegram, redeploy without `--mode telegram`.

For a code-only update to an existing installation that already has its secrets configured, select the same Worker in the same Cloudflare account:

```sh
STORY_BOT_WORKER_NAME=YOUR-EXISTING-WORKER npm run deploy -- --mode telegram --no-provision
```

Omit `--secrets-file` to keep the existing secrets. Keep the `StoryJobs` Durable Object class and its binding unchanged to retain subscriptions. If the Worker URL stays the same and the webhook already accepts message, inline-query, and callback-query updates, there is no need to register it again.

### Quick guide

Open your bot and tap **Start**. Tap **Get active stories** to receive stories here, **Share a story** to pick one for another chat, or **Follow an account** for automatic delivery. **My subscriptions** lets you unfollow with a tap. Send `/help` whenever you want to see the guide again.

### Story subscriptions

Send `/subscribe @username` in the private bot chat to receive active public stories and future posts. The bot checks each watched account every 15 minutes. Use `/subscriptions` to list your subscriptions or `/unsubscribe @username` to stop. Uploads follow the bot's existing size limits. For an oversized file, the bot sends a story link when the account has a public username.

### Inline story search

In BotFather, run `/setinline`, choose your bot, and set a placeholder such as `Enter a Telegram username`. Rerun the webhook command above for an existing installation so Telegram also delivers `inline_query` and `callback_query` updates.

Type `@YOUR_BOT @username` in any chat. Results show the date and file type (Photo · JPEG or Video · MP4), plus a thumbnail when Telegram supplies one. Tap a result to post its card. For an eligible story, **Send here** replaces the card with the file in the same chat via a temporary media URL. Videos over 20 MB, photos over 5 MB, and stories without a known size or thumbnail use a card with **Download in bot**. Inline search lists public stories still saved on the profile and omits saving-protected stories. Telegram keeps expired stories that the owner did not save to their profile in a private archive.

When rotating credentials, update `.dev.vars` and redeploy with `--mode telegram --secrets-file .dev.vars`. If `WEBHOOK_SECRET` changes, rerun webhook registration.

## Diagnostics and data handling

- `GET /health` reports Worker health and whether Telegram is enabled; it does not validate credentials.
- `POST /webhook` requires Telegram's `X-Telegram-Bot-Api-Secret-Token` header and returns 503 when disabled.
- `GET /status` requires the same secret header and reports queue state and Bot API connectivity. Add `?session=true` for a user-session check or `?stories=USERNAME` for metadata summaries of active stories and up to 20 saved profile stories. Metadata inspection does not download media or mark stories read.
- Add `?subscriptions=USERNAME` to see the next check time, subscriber count and delivery counts by story and state, without exposing subscriber chat IDs.
- Administrator diagnostics require the webhook secret; do not share it with bot users or paste it into command-line arguments, screenshots, public issues, or logs.
- Logs include update/story IDs for correlating upload attempts, without chat IDs, phone numbers, usernames or media contents.
- Queued payloads contain message text (including submitted phone numbers) and chat IDs. Jobs, upload reservations and stored progress-message IDs are removed after processing. The progress message remains in the Telegram chat with its final status. Deduplication IDs are pruned after 24 hours on the next enqueue. Error codes/timestamps and operational counters can persist in the Durable Object.
- The Durable Object stores chat IDs, watched usernames and Telegram peer references while subscriptions are active. Delivery records expire with their source stories. The operator should document this storage in their privacy notice.
- Full story files pass through the Worker without being stored. Inline result references and thumbnails are stored temporarily; anyone with an inline media link can request the public story until the link expires (up to one hour). Cloudflare and Telegram still process network traffic and may retain their own operational records.

Operators are responsible for account security, their privacy notice, access policies, and platform requirements. See [SECURITY.md](SECURITY.md) for reporting and credential recovery.

## License and credits

MIT; see [LICENSE](LICENSE). Dependency licenses remain with their respective owners. The teleproto codec adapter is based on teleproto's MIT-licensed implementation; its notice is preserved in [licenses/teleproto-MIT.txt](licenses/teleproto-MIT.txt). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
