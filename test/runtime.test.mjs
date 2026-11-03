import { test } from "node:test";
import assert from "node:assert/strict";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { setTimeout } from "node:timers/promises";
import { build } from "vite";
import { fileURLToPath } from "node:url";

test("Cloudflare runtime calls Telegram and processes a webhook through its alarm", async () => {
  const calls = [];
  const replies = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: "telegram-story-bot", modules: true,
    scriptPath: ".cloudflare/output/v0/workers/default/bundle/index.js",
    compatibilityDate: "2026-10-28",
    bindings: {
      TELEGRAM_ENABLED: "true", TELEGRAM_API_ID: "12345", TELEGRAM_API_HASH: "test",
      TELEGRAM_SESSION: "test", TELEGRAM_BOT_TOKEN: "test-token", WEBHOOK_SECRET: "test-secret",
    },
    durableObjects: { STORY_JOBS: { className: "StoryJobs", useSQLite: true } },
    outboundService: async (request) => {
      assert.equal(new URL(request.url).hostname, "api.telegram.org");
      calls.push(new URL(request.url).pathname.split("/").at(-1));
      if (request.url.endsWith("/sendMessage")) replies.push((await request.json()).text);
      return Response.json({ ok: true, result: { id: 1, username: "test_bot" } });
    },
  }));
  const headers = { "X-Telegram-Bot-Api-Secret-Token": "test-secret" };
  try {
    assert.equal((await mf.dispatchFetch("https://bot/status")).status, 401);
    assert.equal((await mf.dispatchFetch("https://bot/status?stories=telegram")).status, 401);
    assert.equal((await mf.dispatchFetch("https://bot/status?stories=invalid%20name", { headers })).status, 400);
    const status = await mf.dispatchFetch("https://bot/status", { headers });
    assert.equal((await status.json()).botApi, "ok");
    const update = { update_id: 1, message: { message_id: 1, date: Math.floor(Date.now() / 1000), text: "/start", chat: { id: 1, type: "private" } } };
    const send = () => mf.dispatchFetch("https://bot/webhook", { method: "POST", headers, body: JSON.stringify(update) });
    assert.equal((await send()).status, 200);
    for (let i = 0; i < 100 && !calls.includes("sendMessage"); i++) await setTimeout(25);
    assert.ok(calls.includes("sendMessage"), "alarm must send the welcome response");
    assert.match(replies[0], /phone number with its country code/);
    assert.match(replies[0], /privacy settings/);
    assert.match(replies[0], /including public stories with saving protection/);
    assert.equal((await send()).status, 200);
    await setTimeout(200);
    assert.equal(calls.filter((method) => method === "sendMessage").length, 1, "duplicate updates must not send twice");
  } finally { await mf.dispose(); }
});

test("Cloudflare streams a 50 MB video with Content-Length and handles failures", { timeout: 40_000 }, async () => {
  const bundle = await build({
    configFile: false, logLevel: "silent",
    build: { write: false, minify: false, lib: { entry: "test/upload-worker.ts", formats: ["es"] } },
  });
  let failUpload = false;
  const uploads = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: (Array.isArray(bundle) ? bundle[0] : bundle).output.find((item) => item.type === "chunk").code,
    compatibilityDate: "2026-10-28",
    outboundService: async (request) => {
      assert.equal(new URL(request.url).pathname, "/bottest-token/sendVideo");
      if (failUpload) {
        await request.body.cancel();
        return Response.json({ ok: false, error_code: 500 }, { status: 500 });
      }
      const length = Number(request.headers.get("Content-Length"));
      assert.ok(length > 0, "fixed-length streaming must set Content-Length");
      assert.match(request.headers.get("Content-Type"), /^multipart\/form-data; boundary=story_/);
      let received = 0; let maxChunk = 0;
      try {
        for await (const chunk of request.body) {
          received += chunk.byteLength;
          maxChunk = Math.max(maxChunk, chunk.byteLength);
        }
      } catch {
        return Response.json({ ok: false, error_code: 400 }, { status: 400 });
      }
      assert.equal(received, length);
      uploads.push({ received, maxChunk });
      return Response.json({ ok: true, result: { message_id: 1 } });
    },
  }));
  try {
    const large = await (await mf.dispatchFetch("https://test/large")).json();
    assert.deepEqual(large, { ok: true, generated: 50 * 1024 * 1024, closed: true });
    assert.equal(uploads.length, 1);
    assert.ok(uploads[0].received > 50 * 1024 * 1024);
    assert.ok(uploads[0].maxChunk < 1024 * 1024, "upload must arrive in small chunks");
    const truncated = await (await mf.dispatchFetch("https://test/truncated")).json();
    assert.equal(truncated.ok, false);
    assert.equal(truncated.closed, true);
    assert.equal(uploads.length, 1, "incomplete uploads must not succeed");
    failUpload = true;
    const failed = await (await mf.dispatchFetch("https://test/large")).json();
    assert.equal(failed.ok, false);
    assert.ok(["BOT_API_500", "REQUEST_FAILED"].includes(failed.code));
    assert.equal(failed.closed, true);
    assert.ok(failed.generated < 50 * 1024 * 1024, "early rejection must stop the source download");
  } finally { await mf.dispose(); }
});

