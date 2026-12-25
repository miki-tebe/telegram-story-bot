import { DurableObject } from "cloudflare:workers";
import { BotApi, BotApiError, acceptsMessage, diagnosticError, friendlyError, isUpdate, safeError, storyTargetFrom, usernameFrom } from "./bot.ts";
import { phoneLookupDelay } from "./peer.ts";
import { noStoriesReply } from "./stories.ts";
import { InlineStories, mediaPath, storyStart, thumbnailPath } from "./inline.ts";
import { INLINE_MEDIA_LIMITS } from "./inline-media.ts";
import { activePrompt, followPrompt, help, menu, unfollowButton, welcome } from "./guide.ts";
import { Subscriptions, subscriptionCommand } from "./subscriptions.ts";
import { DeliveryJournal } from "./delivery.ts";
import { ChatProgress, completionText } from "./progress.ts";
import type { TelegramUpdate } from "./bot.ts";
import { browseProfileStories, createClient, downloadStories, inspectStories } from "./telegram.ts";
import type { TelegramCredentials } from "./telegram.ts";
export interface Env extends TelegramCredentials {
  TELEGRAM_ENABLED: string;
  TELEGRAM_BOT_TOKEN: string; WEBHOOK_SECRET: string; STORY_JOBS: DurableObjectNamespace<StoryJobs>;
}
export default {
  async scheduled(_event: ScheduledController, env: Env): Promise<void> {
    if (env.TELEGRAM_ENABLED !== "true") return;
    const response = await env.STORY_JOBS.getByName("telegram-session-v1").fetch("https://jobs/subscription-poll");
    if (!response.ok) throw new Error("Could not queue subscription checks");
  },
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/health") return Response.json({
      service: "telegram-story-bot", status: "ok", telegram: env.TELEGRAM_ENABLED === "true" ? "enabled" : "disabled",
    });
    if (request.method === "GET" && path === "/status") {
      if (!env.WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return new Response("Unauthorized", { status: 401 });
      const checkSession = new URL(request.url).searchParams.get("session") === "true";
      const stories = new URL(request.url).searchParams.get("stories");
      const subscriptions = new URL(request.url).searchParams.get("subscriptions");
      if ([stories, subscriptions].some((name) => name !== null && !usernameFrom(`@${name}`))) return new Response("Invalid username", { status: 400 });
      const url = new URL("https://jobs/status");
      if (checkSession) url.searchParams.set("session", "true");
      if (stories) url.searchParams.set("stories", stories);
      if (subscriptions) url.searchParams.set("subscriptions", subscriptions);
      return env.STORY_JOBS.getByName("telegram-session-v1").fetch(new Request(url));
    }
    if (env.TELEGRAM_ENABLED === "true" && ((request.method === "GET" && thumbnailPath.test(path))
      || ((request.method === "GET" || request.method === "HEAD") && mediaPath.test(path)))) {
      return env.STORY_JOBS.getByName("telegram-session-v1").fetch(request);
    }
    if (path !== "/webhook") return new Response("Not found", { status: 404 });
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    if (env.TELEGRAM_ENABLED !== "true") return new Response("Telegram is not configured", { status: 503 });
    if (!env.WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return new Response("Unauthorized", { status: 401 });
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_SESSION || !env.TELEGRAM_API_HASH || !env.TELEGRAM_API_ID) return new Response("Not configured", { status: 503 });
    if (Number(request.headers.get("content-length")) > 65_536) return new Response("Too large", { status: 413 });
    let value: unknown;
    try {
      const body = await request.text();
      if (body.length > 65_536) return new Response("Too large", { status: 413 });
      value = JSON.parse(body);
    } catch { return new Response("Invalid JSON", { status: 400 }); }
    if (!isUpdate(value)) return new Response("Invalid update", { status: 400 });
    const callback = value.callback_query;
    if (callback?.data?.startsWith("menu:") && callback.message?.chat?.type === "private"
      && Number.isSafeInteger(callback.message.chat.id) && callback.from?.id === callback.message.chat.id) {
      const update: TelegramUpdate = {
        update_id: value.update_id, callback_query: callback,
        message: { ...callback.message, date: Math.floor(Date.now() / 1000), text: "" },
      };
      return env.STORY_JOBS.getByName("telegram-session-v1").fetch(new Request("https://jobs/enqueue", {
        method: "POST", body: JSON.stringify(update),
      }));
    }
    if (callback?.data?.startsWith("menu:")) return new Response("OK");
    const inlineUpdate = value.inline_query ?? value.callback_query;
    if (inlineUpdate) {
      const url = new URL(request.url);
      url.pathname = value.inline_query ? "/inline" : "/inline-send";
      url.search = "";
      return env.STORY_JOBS.getByName("telegram-session-v1").fetch(new Request(url, {
        method: "POST", body: JSON.stringify(inlineUpdate),
      }));
    }
    if (!acceptsMessage(value)) {
      console.log(JSON.stringify({ event: "webhook_ignored", chatType: value.message?.chat.type ?? "none", ageSeconds: value.message ? Math.floor(Date.now() / 1000) - value.message.date : null }));
      return new Response("OK");
    }
    console.log(JSON.stringify({ event: "webhook_accepted" }));
    return env.STORY_JOBS.getByName("telegram-session-v1").fetch(new Request("https://jobs/enqueue", { method: "POST", body: JSON.stringify(value) }));
  },
} satisfies ExportedHandler<Env>;
type Job = { id: number; payload: string; sent: string; attempts: number };
// A single object serializes uses of the user session across Cloudflare regions.
export class StoryJobs extends DurableObject<Env> {
  private deliveries: DeliveryJournal;
  private subscriptions: Subscriptions;
  private inline: InlineStories;
  private sessionBusy = false;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY, chat INTEGER NOT NULL, payload TEXT NOT NULL, sent TEXT NOT NULL DEFAULT '[]', attempts INTEGER NOT NULL DEFAULT 0)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS seen (id INTEGER PRIMARY KEY, created INTEGER NOT NULL)");
    this.deliveries = new DeliveryJournal(ctx.storage);
    this.subscriptions = new Subscriptions(ctx.storage);
    this.inline = new InlineStories(ctx.storage.sql);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS follow_prompts (chat INTEGER PRIMARY KEY, expires INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS job_progress (job INTEGER PRIMARY KEY, message INTEGER NOT NULL)");
  }
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const preview = thumbnailPath.exec(url.pathname);
    if (preview) return this.inline.preview(preview[1]);
    const media = mediaPath.exec(url.pathname);
    if (media) return this.inlineMedia(media[1], request.method === "HEAD");
    if (url.pathname === "/inline-send") {
      const query = await request.json() as NonNullable<TelegramUpdate["callback_query"]>;
      this.ctx.waitUntil(this.inline.sendHere(new BotApi(this.env.TELEGRAM_BOT_TOKEN), query, url.origin).catch((error) => {
        console.error(JSON.stringify({ event: "inline_send_failed", code: safeError(error) }));
      }));
      return new Response("OK");
    }
    if (url.pathname === "/inline") {
      const query = await request.json() as NonNullable<TelegramUpdate["inline_query"]>;
      try {
        await this.inline.answer(new BotApi(this.env.TELEGRAM_BOT_TOKEN), query, url.origin, (username, offset) => {
          if (this.sessionBusy) return null;
          this.sessionBusy = true;
          return browseProfileStories(this.env, username, offset).finally(() => { this.sessionBusy = false; });
        });
      } catch (error) {
        console.error(JSON.stringify({ event: "inline_answer_failed", code: safeError(error) }));
      }
      return new Response("OK");
    }
    if (url.pathname === "/subscription-poll") {
      await this.ctx.storage.put("lastSubscriptionPoll", Date.now());
      this.subscriptions.prune();
      this.inline.prune();
      this.ctx.storage.sql.exec("DELETE FROM follow_prompts WHERE expires <= ?", Date.now());
      if (this.subscriptions.due() && await this.ctx.storage.getAlarm() === null) {
        await this.ctx.storage.setAlarm(Date.now() + 100);
      }
      return new Response("OK");
    }
    if (url.pathname === "/status") {
      let userSession: string | undefined;
      let userSessionDetail: string | undefined;
      let storyInspection: Awaited<ReturnType<typeof inspectStories>> | undefined;
      const sessionLog: string[] = [];
      const storyUsername = new URL(request.url).searchParams.get("stories");
      const subscriptionUsername = url.searchParams.get("subscriptions");
      if (new URL(request.url).searchParams.get("session") === "true" || storyUsername) {
        // Keep the authenticated diagnostic probe from racing a queued job's session.
        userSession = await this.ctx.blockConcurrencyWhile(async () => {
          if (this.sessionBusy) return "busy";
          let timer: ReturnType<typeof setTimeout> | undefined;
          const secrets = [this.env.TELEGRAM_API_ID, this.env.TELEGRAM_API_HASH, this.env.TELEGRAM_SESSION, this.env.TELEGRAM_BOT_TOKEN, this.env.WEBHOOK_SECRET];
          const client = createClient(this.env, (message) => {
            if (sessionLog.length >= 12) sessionLog.shift();
            sessionLog.push(diagnosticError(new Error(message), secrets));
          });
          try {
            await Promise.race([
              (async () => {
                await client.connect();
                if (storyUsername) storyInspection = await inspectStories(client, storyUsername);
                else await client.getMe();
              })(),
              new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Session check timed out")), 20_000); }),
            ]);
            return "ok";
          } catch (error) {
            userSessionDetail = diagnosticError(error, [this.env.TELEGRAM_API_ID, this.env.TELEGRAM_API_HASH, this.env.TELEGRAM_SESSION, this.env.TELEGRAM_BOT_TOKEN, this.env.WEBHOOK_SECRET]);
            return safeError(error);
          }
          finally { clearTimeout(timer); await client.destroy(); }
        });
      }
      let botApi = "ok";
      try { await new BotApi(this.env.TELEGRAM_BOT_TOKEN).call("getMe", {}); }
      catch (error) { botApi = safeError(error); }
      return Response.json({
        pending: this.ctx.storage.sql.exec("SELECT count(*) AS count FROM jobs").one().count,
        received: this.ctx.storage.sql.exec("SELECT count(*) AS count FROM seen").one().count,
        alarmScheduled: await this.ctx.storage.getAlarm() !== null,
        lastSubscriptionPoll: await this.ctx.storage.get("lastSubscriptionPoll") ?? null,
        subscriptionStatus: subscriptionUsername ? this.subscriptions.status(subscriptionUsername) : undefined,
        lastError: await this.ctx.storage.get("lastError") ?? null,
        botApi,
        userSession,
        userSessionDetail,
        storyInspection,
        sessionLog: userSession === "ok" ? undefined : sessionLog,
      });
    }
    if (url.pathname !== "/enqueue") return new Response("Not found", { status: 404 });
    // Schedule before storing/deduplicating, so retrying an interrupted enqueue repairs its alarm.
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 100);
    const update = await request.json() as TelegramUpdate; const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT id FROM seen WHERE id = ?", update.update_id).toArray().length) return new Response("OK");
    if (sql.exec("SELECT id FROM jobs LIMIT 100").toArray().length >= 100) return new Response("Busy", { status: 503 });
    if (!update.callback_query && !subscriptionCommand.test(update.message!.text!.trim()) && sql.exec("SELECT id FROM jobs WHERE chat = ? AND json_extract(payload, '$.callback_query') IS NULL", update.message!.chat.id).toArray().length) return new Response("OK");
    this.ctx.storage.transactionSync(() => {
      sql.exec("INSERT INTO seen VALUES (?, ?)", update.update_id, Date.now());
      sql.exec("DELETE FROM seen WHERE created < ?", Date.now() - 86_400_000);
      sql.exec("INSERT INTO jobs (id, chat, payload) VALUES (?, ?, ?)", update.update_id, update.message!.chat.id, JSON.stringify(update));
    });
    if (update.callback_query) {
      const bot = new BotApi(this.env.TELEGRAM_BOT_TOKEN);
      this.ctx.waitUntil(bot.call("answerCallbackQuery", { callback_query_id: update.callback_query.id }, 2500).catch(() => {}));
    }
    console.log(JSON.stringify({ event: "job_enqueued", updateId: update.update_id }));
    return new Response("OK");
  }
  private async inlineMedia(token: string, head: boolean): Promise<Response> {
    const target = this.inline.target(token);
    if (!target?.mime) return new Response("Not found", { status: 404 });
    const mime = target.mime;
    const headers = { "Content-Type": mime, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
    if (head) return new Response(null, { headers });
    if (this.sessionBusy) return new Response("Busy", { status: 503, headers: { "Retry-After": "2" } });
    this.sessionBusy = true;
    let body: Uint8Array<ArrayBuffer> | undefined;
    try {
      await downloadStories(this.env, target, [], async (_id, media) => {
        if (!media.video) {
          if (mime === "image/jpeg" && media.data.length <= INLINE_MEDIA_LIMITS[mime]
            && media.data[0] === 255 && media.data[1] === 216) body = new Uint8Array(media.data);
          return;
        }
        if (mime !== "video/mp4" || media.size <= 0 || media.size > INLINE_MEDIA_LIMITS[mime]) return;
        const video = new Uint8Array(media.size);
        let offset = 0;
        for await (const chunk of media.chunks) {
          if (offset + chunk.length > video.length) return;
          video.set(chunk, offset);
          offset += chunk.length;
        }
        if (offset === video.length) body = video;
      }, async () => {}, undefined, mime);
      return body ? new Response(body, { headers }) : new Response("Not found", { status: 404 });
    } catch (error) {
      console.error(JSON.stringify({ event: "inline_media_failed", code: safeError(error) }));
      return new Response("Media temporarily unavailable", { status: 503 });
    } finally { this.sessionBusy = false; }
  }
  async alarm(): Promise<void> {
    if (this.env.TELEGRAM_ENABLED !== "true") return;
    if (this.sessionBusy) {
      await this.ctx.storage.setAlarm(Date.now() + 1000);
      return;
    }
    this.sessionBusy = true;
    try {
      const job = this.ctx.storage.sql.exec<Job>("SELECT id, payload, sent, attempts FROM jobs ORDER BY id LIMIT 1").toArray()[0];
      if (job) await this.runJob(job);
      else {
        await this.subscriptions.work(this.env);
        if (this.subscriptions.due() && await this.ctx.storage.getAlarm() === null) {
          await this.ctx.storage.setAlarm(Date.now() + 1000);
        }
      }
    } finally { this.sessionBusy = false; }
  }
  private async guideAction(bot: BotApi, chat: number, text: string, action?: string): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const clear = () => sql.exec("DELETE FROM follow_prompts WHERE chat = ?", chat);
    if (action === "menu:follow" || /^\/subscribe(?:@\w+)?$/i.test(text)) {
      sql.exec("INSERT OR REPLACE INTO follow_prompts VALUES (?, ?)", chat, Date.now() + 600_000);
      await bot.text(chat, followPrompt);
    } else if (action === "menu:active") {
      clear();
      await bot.text(chat, activePrompt);
    } else if (action === "menu:help" || /^\/(?:help(?:@\w+)?(?:\s.*)?|start(?:@\w+)? inline_help)$/i.test(text)) {
      clear();
      await bot.menu(chat, help, menu);
    } else if (/^\/(?:start(?:@\w+)?(?:\s.*)?|cancel(?:@\w+)?)$/i.test(text) && !storyStart.test(text)) {
      clear();
      await bot.menu(chat, welcome, menu);
    } else if (action === "menu:list") {
      clear();
      await this.subscriptions.command(bot, this.env, chat, "subscriptions");
    } else if (action) {
      const peer = unfollowButton.exec(action)?.[1];
      if (peer) {
        clear();
        await this.subscriptions.unfollow(bot, chat, peer);
      }
    } else if (!text.startsWith("/") && sql.exec("SELECT 1 FROM follow_prompts WHERE chat = ? AND expires > ?", chat, Date.now()).toArray().length) {
      const name = usernameFrom(text.startsWith("@") ? text : `@${text}`);
      if (name) {
        await this.subscriptions.command(bot, this.env, chat, "subscribe", `@${name}`);
        clear();
      } else await bot.text(chat, followPrompt);
    } else {
      if (text.startsWith("/")) clear();
      return false;
    }
    return true;
  }
  private async runJob(job: Job): Promise<void> {
    console.log(JSON.stringify({ event: "job_started", updateId: job.id }));
    const update = JSON.parse(job.payload) as TelegramUpdate;
    const message = update.message!;
    const bot = new BotApi(this.env.TELEGRAM_BOT_TOKEN); let retry = false; let delay = 1000;
    let progress: ChatProgress | undefined;
    try {
      const text = message.text!.trim();
      const selection = storyStart.exec(text);
      if (await this.guideAction(bot, message.chat.id, text, update.callback_query?.data)) return;
      const subscription = subscriptionCommand.exec(text);
      if (subscription) {
        await this.subscriptions.command(bot, this.env, message.chat.id, subscription[1], subscription[2]);
      } else {
        const target = selection ? this.inline.target(selection[1].toLowerCase()) : storyTargetFrom(text);
        if (!target && selection) await bot.text(message.chat.id, "That story link expired. Tap Share a story to search again.");
        else if (!target) await bot.text(message.chat.id, "Send a Telegram @username (for example @telegram) or a phone number with its country code (for example +251 911 234 567).");
        else {
          const previous = this.ctx.storage.sql.exec<{ message: number }>("SELECT message FROM job_progress WHERE job = ?", job.id).toArray()[0];
          progress = new ChatProgress(bot, message.chat.id, previous?.message, async (id) => {
            this.ctx.storage.sql.exec("INSERT OR REPLACE INTO job_progress VALUES (?, ?)", job.id, id);
            await this.ctx.storage.sync();
          });
          await progress.start();
          const sent = JSON.parse(job.sent) as number[];
          const uncertain = this.deliveries.pending(job.id);
          const skip = [...sent, ...uncertain];
          const result = await downloadStories(this.env, target, skip, async (id, media) => {
            await this.deliveries.deliver(job.id, id, sent, async () => {
              console.log(JSON.stringify({ event: "upload_started", updateId: job.id, storyId: id }));
              if (media.video) return bot.video(message.chat.id, media.chunks, media.size, `story_${id}.mp4`, media.signal);
              return bot.media(message.chat.id, media.data, false, `story_${id}.jpg`);
            });
            skip.push(id);
            console.log(JSON.stringify({ event: "upload_confirmed", updateId: job.id, storyId: id }));
          }, async () => {
            // Persist across object restarts and failed requests. The single
            // session queue allows at most one phone lookup every three seconds.
            const last = await this.ctx.storage.get<number>("lastPhoneLookup") ?? 0;
            const wait = phoneLookupDelay(last, Date.now());
            if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
            await this.ctx.storage.put("lastPhoneLookup", Date.now());
          }, (event) => {
            if (event.phase === "found") return progress!.stage(`Found ${event.total} ${event.total === 1 ? "story" : "stories"}. Preparing downloads…`, "typing");
            else {
              const label = event.phase === "video" ? "Downloading and sending video" : event.phase === "upload_photo" ? "Sending photo" : "Downloading photo";
              return progress!.stage(`${label} ${event.index} of ${event.total}…`, event.phase === "video" ? "upload_video" : "upload_photo");
            }
          });
          if (uncertain.length) {
            console.log(JSON.stringify({ event: "upload_retry_skipped", updateId: job.id, count: uncertain.length }));
          }
          await progress.finish(!result.available && !uncertain.length ? (selection ? "That public saved story is no longer available." : noStoriesReply(result)) : completionText(sent.length, result.skipped, uncertain.length));
        }
      }
    } catch (error) {
      await this.ctx.storage.put("lastError", { code: safeError(error), at: Date.now() });
      console.error(JSON.stringify({ event: "job_failed", updateId: job.id, code: safeError(error) }));
      if (error instanceof BotApiError && (error.code === 429 || error.code >= 500) && job.attempts < 2) {
        retry = true; delay = Math.max(5000, error.retryAfter * 1000);
        this.ctx.storage.sql.exec("UPDATE jobs SET attempts = attempts + 1 WHERE id = ?", job.id);
        await progress?.finish("Telegram is busy. I'll retry shortly…");
      } else {
        if (progress) await progress.finish(friendlyError(error));
        else if (!(error instanceof BotApiError && [400, 401, 403].includes(error.code))) await bot.text(message.chat.id, friendlyError(error)).catch(() => {});
      }
    } finally {
      await progress?.stop();
      if (!retry) {
        this.deliveries.finish(job.id);
        this.ctx.storage.sql.exec("DELETE FROM job_progress WHERE job = ?", job.id);
      }
      if (this.ctx.storage.sql.exec("SELECT id FROM jobs LIMIT 1").toArray().length || this.subscriptions.due()) {
        await this.ctx.storage.setAlarm(Date.now() + delay);
      }
    }
  }
}
