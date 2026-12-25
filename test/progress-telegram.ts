// Mock MTProto module used only by the progress integration test bundle.
import type { StoryMedia, StoryProgress } from "../src/telegram.ts";
export function createClient() { throw new Error("Unexpected session diagnostic in mocked test"); }
export async function inspectStories() { return { active: [], pinnedCount: 0, pinned: [] }; }
export function noStoriesReply() { return "No active stories found for that account."; }
export function phoneLookupDelay() { return 0; }
export async function downloadStories(_env: unknown, target: import("../src/bot.ts").StoryTarget, alreadySent: number[],
  deliver: (id: number, media: StoryMedia) => Promise<void>, _beforePhone: () => Promise<void>,
  onProgress: (progress: StoryProgress) => void | Promise<void> = () => {}, _inlineMime?: string,
  watched?: { story: number }) {
  const selection = watched?.story ?? target.story?.id;
  if (target.story && (target.story.owner !== "123" || ![1, 2].includes(target.story.id))) throw new Error("Invalid selection");
  await onProgress({ phase: "found", total: target.story ? 1 : 2 });
  if ((!selection || selection === 1) && !alreadySent.includes(1)) {
    await onProgress({ phase: "photo", index: 1, total: 2 });
    await onProgress({ phase: "upload_photo", index: 1, total: 2 });
    await deliver(1, { video: false, data: new Uint8Array([255, 216, 255, 217]) });
  }
  if ((!selection || selection === 2) && !alreadySent.includes(2)) {
    await onProgress({ phase: "video", index: 2, total: 2 });
    await deliver(2, { video: true, chunks: (async function* () { yield new Uint8Array([1, 2, 3, 4]); })(), size: 4, signal: new AbortController().signal });
  }
  return { available: 2, skipped: 0, protectedCount: 0, nonPublicCount: 0, incompleteCount: 0 };
}

export async function browseProfileStories() {
  return { owner: "123", nextOffset: "", stories: [
    { id: 2, date: 1700000000, type: "Video · MP4", inlineMime: "video/mp4", thumbnail: new Uint8Array([255, 216, 255, 217]) },
    { id: 1, date: 1690000000, type: "Photo · JPEG", inlineMime: "image/jpeg", thumbnail: new Uint8Array([255, 216, 255, 217]) },
    { id: 2, date: 1680000000, type: "Video · MP4", inlineMime: null, thumbnail: new Uint8Array([255, 216, 255, 217]) },
    { id: 1, date: 1670000000, type: "Photo · JPEG", inlineMime: "image/jpeg" },
  ] };
}

export async function resolveWatchedUser() { return { id: "123", hash: "456" }; }

let checks = 0;
export async function activeWatchedStories(_env: unknown, user: { id: string; hash: string }) {
  if (user.id !== "123" || user.hash !== "456") throw new Error("Expected stable peer");
  const expires = Date.now() + 86_400_000;
  checks++;
  return { username: "renamed_user", stories: checks === 1 ? [{ id: 1, expires }] : [{ id: 1, expires }, { id: 2, expires }] };
}
