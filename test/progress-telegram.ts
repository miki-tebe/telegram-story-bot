// Mock MTProto module used only by the progress integration test bundle.
import type { StoryMedia, StoryProgress } from "../src/telegram.ts";
export function createClient() { throw new Error("Unexpected session diagnostic in mocked test"); }
export async function inspectStories() { return { active: [], pinnedCount: 0, pinned: [] }; }
export function noStoriesReply() { return "No active stories found for that account."; }
export function phoneLookupDelay() { return 0; }
export async function downloadStories(_env: unknown, _target: unknown, alreadySent: number[],
  deliver: (id: number, media: StoryMedia) => Promise<void>, _beforePhone: () => Promise<void>,
  onProgress: (progress: StoryProgress) => void | Promise<void>) {
  await onProgress({ phase: "found", total: 2 });
  if (!alreadySent.includes(1)) {
    await onProgress({ phase: "photo", index: 1, total: 2 });
    await onProgress({ phase: "upload_photo", index: 1, total: 2 });
    await deliver(1, { video: false, data: new Uint8Array([1, 2]) });
  }
  if (!alreadySent.includes(2)) {
    await onProgress({ phase: "video", index: 2, total: 2 });
    await deliver(2, { video: true, chunks: (async function* () { yield new Uint8Array([1, 2, 3, 4]); })(), size: 4, signal: new AbortController().signal });
  }
  return { available: 2, skipped: 0, protectedCount: 0, nonPublicCount: 0, incompleteCount: 0 };
}
