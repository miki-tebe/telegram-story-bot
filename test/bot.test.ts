import { test } from "node:test";
import assert from "node:assert/strict";
import { BotApi, BotApiError, acceptsMessage, diagnosticError, friendlyError, isUpdate, safeError, storyTargetFrom, usernameFrom } from "../src/bot.ts";

test("accepts usernames and rejects URLs, extra text and invalid characters", () => {
  assert.equal(usernameFrom(" @Telegram "), "Telegram");
  for (const text of ["telegram", "@a", "@1telegram", "@tele gram", "https://t.me/telegram", "@telegram extra", "@telegram_"]) assert.equal(usernameFrom(text), null);
});
test("validates malformed webhook payloads before touching storage", () => {
  for (const value of [null, [], {}, { update_id: -1 }, { update_id: 1, message: {} }, { update_id: 2, message: { chat: null } }]) assert.equal(isUpdate(value), false);
  assert.equal(isUpdate({ update_id: 2 }), true);
});
test("normalizes international phones while preserving username support", () => {
  assert.deepEqual(storyTargetFrom(" @Telegram "), { kind: "username", value: "Telegram" });
  for (const text of [" +251 (911) 234-567 ", "251911234567", "+251911234567"]) {
    assert.deepEqual(storyTargetFrom(text), { kind: "phone", value: "+251911234567" });
  }
  for (const text of ["", "0911234567", "+0123456789", "+123", "+1234567890123456", "++251911234567", "call +251911234567", "+251911234567 ext 2", "https://t.me/+251911234567", "telegram"]) {
    assert.equal(storyTargetFrom(text), null, text);
  }
});
test("phone lookup failures explain privacy without exposing phone numbers", () => {
  for (const errorMessage of ["PHONE_NOT_OCCUPIED", "PHONE_NUMBER_INVALID"]) {
    const message = friendlyError({ errorMessage });
    assert.match(message, /privacy settings/);
    assert.match(message, /country code/);
  }
});
test("processes only fresh text in private chats", () => {
  const now = Date.now();
  const update = { update_id: 1, message: { message_id: 1, date: Math.floor(now / 1000), text: "@telegram", chat: { id: 5, type: "private" } } };
  assert.equal(isUpdate(update), true);
  assert.equal(acceptsMessage(update, now), true);
  assert.equal(acceptsMessage(update, now + 601_000), false);
  update.message.chat.type = "group";
  assert.equal(acceptsMessage(update, now), false);
});
test("uploads video with multipart filename and streaming flag", async () => {
  const mock = async (_url: unknown, init?: RequestInit) => {
    const body = init!.body as FormData;
    assert.equal(body.get("chat_id"), "5");
    assert.equal(body.get("supports_streaming"), "true");
    const video = body.get("video") as File;
    assert.equal(video.name, "story_1.mp4");
    assert.deepEqual([...new Uint8Array(await video.arrayBuffer())], [1, 2]);
    return Response.json({ ok: true, result: {} });
  };
  await new BotApi("secret", mock as typeof fetch).media(5, new Uint8Array([1, 2]), true, "story_1.mp4");
});
test("preserves rate-limit delay without exposing API errors or credentials", async () => {
  const mock = async () => Response.json({ ok: false, error_code: 429, description: "secret details", parameters: { retry_after: 20 } }, { status: 429 });
  await assert.rejects(new BotApi("secret-token", mock as typeof fetch).text(5, "hello"), (e: unknown) => e instanceof BotApiError && e.retryAfter === 20 && !e.message.includes("secret"));
  assert.equal(safeError(new Error("secret session")), "REQUEST_FAILED");
  assert.equal(safeError({ errorMessage: "USERNAME_NOT_OCCUPIED" }), "USERNAME_NOT_OCCUPIED");
});

test("protected diagnostics redact credentials and bound error length", () => {
  const value = diagnosticError(new Error("session=private-session token=private-token " + "x".repeat(500)), ["private-session", "private-token", ""]);
  assert.ok(!value.includes("private-session") && !value.includes("private-token"));
  assert.equal(value.length, 300);
});

test('edits an existing progress message and tolerates Telegram unchanged-text responses', async () => {
 const mock = async (url: unknown, init?: RequestInit) => {
  assert.ok(String(url).endsWith('/editMessageText'));
  assert.deepEqual(JSON.parse(init!.body as string), {chat_id:5,message_id:88,text:'Checking active public stories…'});
  return Response.json({ok:false,error_code:400,description:'Bad Request: message is not modified'}, {status:400});
 };
 await new BotApi('test-token',mock as typeof fetch).editText(5,88,'Checking active public stories…');
 const failed=async()=>Response.json({ok:false,error_code:400,description:'Bad Request: message to edit not found'},{status:400});
 await assert.rejects(new BotApi('test-token',failed as typeof fetch).editText(5,88,'Checking'),(e:unknown)=>e instanceof BotApiError&&e.code===400);
});
