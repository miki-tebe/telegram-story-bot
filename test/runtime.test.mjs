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
    assert.match(replies[0], /Get active stories in this chat/);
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

test("story jobs handle progress, inline results, and scheduled subscriptions", async () => {
  const bundle = await build({
    configFile: false, logLevel: "silent",
    plugins: [{
      name: "mock-telegram-for-progress", enforce: "pre",
      resolveId(source, importer) {
        const path = importer?.replaceAll("\\", "/");
        if ((path?.endsWith("/src/index.ts") && ["./telegram.ts", "./stories.ts", "./peer.ts"].includes(source))
          || ((path?.endsWith("/src/inline.ts") || path?.endsWith("/src/subscriptions.ts")) && source === "./telegram.ts")) {
          return fileURLToPath(new URL("./progress-telegram.ts", import.meta.url));
        }
      },
    }],
    build: { write: false, minify: false, lib: { entry: "test/progress-worker.ts", formats: ["es"] },
      rollupOptions: { external: ["cloudflare:workers"] } },
  });
  const methods = []; const actions = []; const messages = []; const edits = []; const inlineAnswers = []; const mediaEdits = []; const keyboards = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    name: "progress-test", modules: true,
    script: (Array.isArray(bundle) ? bundle[0] : bundle).output.find((item) => item.type === "chunk").code,
    compatibilityDate: "2026-10-28",
    bindings: { TELEGRAM_ENABLED: "true", TELEGRAM_API_ID: "12345", TELEGRAM_API_HASH: "test", TELEGRAM_SESSION: "test", TELEGRAM_BOT_TOKEN: "test", WEBHOOK_SECRET: "test-secret" },
    durableObjects: { STORY_JOBS: { className: "StoryJobs", useSQLite: true } },
    outboundService: async (request) => {
      const method = new URL(request.url).pathname.split("/").at(-1); methods.push(method);
      if (method === "getMe") return Response.json({ ok: true, result: { username: "test_story_bot" } });
      if (method === "answerInlineQuery") inlineAnswers.push(await request.json());
      else if (method === "editMessageMedia") mediaEdits.push(await request.json());
      else if (method === "sendMessage") {
        const body = await request.json();
        messages.push(body.text);
        if (body.reply_markup) keyboards.push(body.reply_markup.inline_keyboard.flat());
      }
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

    const inlineUpdate = { update_id: 10, inline_query: { id: "inline-1", query: "@telegram", offset: "" } };
    const post = (payload, webhookHeaders = headers) => mf.dispatchFetch("https://bot/webhook", {
      method: "POST", headers: webhookHeaders, body: JSON.stringify(payload),
    });
    assert.equal((await post(inlineUpdate, {})).status, 401);
    assert.equal((await post({ ...inlineUpdate, inline_query: { ...inlineUpdate.inline_query, offset: 1 } })).status, 400);
    assert.equal((await post(inlineUpdate)).status, 200);
    assert.equal(inlineAnswers.length, 1);
    const answer = inlineAnswers[0];
    assert.equal(answer.inline_query_id, "inline-1");
    assert.equal(answer.is_personal, true);
    assert.equal(answer.results.length, 4);
    const [video, photo, largeVideo, noPreview] = answer.results;
    assert.match(video.title, /^Video · MP4 · /);
    assert.match(photo.title, /^Photo · JPEG · /);
    assert.equal(video.type, "article");
    assert.equal(photo.type, "article");
    assert.equal(largeVideo.reply_markup.inline_keyboard[0][0].text, "Download in bot");
    assert.equal(largeVideo.type, "article");
    assert.equal(noPreview.type, "article");
    assert.equal(noPreview.thumbnail_url, undefined);
    for (const [index, result, kind, mime, bytes] of [
      [0, video, "video", "video/mp4", [1, 2, 3, 4]],
      [1, photo, "photo", "image/jpeg", [255, 216, 255, 217]],
    ]) {
      const button = result.reply_markup.inline_keyboard[0][0];
      assert.equal(button.text, "Send here");
      const inlineMessage = `inline-message-${index}`;
      assert.equal((await post({ update_id: 20 + index, callback_query: {
        id: `callback-${index}`, inline_message_id: inlineMessage, data: button.callback_data,
      } })).status, 200);
      for (let i = 0; i < 100 && mediaEdits.length <= index; i++) await setTimeout(20);
      const edit = mediaEdits[index];
      assert.equal(edit.inline_message_id, inlineMessage);
      assert.equal(edit.media.type, kind);
      const file = await mf.dispatchFetch(edit.media.media);
      assert.equal(file.headers.get("content-type"), mime);
      assert.deepEqual([...new Uint8Array(await file.arrayBuffer())], bytes);
    }
    assert.equal((await mf.dispatchFetch(`https://bot/media/${largeVideo.id}`)).status, 404);
    const preview = await mf.dispatchFetch(video.thumbnail_url);
    assert.equal(preview.headers.get("content-type"), "image/jpeg");
    assert.deepEqual([...new Uint8Array(await preview.arrayBuffer())], [255, 216, 255, 217]);
    const privateLink = new URL(largeVideo.reply_markup.inline_keyboard[0][0].url);
    assert.equal(privateLink.pathname, "/test_story_bot");
    const selection = { update_id: 11, message: { ...update.message, text: `/start ${privateLink.searchParams.get("start")}` } };
    assert.equal((await post(selection)).status, 200);
    for (let i = 0; i < 200 && !edits.some(e => e.text === "Done — sent 1 story."); i++) await setTimeout(25);
    assert.ok(edits.some(e => e.text === "Done — sent 1 story."));
    assert.equal(methods.filter(m => m === "sendPhoto").length, 1, "selection must not send the other story");
    assert.equal(methods.filter(m => m === "sendVideo").length, 2);

    const command = (id, text) => post({ update_id: id, message: { ...update.message, text } });
    const waitFor = async (predicate) => {
      for (let i = 0; i < 200 && !predicate(); i++) await setTimeout(25);
      assert.ok(predicate());
    };
    const photos = () => methods.filter(m => m === "sendPhoto").length;
    const videos = () => methods.filter(m => m === "sendVideo").length;
    const tap = (id, data, sender = 5) => post({ update_id: id, callback_query: {
      id: `menu-${id}`, data, from: { id: sender }, message: { message_id: 88, chat: update.message.chat },
    } });
    assert.equal((await command(28, "/start")).status, 200);
    await waitFor(() => keyboards.length === 1);
    assert.deepEqual(keyboards[0].map(button => button.text),
      ["Get active stories", "Share a story", "Follow an account", "My subscriptions", "Help"]);
    assert.equal(keyboards[0][1].switch_inline_query_chosen_chat.query, "");
    assert.equal((await command(27, "/help")).status, 200);
    await waitFor(() => messages.some(text => text.includes("Pick a thumbnail, then tap Send here")));
    assert.ok(messages.some(text => text.includes("privacy settings") && text.includes("15 minutes")));
    assert.equal((await tap(29, "menu:follow")).status, 200);
    await waitFor(() => messages.some(text => text.includes("username you’d like to follow")));
    assert.equal((await command(30, "telegram")).status, 200);
    await waitFor(() => photos() === 2);
    assert.ok(messages.some(text => text.startsWith("Subscribed to @telegram.")));
    const tick = () => mf.dispatchFetch("https://bot/test-scheduled");
    assert.equal((await tick()).status, 200);
    await waitFor(() => videos() === 3);
    assert.equal(photos(), 2, "a scheduled check must not resend the active story");
    const statusUrl = "https://bot/status?subscriptions=TeLeGrAm";
    assert.equal((await mf.dispatchFetch(statusUrl)).status, 401);
    const subscriptionStatus = async () => (await (await mf.dispatchFetch(statusUrl, { headers })).json()).subscriptionStatus;
    const [account] = await subscriptionStatus();
    assert.equal(account.subscribers, 1);
    assert.deepEqual(account.deliveries, [
      { story: 1, state: "sent", count: 1 },
      { story: 2, state: "sent", count: 1 },
    ]);
    assert.equal((await tap(31, "menu:list")).status, 200);
    await waitFor(() => messages.includes("Your subscriptions:\n@renamed_user"));
    const unfollow = keyboards.at(-1).find(button => button.text === "Unfollow @renamed_user");
    assert.ok(unfollow);
    assert.equal((await tap(32, unfollow.callback_data, 6)).status, 200);
    assert.equal((await command(33, "/subscriptions")).status, 200);
    await waitFor(() => messages.filter(text => text === "Your subscriptions:\n@renamed_user").length === 2);
    assert.equal((await tap(34, unfollow.callback_data)).status, 200);
    await waitFor(() => messages.includes("Unsubscribed from @renamed_user."));
    assert.deepEqual(await subscriptionStatus(), []);
    assert.equal((await tick()).status, 200);
    await setTimeout(250);
    assert.equal(photos(), 2);
    assert.equal(videos(), 3);
  } finally { await mf.dispose(); }
});
