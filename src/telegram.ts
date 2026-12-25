import { Api, TelegramClient } from "teleproto";
import { getFileInfo, strippedPhotoToJpg } from "teleproto/Utils";
import bigInt from "big-integer";
import { Buffer } from "node:buffer";
import { StringSession } from "teleproto/sessions";
import { Logger, LogLevel } from "teleproto/extensions/Logger";
import { WebSocketTransport } from "teleproto/network";
import type { StoryTarget } from "./bot.ts";
import { resolveStoryPeer } from "./peer.ts";
import { MAX_VIDEO_BYTES } from "./upload.ts";
import type { InlineMime } from "./inline-media.ts";
import { INLINE_MEDIA_LIMITS } from "./inline-media.ts";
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
const PROFILE_PAGE_SIZE = 20;
const MAX_PREVIEW_BYTES = 96 * 1024;

async function storyThumbnail(
  client: TelegramClient,
  media: Api.TypeMessageMedia,
  sizes: Api.TypePhotoSize[],
  signal: AbortSignal,
) {
  const candidates = sizes.filter((size): size is Api.PhotoSize | Api.PhotoCachedSize =>
    (size instanceof Api.PhotoSize || size instanceof Api.PhotoCachedSize)
      && Math.min(size.w, size.h) >= 96
      && (size instanceof Api.PhotoCachedSize ? size.bytes.length : size.size) <= MAX_PREVIEW_BYTES);
  // Prefer the smallest preview at or above 160 px, or the largest smaller one.
  const dimension = (size: Api.PhotoSize | Api.PhotoCachedSize) => Math.min(size.w, size.h);
  candidates.sort((a, b) => {
    const aWidth = dimension(a);
    const bWidth = dimension(b);
    if (aWidth >= 160) return bWidth >= 160 ? aWidth - bWidth : -1;
    return bWidth >= 160 ? 1 : bWidth - aWidth;
  });
  const best = candidates[0];
  if (best && !signal.aborted) {
    const jpeg = await client.downloadMedia(media, { thumb: best, signal, requestTimeout: 1200 }).catch(() => undefined);
    if (Buffer.isBuffer(jpeg) && jpeg.length <= MAX_PREVIEW_BYTES && jpeg[0] === 255 && jpeg[1] === 216) return jpeg;
  }
  const stripped = sizes.find((size): size is Api.PhotoStrippedSize => size instanceof Api.PhotoStrippedSize);
  const bytes = stripped?.bytes;
  return bytes && bytes.length > 3 && bytes.length <= 2048 && bytes[0] === 1 && bytes[1] && bytes[2]
    ? strippedPhotoToJpg(bytes) : undefined;
}

export async function browseProfileStories(env: TelegramCredentials, username: string, offset: number) {
  const client = createClient(env);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const previews = new AbortController();
  try {
    return await Promise.race([(async () => {
      await client.connect();
      const peer = await client.getInputEntity(username);
      const owner = await client.getPeerId(peer);
      const page = await client.invoke(new Api.stories.GetPinnedStories({ peer, offsetId: offset, limit: PROFILE_PAGE_SIZE }));
      const pinnedToTop = new Set(page.pinnedToTop ?? []);
      const cursor = page.stories.filter(({ id }) => !pinnedToTop.has(id)).at(-1)?.id ?? 0;
      const entries = classifyStories(page.stories).downloadable.flatMap((story) => {
        if (story.noforwards) return [];
        const media = story.media;
        const photo = media instanceof Api.MessageMediaPhoto && media.photo instanceof Api.Photo ? media.photo : undefined;
        const video = media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document
          && media.document.mimeType === "video/mp4" && media.document.size.greater(0)
          && !media.document.size.greater(MAX_VIDEO_BYTES) ? media.document : undefined;
        if (!photo && !video) return [];
        const mime: InlineMime = video ? "video/mp4" : "image/jpeg";
        const bytes = video?.size.toJSNumber() ?? (media instanceof Api.MessageMediaPhoto && photo?.sizes.length ? getFileInfo(media).size?.toJSNumber() : undefined);
        return [{ id: story.id, date: story.date, type: video ? "Video · MP4" : "Photo · JPEG",
          inlineMime: bytes && bytes > 0 && bytes <= INLINE_MEDIA_LIMITS[mime] ? mime : null,
          media, sizes: photo?.sizes ?? video?.thumbs ?? [] }];
      });
      const previewTimeout = setTimeout(() => previews.abort(), 1400);
      const stories = [];
      try {
        for (let index = 0; index < entries.length; index += 4) {
          stories.push(...await Promise.all(entries.slice(index, index + 4).map(async ({ media, sizes, ...story }) => ({
            ...story, thumbnail: await storyThumbnail(client, media, sizes, previews.signal),
          }))));
        }
      } finally { clearTimeout(previewTimeout); }
      return { owner, stories, nextOffset: page.stories.length >= PROFILE_PAGE_SIZE && cursor > 0 && (!offset || cursor < offset) ? String(cursor) : "" };
    })(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Story lookup timed out")), 5_000);
    })]);
  } finally { clearTimeout(timer); previews.abort(); await client.destroy(); }
}

