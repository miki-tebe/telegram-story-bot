import { BotApi, usernameFrom } from "./bot.ts";
import type { StoryTarget, TelegramUpdate } from "./bot.ts";
import type { browseProfileStories } from "./telegram.ts";
import type { InlineMime } from "./inline-media.ts";

const LINK_LIFETIME = 3_600_000;
const TOKEN = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
export const thumbnailPath = new RegExp(`^/preview/(${TOKEN})$`);
export const mediaPath = new RegExp(`^/media/(${TOKEN})$`);
const sendCallback = new RegExp(`^send:(${TOKEN})$`);
export const storyStart = new RegExp(`^/start(?:@\\w+)? story_(${TOKEN})$`, "i");

export class InlineStories {
  private botUsername?: string;
  constructor(private sql: SqlStorage) {
    sql.exec("CREATE TABLE IF NOT EXISTS inline_stories (token TEXT PRIMARY KEY, username TEXT NOT NULL, owner TEXT NOT NULL, story INTEGER NOT NULL, expires INTEGER NOT NULL, thumbnail BLOB)");
    if (!sql.exec<{ name: string }>("PRAGMA table_info(inline_stories)").toArray().some(({ name }) => name === "media_mime")) {
      sql.exec("ALTER TABLE inline_stories ADD COLUMN media_mime TEXT");
    }
    sql.exec("CREATE INDEX IF NOT EXISTS inline_stories_expiry ON inline_stories(expires)");
  }

  prune() {
    this.sql.exec("DELETE FROM inline_stories WHERE expires <= ?", Date.now());
  }

  target(token: string): (StoryTarget & { mime: InlineMime | null }) | null {
    const row = this.sql.exec<{ username: string; owner: string; story: number; media_mime: InlineMime | null }>(
      "SELECT username, owner, story, media_mime FROM inline_stories WHERE token = ? AND expires > ?", token, Date.now(),
    ).toArray()[0];
    return row ? { kind: "username", value: row.username, mime: row.media_mime, story: { id: row.story, owner: row.owner } } : null;
  }

  preview(token: string): Response {
    const row = this.sql.exec<{ thumbnail: ArrayBuffer | null }>(
      "SELECT thumbnail FROM inline_stories WHERE token = ? AND expires > ?", token, Date.now(),
    ).toArray()[0];
    return row?.thumbnail ? new Response(row.thumbnail, {
      headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    }) : new Response("Not found", { status: 404 });
  }

  async answer(bot: BotApi, query: NonNullable<TelegramUpdate["inline_query"]>, origin: string,
    browse: (username: string, offset: number) => ReturnType<typeof browseProfileStories> | null) {
    const answer = (body: Record<string, unknown>) => bot.call("answerInlineQuery", {
      inline_query_id: query.id, is_personal: true, cache_time: 0, results: [], ...body,
    }, 2500);
    const notice = (text: string) => answer({ button: { text, start_parameter: "inline_help" } });
    const input = query.query.trim();
    const username = usernameFrom(input.startsWith("@") ? input : `@${input}`);
    if (!username) return notice("Enter a Telegram username");
    if (!/^\d{0,10}$/.test(query.offset) || Number(query.offset) > 2_147_483_647) return answer({});
    const lookup = browse(username, Number(query.offset));
    if (!lookup) return notice("Story lookup is busy. Try again shortly.");
    const page = await lookup.catch(() => null);
    if (!page) return notice("Could not load stories. Check the username.");
    if (!page.stories.length && !page.nextOffset) return notice("No public saved stories found");
    if (!this.botUsername) {
      const me = await bot.call("getMe", {}, 2500) as { username?: string };
      if (!me.username || !/^\w{5,32}$/.test(me.username)) throw new Error("Missing bot username");
      this.botUsername = me.username;
    }
    const expires = Date.now() + LINK_LIFETIME;
    this.prune();
    // Bound storage even during bursts of inline queries.
    this.sql.exec("DELETE FROM inline_stories WHERE token IN (SELECT token FROM inline_stories ORDER BY expires DESC, rowid DESC LIMIT -1 OFFSET 980)");
    const results = page.stories.map((story) => {
      const token = crypto.randomUUID();
      const title = `${story.type} · ${new Date(story.date * 1000).toISOString().slice(0, 10)}`;
      const thumbnail = story.thumbnail ? new Uint8Array(story.thumbnail).buffer : null;
      const mime = thumbnail ? story.inlineMime : null;
      this.sql.exec("INSERT INTO inline_stories (token, username, owner, story, expires, thumbnail, media_mime) VALUES (?, ?, ?, ?, ?, ?, ?)",
        token, username, page.owner, story.id, expires, thumbnail, mime);
      const thumbnailUrl = `${origin}/preview/${token}`;
      const download = { text: "Download in bot", url: `https://t.me/${this.botUsername}?start=story_${token}` };
      return {
        type: "article", id: token, title, description: `@${username} · Story #${story.id}`,
        input_message_content: { message_text: `${title} from @${username}`, link_preview_options: { is_disabled: true } },
        reply_markup: { inline_keyboard: [[...(mime ? [{ text: "Send here", callback_data: `send:${token}` }] : []), download]] },
        ...(thumbnail ? { thumbnail_url: thumbnailUrl } : {}),
      };
    });
    return answer({ results, next_offset: page.nextOffset });
  }
  async sendHere(bot: BotApi, query: NonNullable<TelegramUpdate["callback_query"]>, origin: string) {
    const token = sendCallback.exec(query.data ?? "")?.[1];
    const target = token ? this.target(token) : null;
    if (!token || !query.inline_message_id || !target?.mime) {
      await bot.call("answerCallbackQuery", { callback_query_id: query.id, text: "Search again to get a fresh story link.", show_alert: true }, 2500);
      return;
    }
    await bot.call("answerCallbackQuery", { callback_query_id: query.id, text: "Fetching story…" }, 2500).catch(() => {});
    const type = target.mime === "video/mp4" ? "video" : "photo";
    await bot.call("editMessageMedia", {
      inline_message_id: query.inline_message_id,
      media: { type, media: `${origin}/media/${token}`, caption: `@${target.value} · Story #${target.story!.id}`,
        ...(type === "video" ? { supports_streaming: true } : {}) },
    });
  }

}
