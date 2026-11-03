import { createLoginClient, createLoginErrorHandler, normalizePhone } from "./login-client.mjs";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { readFile, writeFile, chmod } from "node:fs/promises";

const apiId = Number(process.env.TELEGRAM_API_ID);
const apiHash = process.env.TELEGRAM_API_HASH;
if (!apiId || !apiHash) throw new Error("Set TELEGRAM_API_ID and TELEGRAM_API_HASH in .dev.vars first.");
if (!process.stdin.isTTY) throw new Error("Run npm run login in an interactive Terminal window.");
console.log("Telegram login — your session will be saved privately to .dev.vars.");
let muted = false;
const output = new Writable({ write(chunk, _encoding, callback) { if (!muted) process.stdout.write(chunk); callback(); } });
const rl = createInterface({ input: process.stdin, output, terminal: true });
async function prompt(label, hidden = false, trim = true) {
  if (hidden) process.stdout.write(label);
  muted = hidden;
  try {
    const answer = await rl.question(hidden ? "" : label);
    return trim ? answer.trim() : answer;
  }
  finally { muted = false; if (hidden) process.stdout.write("\n"); }
}
const client = createLoginClient(apiId, apiHash);
let connectionTimer;
function loginError(error) {
  const code = error?.errorMessage;
  if (typeof code === "string" && /^[A-Z_0-9]+$/.test(code)) {
    const wait = Number.isFinite(error.seconds) ? ` (wait ${error.seconds} seconds before retrying)` : "";
    return `Telegram login failed: ${code}${wait}`;
  }
  if (error?.code === "LOGIN_CONNECT_TIMEOUT") return "Telegram did not connect within 30 seconds. Check your connection and retry.";
  return "Telegram login failed. Check your connection and retry; no session was saved.";
}
try {
  // Ask before making network requests so startup never looks like a silent hang.
  let phone;
  while (!phone) {
    phone = normalizePhone(await prompt("Telegram phone number (include country code; + is optional): "));
    if (!phone) console.log("Enter your phone number with its country code. Spaces and a leading + are allowed.");
  }
  console.log("Connecting to Telegram (up to 30 seconds)...");
  await Promise.race([
    client.connect(),
    new Promise((_, reject) => {
      connectionTimer = setTimeout(() => reject(Object.assign(new Error(), { code: "LOGIN_CONNECT_TIMEOUT" })), 30_000);
    }),
  ]);
  clearTimeout(connectionTimer);
  console.log("Connected. Requesting your Telegram login code...");
  await client.start({
    phoneNumber: async () => phone,
    phoneCode: (viaApp) => {
      console.log(viaApp ? "Check the Telegram app for your code." : "Check the login-code delivery method shown by Telegram.");
      return prompt("Telegram login code (typing is hidden): ", true);
    },
    // Passwords are exact: preserve leading/trailing spaces if the user set them.
    password: () => prompt("Telegram two-step verification password (typing is hidden): ", true, false),
    emailAddress: () => prompt("Telegram verification email: "),
    emailVerification: async () => ({ code: await prompt("Email verification code: ", true) }),
    onError: createLoginErrorHandler(),
  });
  const session = client.session.save();
  let contents = await readFile(".dev.vars", "utf8");
  const line = `TELEGRAM_SESSION=${session}`;
  contents = /^TELEGRAM_SESSION=.*$/m.test(contents) ? contents.replace(/^TELEGRAM_SESSION=.*$/m, () => line) : `${contents}\n${line}\n`;
  await writeFile(".dev.vars", contents, { mode: 0o600 });
  await chmod(".dev.vars", 0o600);
  console.log("New session saved privately to .dev.vars. Do not share this file.");
} catch (error) {
  console.error(loginError(error));
  process.exitCode = 1;
} finally {
  clearTimeout(connectionTimer);
  rl.close();
  await client.destroy();
}
