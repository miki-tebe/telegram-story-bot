import { Api, TelegramClient } from "teleproto";
import { Buffer } from "node:buffer";
import { StringSession } from "teleproto/sessions";
import { Logger, LogLevel } from "teleproto/extensions/Logger";
import { WebSocketTransport } from "teleproto/network";
import type { StoryTarget } from "./bot.ts";
import { resolveStoryPeer } from "./peer.ts";
import { MAX_VIDEO_BYTES } from "./upload.ts";
import { classifyStories } from "./stories.ts";
export interface TelegramCredentials {
  TELEGRAM_API_ID: string; TELEGRAM_API_HASH: string; TELEGRAM_SESSION: string;
}
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
export type StoryMedia = { video: true; chunks: AsyncIterable<Uint8Array>; size: number; signal: AbortSignal }
  | { video: false; data: Uint8Array };
export type StoryProgress = { phase: "found"; total: number }
  | { phase: "photo" | "upload_photo" | "video"; index: number; total: number };
// Authenticated diagnostics return flags and sizes only, never media or captions.
export async function inspectStories(client: TelegramClient, username: string) {
  const peer = await client.getInputEntity(username);
  const active = await client.invoke(new Api.stories.GetPeerStories({ peer }));
  const pinned = await client.invoke(new Api.stories.GetPinnedStories({ peer, offsetId: 0, limit: 20 }));
  const summarize = (story: Api.TypeStoryItem) => ({
    id: story.id, kind: story.className,
    ...(story instanceof Api.StoryItem ? {
      public: story.public ?? false, protected: story.noforwards ?? false,
      minimal: story.min ?? false, pinned: story.pinned ?? false,
      expired: story.expireDate * 1000 < Date.now(),
      media: story.media.className,
      ...(story.media instanceof Api.MessageMediaDocument && story.media.document instanceof Api.Document ? {
        mime: story.media.document.mimeType, bytes: story.media.document.size.toString(),
      } : {}),
    } : {}),
  });
  return { active: active.stories.stories.map(summarize), pinnedCount: pinned.count, pinned: pinned.stories.map(summarize) };
}
export function createClient(env: TelegramCredentials, onLog?: (message: string) => void) {
  const apiId = Number(env.TELEGRAM_API_ID);
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || !env.TELEGRAM_API_HASH || !env.TELEGRAM_SESSION) {
    throw new Error("Telegram credentials are not configured");
  }
  const logger = new Logger(onLog ? LogLevel.DEBUG : LogLevel.NONE);
  if (onLog) logger.handler = (entry) => onLog(`${entry.message}${entry.error instanceof Error ? `: ${entry.error.message}` : ""}`);
  return new TelegramClient(new StringSession(env.TELEGRAM_SESSION), apiId, env.TELEGRAM_API_HASH, {
    connectionRetries: 1, requestRetries: 5, retryDelay: 500, timeout: 15,
    transport: new WebSocketTransport(),
    autoReconnect: false, floodSleepThreshold: 0,
    baseLogger: logger,
  });
}
export async function downloadStories(
  env: TelegramCredentials, target: StoryTarget, alreadySent: number[],
  deliver: (id: number, media: StoryMedia) => Promise<void>,
  beforePhoneLookup: () => Promise<void>,
  onProgress: (progress: StoryProgress) => void | Promise<void> = () => {},
): Promise<{ available: number; skipped: number; protectedCount: number; nonPublicCount: number; incompleteCount: number }> {
  const client = createClient(env); const deadline = Date.now() + 300_000;
  const abort = new AbortController();
  const signal = abort.signal;
  let skipped = 0; let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = async () => {
      await client.connect();
      const peer = await resolveStoryPeer(client, target, beforePhoneLookup);
      const result = await client.invoke(new Api.stories.GetPeerStories({ peer }));
      const { downloadable: stories, ...counts } = classifyStories(result.stories.stories);
      const remaining = stories.filter((story) => !alreadySent.includes(story.id));
      await onProgress({ phase: "found", total: remaining.length });
      for (const [index, story] of remaining.entries()) {
        if (alreadySent.includes(story.id)) continue;
        if (Date.now() >= deadline) throw new Error("Story request timed out");
        const media = story.media;
        const video = media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document
          && media.document.mimeType === "video/mp4";
        if (!(media instanceof Api.MessageMediaPhoto) && !video) { skipped++; continue; }
        if (video && media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document) {
          if (media.document.size.greater(MAX_VIDEO_BYTES) || media.document.size.lesserOrEquals(0)) { skipped++; continue; }
          await onProgress({ phase: "video", index: index + 1, total: remaining.length });
          const chunks = client.iterDownload(media, { signal, requestTimeout: 15_000 });
          await deliver(story.id, { video: true, chunks, size: media.document.size.toJSNumber(), signal });
          continue;
        }
        const limit = MAX_PHOTO_BYTES;
        await onProgress({ phase: "photo", index: index + 1, total: remaining.length });
        const chunks: Buffer[] = []; let bytes = 0;
        for await (const chunk of client.iterDownload(media as Api.MessageMediaPhoto | Api.MessageMediaDocument, {
          signal, requestTimeout: 15_000,
        })) {
          bytes += chunk.length;
          if (bytes > limit) break;
          chunks.push(chunk);
        }
        if (!bytes || bytes > limit) { skipped++; continue; }
        await onProgress({ phase: "upload_photo", index: index + 1, total: remaining.length });
        await deliver(story.id, { video: false, data: Buffer.concat(chunks) });
      }
      return { available: stories.length, skipped, ...counts };
    };
    return await Promise.race([work(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        reject(new Error("Story request timed out"));
      }, Math.max(1, deadline - Date.now()));
    })]);
  } finally { clearTimeout(timer); abort.abort(); await client.destroy(); }
}
