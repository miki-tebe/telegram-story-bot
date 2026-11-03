import { test } from "node:test";
import assert from "node:assert/strict";
import { Api } from "teleproto";
import type { TelegramClient } from "teleproto";
import { phoneLookupDelay, resolveStoryPeer } from "../src/peer.ts";

test("phone lookup waits for its rate limit and resolves using the returned user", async () => {
  const calls: string[] = [];
  const user = { id: "test-user", accessHash: "test-hash" };
  const peer = { userId: "test-user" };
  const inputPeer = { userId: "test-user", accessHash: "test-hash" };
  const client = {
    invoke: async (request: unknown) => {
      calls.push("lookup");
      assert.ok(request instanceof Api.contacts.ResolvePhone);
      assert.equal(request.phone, "+251911234567");
      return { peer, users: [user] };
    },
    getInputEntity: async (value: unknown) => { calls.push("peer"); assert.equal(value, user); return inputPeer; },
  } as unknown as Pick<TelegramClient, "invoke" | "getInputEntity">;
  assert.equal(await resolveStoryPeer(client, { kind: "phone", value: "+251911234567" }, async () => { calls.push("limit"); }), inputPeer);
  assert.deepEqual(calls, ["limit", "lookup", "peer"]);
});

test("username lookup does not call the phone API or consume its rate limit", async () => {
  const client = {
    invoke: async () => assert.fail("unexpected phone lookup"),
    getInputEntity: async (value: string) => { assert.equal(value, "telegram"); return "peer"; },
  } as unknown as Pick<TelegramClient, "invoke" | "getInputEntity">;
  assert.equal(await resolveStoryPeer(client, { kind: "username", value: "telegram" }, async () => { assert.fail("unexpected phone rate limit"); }), "peer");
});

test("phone API privacy failures propagate without falling back to contact import", async () => {
  const error = Object.assign(new Error("lookup denied"), { errorMessage: "PHONE_NOT_OCCUPIED" });
  const client = {
    invoke: async () => { throw error; },
    getInputEntity: async () => assert.fail("must not resolve a blocked phone"),
  } as unknown as Pick<TelegramClient, "invoke" | "getInputEntity">;
  await assert.rejects(resolveStoryPeer(client, { kind: "phone", value: "+251911234567" }, async () => {}), (e) => e === error);
});

test("rate limit spaces lookups by at least three seconds", () => {
  assert.equal(phoneLookupDelay(10_000, 10_000), 3100);
  assert.equal(phoneLookupDelay(10_000, 12_000), 1100);
  assert.equal(phoneLookupDelay(10_000, 13_100), 0);
  assert.equal(phoneLookupDelay(10_000, 20_000), 0);
});