test("durable upload reservations prevent duplicate sends after interrupted delivery", async () => {
  const bundle = await build({
    configFile: false, logLevel: "silent",
    build: { write: false, minify: false, lib: { entry: "test/delivery-worker.ts", formats: ["es"] },
      rollupOptions: { external: ["cloudflare:workers"] } },
  });
  const calls = []; let rateLimited = true;
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: (Array.isArray(bundle) ? bundle[0] : bundle).output.find((item) => item.type === "chunk").code,
    compatibilityDate: "2026-10-28",
    durableObjects: { PROBE: { className: "DeliveryProbe", useSQLite: true } },
    outboundService: async (request) => {
      const body = await request.json(); calls.push(body.video);
      if (body.video === "rate-test" && rateLimited) return Response.json({ ok: false, error_code: 429 }, { status: 429 });
      if (body.video === "server-test") return Response.json({ ok: false, error_code: 500 }, { status: 500 });
      return Response.json({ ok: true, result: { message_id: 1 } });
    },
  }));
  const run = async (path) => (await mf.dispatchFetch(`https://test${path}`)).json();
  try {
    assert.deepEqual(await run("/accepted-interrupted"), { outcome: "REQUEST_FAILED", pending: [7], sent: [] });
    assert.deepEqual(await run("/retry"), { outcome: "uncertain", pending: [7], sent: [] });
    assert.equal(calls.length, 1, "a lost response/reset must not send the video again");
    assert.deepEqual(await run("/confirmed"), { outcome: "sent", pending: [], sent: [8] });
    assert.deepEqual(await run("/confirmed-retry"), { outcome: "sent", pending: [], sent: [8] });
    assert.equal(calls.length, 2, "confirmed delivery must not send again either");
    assert.deepEqual(await run("/rate"), { outcome: "BOT_API_429", pending: [], sent: [] });
    rateLimited = false;
    assert.deepEqual(await run("/rate-retry"), { outcome: "sent", pending: [], sent: [9] });
    assert.deepEqual(await run("/server"), { outcome: "BOT_API_500", pending: [10], sent: [] });
    assert.deepEqual(await run("/server-retry"), { outcome: "uncertain", pending: [10], sent: [] });
    assert.equal(calls.filter((name) => name === "server-test").length, 1, "ambiguous server failures must not trigger another upload");
    assert.deepEqual(await run("/finish"), { pending: [], jobs: 0 });
  } finally { await mf.dispose(); }
});

test("story jobs show typing/photo/video actions and edit one progress message", async () => {
  const bundle = await build({
    configFile: false, logLevel: "silent",
    plugins: [{
      name: "mock-telegram-for-progress", enforce: "pre",
      resolveId(source, importer) {
        if (importer?.replaceAll("\\", "/").endsWith("/src/index.ts") && ["./telegram.ts", "./stories.ts", "./peer.ts"].includes(source)) {
          return fileURLToPath(new URL("./progress-telegram.ts", import.meta.url));
        }
      },
    }],
    build: { write: false, minify: false, lib: { entry: "test/progress-worker.ts", formats: ["es"] },
      rollupOptions: { external: ["cloudflare:workers"] } },
  });
  const methods = []; const actions = []; const messages = []; const edits = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: "progress-test", modules: true,
    script: (Array.isArray(bundle) ? bundle[0] : bundle).output.find((item) => item.type === "chunk").code,
    compatibilityDate: "2026-10-28",
    bindings: { TELEGRAM_ENABLED: "true", TELEGRAM_API_ID: "12345", TELEGRAM_API_HASH: "test", TELEGRAM_SESSION: "test", TELEGRAM_BOT_TOKEN: "test", WEBHOOK_SECRET: "test-secret" },
    durableObjects: { STORY_JOBS: { className: "StoryJobs", useSQLite: true } },
    outboundService: async (request) => {
      const method = new URL(request.url).pathname.split("/").at(-1); methods.push(method);
      if (method === "sendMessage") { messages.push((await request.json()).text); }
      else if (method === "editMessageText") { edits.push(await request.json()); }
      else if (method === "sendChatAction") { const body = await request.json(); assert.equal(body.chat_id, 5); actions.push(body.action); }
      else if (["sendPhoto", "sendVideo"].includes(method)) await request.arrayBuffer();
      return Response.json({ ok: true, result: method === "sendChatAction" ? true : { message_id: 88 } });
    },
  }));
  const headers = { "X-Telegram-Bot-Api-Secret-Token": "test-secret" };
  const update = { update_id: 9, message: { message_id: 1, date: Math.floor(Date.now() / 1000), text: "@telegram", chat: { id: 5, type: "private" } } };
  const send = () => mf.dispatchFetch("https://bot/webhook", { method: "POST", headers, body: JSON.stringify(update) });
  try {
    assert.equal((await send()).status, 200);
    for (let i = 0; i < 200 && !edits.some(e => e.text === "Done — sent 2 stories."); i++) await setTimeout(25);
    assert.deepEqual(messages, ["Checking active public stories…"]);
    assert.ok(edits.some(e => e.text === "Done — sent 2 stories."));
    assert.ok(edits.every(e => e.message_id === 88 && e.chat_id === 5));
    assert.ok(actions.includes("typing") && actions.includes("upload_photo") && actions.includes("upload_video"));
    assert.equal(methods.filter(m => m === "sendPhoto").length, 1);
    assert.equal(methods.filter(m => m === "sendVideo").length, 1);
    assert.equal((await send()).status, 200);
    await setTimeout(100);
    assert.equal(messages.length, 1, "duplicate updates must not create extra progress messages");
    const status = await (await mf.dispatchFetch("https://bot/status", { headers })).json();
    assert.equal(status.pending, 0);
  } finally { await mf.dispose(); }
});
