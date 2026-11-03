import { test } from "node:test";
import assert from "node:assert/strict";
import { Api } from "teleproto";
import { PhoneMigrateError } from "teleproto/errors";
import { createLoginClient, createLoginErrorHandler, normalizePhone } from "../scripts/login-client.mjs";

test("normalizes international numbers with or without + and rejects blank input", () => {
  for (const phone of ["+12025550123", "12025550123", " +1 (202) 555-0123 "]) {
    assert.equal(normalizePhone(phone), "+12025550123");
  }
  for (const phone of ["", " ", "hello", "+", "0123456789", "+1234567890123456"]) {
    assert.equal(normalizePhone(phone), null);
  }
});

test("retries incorrect two-step passwords twice and stops on the third failure", () => {
  const notices: string[] = [];
  const handler = createLoginErrorHandler((text: string) => notices.push(text));
  const error = { errorMessage: "PASSWORD_HASH_INVALID" };
  assert.equal(handler(error), false);
  assert.equal(handler(error), false);
  assert.throws(() => handler(error), (e) => e === error);
  assert.equal(notices.length, 2);
});

test("does not retry rate limits or unrelated login failures", () => {
  const handler = createLoginErrorHandler(() => assert.fail("Unexpected retry"));
  const error = { errorMessage: "FLOOD_WAIT_60" };
  assert.throws(() => handler(error), (e) => e === error);
});

test("login client follows PHONE_MIGRATE_4 and resends the code request without network access", async () => {
  const client = createLoginClient(12345, "a".repeat(32));
  const request = new Api.auth.SendCode({
    phoneNumber: "+12025550123", apiId: 12345, apiHash: "a".repeat(32), settings: new Api.CodeSettings({}),
  });
  const response = new Api.auth.SentCode({ type: new Api.auth.SentCodeTypeApp({ length: 5 }), phoneCodeHash: "test" });
  let requests = 0;
  const switched: number[] = [];
  client._sender = {
    userDisconnected: false,
    addStateToQueue(state) {
      requests++;
      if (requests === 1) state.reject(new PhoneMigrateError({ capture: 4, request }));
      else state.resolve(response);
    },
  };
  client._connectedDeferred.resolve();
  client.isUserAuthorized = async () => false;
  client._switchDC = async (dc: number) => { switched.push(dc); return true; };
  try {
    assert.equal(await client.invoke(request), response);
    assert.deepEqual(switched, [4]);
    assert.equal(requests, 2);
  } finally {
    client._sender = undefined;
    await client.destroy();
  }
});
