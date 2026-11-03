// Separate test-only Worker: never part of the deployed bot's routes.
import { BotApi, safeError } from "../src/bot.ts";
import { MAX_VIDEO_BYTES } from "../src/upload.ts";

export default {
  async fetch(request: Request) {
    const mode = new URL(request.url).pathname;
    const size = mode === "/large" ? MAX_VIDEO_BYTES : 1024;
    let generated = 0; let closed = false;
    async function* chunks() {
      try {
        const total = mode === "/truncated" ? size - 1 : size;
        while (generated < total) {
          const count = Math.min(64 * 1024, total - generated);
          generated += count;
          yield new Uint8Array(count).fill(42);
        }
      } finally { closed = true; }
    }
    try {
      await new BotApi("test-token").video(5, chunks(), size, "story_1.mp4", AbortSignal.timeout(30_000));
      return Response.json({ ok: true, generated, closed });
    } catch (error) {
      return Response.json({ ok: false, generated, closed, code: safeError(error) });
    }
  },
};