export type WatchedUser = { id: string; hash: string };
const watchedPeer = ({ id, hash }: WatchedUser) => new Api.InputPeerUser({
  userId: bigInt(id), accessHash: bigInt(hash),
});

async function withStoryClient<T>(env: TelegramCredentials, work: (client: TelegramClient) => Promise<T>) {
  const client = createClient(env);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([(async () => { await client.connect(); return work(client); })(),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Story lookup timed out")), 15_000); })]);
  } finally { clearTimeout(timer); await client.destroy(); }
}

export function resolveWatchedUser(env: TelegramCredentials, username: string) {
  return withStoryClient(env, async (client) => {
    const peer = await client.getInputEntity(username);
    if (!(peer instanceof Api.InputPeerUser)) return null;
    return { id: peer.userId.toString(), hash: peer.accessHash.toString() };
  });
}

export function activeWatchedStories(env: TelegramCredentials, user: WatchedUser) {
  return withStoryClient(env, async (client) => {
    const peer = watchedPeer(user);
    const page = await client.invoke(new Api.stories.GetPeerStories({ peer }));
    const items = page.stories.stories;
    const skipped = items.filter(story => story instanceof Api.StoryItemSkipped).map(story => story.id);
    const full = skipped.length ? (await client.invoke(new Api.stories.GetStoriesByID({ peer, id: skipped }))).stories : [];
    const owner = page.users.find((entry): entry is Api.User => entry instanceof Api.User && entry.id.toString() === user.id);
    const username = owner?.username ?? owner?.usernames?.find(alias => alias.active)?.username ?? null;
    const stories = classifyStories([...items, ...full]).downloadable.filter(story => story.expireDate * 1000 > Date.now())
      .map(story => ({ id: story.id, expires: story.expireDate * 1000 }));
    return { username, stories };
  });
}

export async function downloadStories(
  env: TelegramCredentials, target: StoryTarget, alreadySent: number[],
  deliver: (id: number, media: StoryMedia) => Promise<void>,
  beforePhoneLookup: () => Promise<void>,
  onProgress: (progress: StoryProgress) => void | Promise<void> = () => {},
  inlineMime?: InlineMime,
  watched?: { user: WatchedUser; story: number },
): Promise<{ available: number; skipped: number; protectedCount: number; nonPublicCount: number; incompleteCount: number }> {
  const client = createClient(env); const deadline = Date.now() + (inlineMime ? 25_000 : watched ? 90_000 : 300_000);
  const abort = new AbortController();
  const signal = abort.signal;
  let skipped = 0; let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const work = async () => {
      await client.connect();
      const peer = watched ? watchedPeer(watched.user) : await resolveStoryPeer(client, target, beforePhoneLookup);
      const selection = target.story;
      let items: Api.TypeStoryItem[];
      if (watched) {
        const result = await client.invoke(new Api.stories.GetStoriesByID({ peer, id: [watched.story] }));
        items = result.stories.filter(story => story instanceof Api.StoryItem
          && story.id === watched.story && story.expireDate * 1000 > Date.now());
      } else if (selection) {
        if (await client.getPeerId(peer) !== selection.owner) items = [];
        else {
          const result = await client.invoke(new Api.stories.GetStoriesByID({ peer, id: [selection.id] }));
          items = result.stories.filter((story) => story instanceof Api.StoryItem
            && story.id === selection.id && story.pinned && !story.noforwards);
        }
      } else {
        const result = await client.invoke(new Api.stories.GetPeerStories({ peer }));
        items = result.stories.stories;
      }
      const { downloadable: stories, ...counts } = classifyStories(items);
      const remaining = stories.filter((story) => !alreadySent.includes(story.id));
      await onProgress({ phase: "found", total: remaining.length });
      for (const [index, story] of remaining.entries()) {
        if (alreadySent.includes(story.id)) continue;
        if (Date.now() >= deadline) throw new Error("Story request timed out");
        const media = story.media;
        const video = media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document
          && media.document.mimeType === "video/mp4";
        if (inlineMime && (video ? "video/mp4" : "image/jpeg") !== inlineMime) { skipped++; continue; }
        if (!(media instanceof Api.MessageMediaPhoto) && !video) { skipped++; continue; }
        if (video && media instanceof Api.MessageMediaDocument && media.document instanceof Api.Document) {
          if (media.document.size.greater(inlineMime ? INLINE_MEDIA_LIMITS[inlineMime] : MAX_VIDEO_BYTES) || media.document.size.lesserOrEquals(0)) { skipped++; continue; }
          await onProgress({ phase: "video", index: index + 1, total: remaining.length });
          const chunks = client.iterDownload(media, { signal, requestTimeout: 15_000 });
          await deliver(story.id, { video: true, chunks, size: media.document.size.toJSNumber(), signal });
          continue;
        }
        const limit = inlineMime ? INLINE_MEDIA_LIMITS[inlineMime] : MAX_PHOTO_BYTES;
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
