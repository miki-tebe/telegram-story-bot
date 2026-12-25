import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };
const workerName = process.env.STORY_BOT_WORKER_NAME ?? "telegram-story-bot-preview";
if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(workerName)) {
  throw new Error("STORY_BOT_WORKER_NAME must be a valid Cloudflare Worker name.");
}
export default defineConfig(({ mode }) => ({
  worker: {
    name: workerName, compatibilityDate: "2026-10-28", entrypoint,
    ...(mode === "telegram" ? { triggers: [triggers.scheduled({ schedule: "*/15 * * * *" })] } : {}),
    observability: { enabled: true, logs: { enabled: true, invocationLogs: false }, traces: { enabled: false } },
    env: {
      TELEGRAM_ENABLED: bindings.text(mode === "telegram" ? "true" : "false"),
      ...(mode === "telegram" ? {
        TELEGRAM_API_ID: bindings.secret(), TELEGRAM_API_HASH: bindings.secret(),
        TELEGRAM_SESSION: bindings.secret(), TELEGRAM_BOT_TOKEN: bindings.secret(),
        WEBHOOK_SECRET: bindings.secret(),
      } : {}),
      STORY_JOBS: bindings.durableObject({ worker: workerName, exportName: "StoryJobs" }),
    },
    exports: { StoryJobs: exports.durableObject({ storage: "sqlite" }) },
  },
}));
