import { BotApi, BotApiError, safeError, usernameFrom } from "./bot.ts";
import { activeWatchedStories, downloadStories, resolveWatchedUser } from "./telegram.ts";
import type { StoryMedia, TelegramCredentials } from "./telegram.ts";

const INTERVAL = 15 * 60_000;
const RETRY = 60_000;
const MAX_PER_CHAT = 10;
const MAX_WATCHED_USERS = 50;

type Peer = { id: string; hash: string; username: string | null };
type Delivery = Peer & { chat: number; story: number; expires: number };
export const subscriptionCommand = /^\/(subscribe|unsubscribe|subscriptions)(?:@\w+)?(?:\s+(.*))?$/i;

export class Subscriptions {
  private sql: SqlStorage;
  constructor(private storage: DurableObjectStorage) {
    this.sql = storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS watched_users (id TEXT PRIMARY KEY, hash TEXT NOT NULL, username TEXT, next_check INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS subscriptions (chat INTEGER NOT NULL, peer TEXT NOT NULL, alias TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY (chat, peer))");
    this.sql.exec("CREATE INDEX IF NOT EXISTS subscriptions_peer ON subscriptions(peer)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS subscription_deliveries (chat INTEGER NOT NULL, peer TEXT NOT NULL, story INTEGER NOT NULL, expires INTEGER NOT NULL, ready INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending', PRIMARY KEY (chat, peer, story))");
    this.sql.exec("CREATE INDEX IF NOT EXISTS subscription_deliveries_ready ON subscription_deliveries(state, ready)");
  }

  async command(bot: BotApi, env: TelegramCredentials, chat: number, action: string, input = "") {
    action = action.toLowerCase();
    if (action === "subscriptions") {
      const rows = this.sql.exec<{ name: string; peer: string }>(
        "SELECT COALESCE(w.username, s.alias) AS name, s.peer FROM subscriptions s JOIN watched_users w ON w.id = s.peer WHERE s.chat = ? ORDER BY name", chat,
      ).toArray();
      await bot.menu(chat, rows.length ? `Your subscriptions:\n${rows.map(({ name }) => `@${name}`).join("\n")}` : "You have no subscriptions.", [
        ...rows.map(({ name, peer }) => [{ text: `Unfollow @${name}`, callback_data: `menu:unfollow:${peer}` }]),
        [{ text: "Follow an account", callback_data: "menu:follow" }],
      ]);
      return;
    }
    const username = usernameFrom(input);
    if (!username) {
      await bot.text(chat, `Use /${action} @username.`);
      return;
    }
    if (action === "unsubscribe") {
      const peers = this.sql.exec<{ peer: string }>(
        "SELECT s.peer FROM subscriptions s JOIN watched_users w ON w.id = s.peer WHERE s.chat = ? AND (w.username = ? COLLATE NOCASE OR s.alias = ?)", chat, username, username,
      ).toArray();
      if (peers.length > 1) {
        await bot.text(chat, "That username matches multiple subscriptions. Use /subscriptions and try the current username.");
        return;
      }
      if (peers.length) this.remove(chat, peers[0].peer);
      await bot.text(chat, peers.length ? `Unsubscribed from @${username}.` : `You aren't subscribed to @${username}.`);
      return;
    }

    const peer = await resolveWatchedUser(env, username);
    if (!peer) {
      await bot.text(chat, "Subscriptions support Telegram user accounts. Use /subscribe @username.");
      return;
    }
    if (this.sql.exec("SELECT 1 FROM subscriptions WHERE chat = ? AND peer = ?", chat, peer.id).toArray().length) {
      await bot.text(chat, `You're already subscribed to @${username}.`);
      return;
    }
    if (Number(this.sql.exec("SELECT count(*) AS count FROM subscriptions WHERE chat = ?", chat).one().count) >= MAX_PER_CHAT) {
      await bot.text(chat, `You can subscribe to up to ${MAX_PER_CHAT} accounts. Use /unsubscribe @username to free up a slot.`);
      return;
    }
    const known = this.sql.exec("SELECT 1 FROM watched_users WHERE id = ?", peer.id).toArray().length;
    if (!known && Number(this.sql.exec("SELECT count(*) AS count FROM watched_users").one().count) >= MAX_WATCHED_USERS) {
      await bot.text(chat, "The bot has reached its watched-account limit. Try again later.");
      return;
    }
    this.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO watched_users VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET hash = excluded.hash, username = excluded.username, next_check = excluded.next_check",
        peer.id, peer.hash, username, Date.now());
      this.sql.exec("INSERT INTO subscriptions VALUES (?, ?, ?)", chat, peer.id, username);
    });
    await bot.text(chat, `Subscribed to @${username}. I'll send any active public stories, then check for new ones every 15 minutes.`);
  }

  async unfollow(bot: BotApi, chat: number, peer: string) {
    const row = this.sql.exec<{ name: string }>(
      "SELECT COALESCE(w.username, s.alias) AS name FROM subscriptions s JOIN watched_users w ON w.id = s.peer WHERE s.chat = ? AND s.peer = ?", chat, peer,
    ).toArray()[0];
    if (!row) {
      await bot.text(chat, "You’re already unsubscribed from that account.");
      return;
    }
    this.remove(chat, peer);
    await bot.text(chat, `Unsubscribed from @${row.name}.`);
  }

  private remove(chat: number, peer: string) {
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM subscriptions WHERE chat = ? AND peer = ?", chat, peer);
      this.sql.exec("DELETE FROM subscription_deliveries WHERE chat = ? AND peer = ? AND state = 'pending'", chat, peer);
      this.sql.exec("DELETE FROM watched_users WHERE id = ? AND NOT EXISTS (SELECT 1 FROM subscriptions WHERE peer = ?)", peer, peer);
    });
  }

  due(): boolean {
    const now = Date.now();
    return this.sql.exec("SELECT 1 FROM watched_users WHERE next_check <= ? LIMIT 1", now).toArray().length > 0
      || this.sql.exec("SELECT 1 FROM subscription_deliveries WHERE state = 'pending' AND ready <= ? AND expires > ? LIMIT 1", now, now).toArray().length > 0;
  }

  prune() {
    this.sql.exec("DELETE FROM subscription_deliveries WHERE expires <= ?", Date.now());
  }

  status(username: string) {
    const peers = this.sql.exec<{ id: string; next_check: number; subscribers: number }>(`
      SELECT w.id, w.next_check, count(*) AS subscribers
      FROM watched_users w JOIN subscriptions s ON s.peer = w.id
      WHERE w.username = ? COLLATE NOCASE OR w.id IN (SELECT peer FROM subscriptions WHERE alias = ?)
      GROUP BY w.id
    `, username, username).toArray();
    return peers.map(({ id, next_check, subscribers }) => ({
      nextCheck: next_check,
      subscribers,
      deliveries: this.sql.exec<{ story: number; state: string; count: number }>(`
        SELECT d.story, d.state, count(*) AS count FROM subscription_deliveries d
        JOIN subscriptions s ON s.chat = d.chat AND s.peer = d.peer
        WHERE d.peer = ? AND d.expires > ?
        GROUP BY d.story, d.state ORDER BY d.story, d.state
      `, id, Date.now()).toArray(),
    }));
  }

  async work(env: TelegramCredentials & { TELEGRAM_BOT_TOKEN: string }) {
    const now = Date.now();
    const delivery = this.sql.exec<Delivery>(
      "SELECT w.id, w.hash, w.username, d.chat, d.story, d.expires FROM subscription_deliveries d JOIN watched_users w ON w.id = d.peer WHERE d.state = 'pending' AND d.ready <= ? AND d.expires > ? ORDER BY d.expires LIMIT 1",
      now, now,
    ).toArray()[0];
    if (delivery) return this.deliver(env, delivery);

    const peer = this.sql.exec<Peer>("SELECT id, hash, username FROM watched_users WHERE next_check <= ? ORDER BY next_check LIMIT 1", now).toArray()[0];
    if (!peer) return;
    // A failed check becomes eligible again on a later scheduled wake.
    this.sql.exec("UPDATE watched_users SET next_check = ? WHERE id = ?", now + RETRY, peer.id);
    try {
      const { stories, username } = await activeWatchedStories(env, peer);
      this.storage.transactionSync(() => {
        for (const story of stories) {
          this.sql.exec("INSERT OR IGNORE INTO subscription_deliveries (chat, peer, story, expires, ready) SELECT chat, peer, ?, ?, ? FROM subscriptions WHERE peer = ?",
            story.id, story.expires, now, peer.id);
        }
        // Anchor to the next quarter-hour so Cron wakes aren't lost to drift.
        this.sql.exec("UPDATE watched_users SET next_check = ?, username = ? WHERE id = ?",
          (Math.floor(Date.now() / INTERVAL) + 1) * INTERVAL, username, peer.id);
      });
    } catch (error) {
      console.error(JSON.stringify({ event: "subscription_check_failed", code: safeError(error) }));
      const wait = /^FLOOD_WAIT_(\d+)$/.exec(safeError(error));
      if (wait) this.sql.exec("UPDATE watched_users SET next_check = max(next_check, ?)", Date.now() + Number(wait[1]) * 1000);
    }
  }

  private async deliver(env: TelegramCredentials & { TELEGRAM_BOT_TOKEN: string }, item: Delivery) {
    const bot = new BotApi(env.TELEGRAM_BOT_TOKEN);
    const update = (state: string, ready = 0) => this.sql.exec(
      "UPDATE subscription_deliveries SET state = ?, ready = ? WHERE chat = ? AND peer = ? AND story = ?", state, ready, item.chat, item.id, item.story,
    );
    const name = item.username ? `@${item.username}` : "a subscribed account";
    const send = async (upload: () => Promise<unknown>) => {
      if (Date.now() >= item.expires) return;
      // A lost Bot API response may already have delivered the media.
      update("uncertain");
      await this.storage.sync();
      try {
        await upload();
        update("sent");
      } catch (error) {
        if (error instanceof BotApiError && error.code === 429) {
          update("pending", Date.now() + Math.max(RETRY, error.retryAfter * 1000));
        } else if (error instanceof BotApiError && error.code < 500) {
          update("rejected");
        }
        console.error(JSON.stringify({ event: "subscription_send_failed", code: safeError(error) }));
      }
    };
    const upload = (media: StoryMedia) => send(() => media.video
      ? bot.video(item.chat, media.chunks, media.size, `story_${item.story}.mp4`, media.signal, `New story from ${name}`)
      : bot.media(item.chat, media.data, false, `story_${item.story}.jpg`, `New story from ${name}`));
    // Persist the retry time before doing network work, including download.
    update("pending", Date.now() + RETRY);
    try {
      const result = await downloadStories(env, { kind: "username", value: item.username ?? "" }, [],
        (_id, media) => upload(media), async () => {}, undefined, undefined, { user: item, story: item.story });
      if (result.skipped) {
        const link = item.username ? `\nhttps://t.me/${item.username}/s/${item.story}` : "";
        await send(() => bot.text(item.chat, `New story from ${name}. The media exceeds the upload limit or uses an unsupported format.${link}`));
      }
      // An empty lookup may be temporary. Leave the story pending until its expiry.
    } catch (error) {
      console.error(JSON.stringify({ event: "subscription_download_failed", code: safeError(error) }));
    }
  }
}
