import { DurableObject } from "cloudflare:workers";
import { BotApi, BotApiError, acceptsMessage, diagnosticError, friendlyError, isUpdate, safeError, storyTargetFrom, usernameFrom } from "./bot.ts";
import { phoneLookupDelay } from "./peer.ts";
import { noStoriesReply } from "./stories.ts";
import { DeliveryJournal } from "./delivery.ts";
import { ChatProgress, completionText } from "./progress.ts";
import type { TelegramUpdate } from "./bot.ts";
import { createClient, downloadStories, inspectStories } from "./telegram.ts";
import type { TelegramCredentials } from "./telegram.ts";
export interface Env extends TelegramCredentials {
  TELEGRAM_ENABLED: string;
  TELEGRAM_BOT_TOKEN: string; WEBHOOK_SECRET: string; STORY_JOBS: DurableObjectNamespace<StoryJobs>;
}
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/health") return Response.json({
      service: "telegram-story-bot", status: "ok", telegram: env.TELEGRAM_ENABLED === "true" ? "enabled" : "disabled",
    });
    if (request.method === "GET" && path === "/status") {
      if (!env.WEBHOOK_SECRET || request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.WEBHOOK_SECRET) return new Response("Unauthorized", { status: 401 });
      const checkSession = new URL(request.url).searchParams.get("session") === "true";
      const stories = new URL(request.url).searchParams.get("stories");
      if (stories !== null && !usernameFrom(`@${stories}`)) return new Response("Invalid username", { status: 400 });
      const url = new URL("https://jobs/status");
      if (checkSession) url.searchParams.set("session", "true");
      if (stories) url.searchParams.set("stories", stories);
      return env.STORY_JOBS.getByName("telegram-session-v1").fetch(new Request(url));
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
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY, chat INTEGER NOT NULL, payload TEXT NOT NULL, sent TEXT NOT NULL DEFAULT '[]', attempts INTEGER NOT NULL DEFAULT 0)");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS seen (id INTEGER PRIMARY KEY, created INTEGER NOT NULL)");
    this.deliveries = new DeliveryJournal(ctx.storage);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS job_progress (job INTEGER PRIMARY KEY, message INTEGER NOT NULL)");
  }
  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/status") {
      let userSession: string | undefined;
      let userSessionDetail: string | undefined;
      let storyInspection: Awaited<ReturnType<typeof inspectStories>> | undefined;
      const sessionLog: string[] = [];
      const storyUsername = new URL(request.url).searchParams.get("stories");
      if (new URL(request.url).searchParams.get("session") === "true" || storyUsername) {
        // Keep the authenticated diagnostic probe from racing a queued job's session.
        userSession = await this.ctx.blockConcurrencyWhile(async () => {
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
        lastError: await this.ctx.storage.get("lastError") ?? null,
        botApi,
        userSession,
        userSessionDetail,
        storyInspection,
        sessionLog: userSession === "ok" ? undefined : sessionLog,
      });
    }
    // Schedule before storing/deduplicating, so retrying an interrupted enqueue repairs its alarm.
    if (await this.ctx.storage.getAlarm() === null) await this.ctx.storage.setAlarm(Date.now() + 100);
    const update = await request.json() as TelegramUpdate; const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT id FROM seen WHERE id = ?", update.update_id).toArray().length) return new Response("OK");
    if (sql.exec("SELECT id FROM jobs LIMIT 100").toArray().length >= 100) return new Response("Busy", { status: 503 });
    if (sql.exec("SELECT id FROM jobs WHERE chat = ?", update.message!.chat.id).toArray().length) return new Response("OK");
    this.ctx.storage.transactionSync(() => {
      sql.exec("INSERT INTO seen VALUES (?, ?)", update.update_id, Date.now());
      sql.exec("DELETE FROM seen WHERE created < ?", Date.now() - 86_400_000);
      sql.exec("INSERT INTO jobs (id, chat, payload) VALUES (?, ?, ?)", update.update_id, update.message!.chat.id, JSON.stringify(update));
    });
    console.log(JSON.stringify({ event: "job_enqueued", updateId: update.update_id }));
    return new Response("OK");
  }
  async alarm(): Promise<void> {
    if (this.env.TELEGRAM_ENABLED !== "true") return;
    const job = this.ctx.storage.sql.exec<Job>("SELECT id, payload, sent, attempts FROM jobs ORDER BY id LIMIT 1").toArray()[0];
    if (!job) return;
    console.log(JSON.stringify({ event: "job_started", updateId: job.id }));
    const message = (JSON.parse(job.payload) as TelegramUpdate).message!;
    const bot = new BotApi(this.env.TELEGRAM_BOT_TOKEN); let retry = false; let delay = 1000;
    let progress: ChatProgress | undefined;
    try {
      const text = message.text!.trim();
      if (/^\/(start|help)(?:@\w+)?(?:\s.*)?$/i.test(text)) {
        await bot.text(message.chat.id, "Send me a Telegram @username or a phone number with its country code (for example +251 911 234 567) and I'll send you their active public stories, including public stories with saving protection. Phone lookup depends on their privacy settings. Private stories aren't available. Videos over 50 MB and photos over 10 MB are skipped.");
      } else {
        const target = storyTargetFrom(text);
        if (!target) await bot.text(message.chat.id, "Send a Telegram @username (for example @telegram) or a phone number with its country code (for example +251 911 234 567).");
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
          await progress.finish(!result.available && !uncertain.length ? noStoriesReply(result) : completionText(sent.length, result.skipped, uncertain.length));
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
      if (this.ctx.storage.sql.exec("SELECT id FROM jobs LIMIT 1").toArray().length) await this.ctx.storage.setAlarm(Date.now() + delay);
    }
  }
}
