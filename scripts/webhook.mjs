import { registerCommands } from "./commands.mjs";

const baseUrl = process.argv[2];
if (!baseUrl || !/^https:\/\//.test(baseUrl)) throw new Error("Usage: npm run webhook -- https://your-worker.workers.dev");
const token = process.env.TELEGRAM_BOT_TOKEN; const secret = process.env.WEBHOOK_SECRET;
if (!token || !secret) throw new Error("Set TELEGRAM_BOT_TOKEN and WEBHOOK_SECRET in .dev.vars");
const response = await fetch(`https://api.telegram.org/bot${token}/setWebhook`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ url: `${baseUrl.replace(/\/$/, "")}/webhook`, secret_token: secret, allowed_updates: ["message", "inline_query", "callback_query"], max_connections: 1 }),
});
const result = await response.json();
if (!result.ok) throw new Error(`Webhook configuration failed (${result.error_code})`);
console.log("Telegram webhook configured.");
await registerCommands(token);
