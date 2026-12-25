import { pathToFileURL } from "node:url";

const scope = { type: "all_private_chats" };
const commands = [
  { command: "start", description: "Open the bot" },
  { command: "help", description: "See how to get, share, and follow stories" },
  { command: "subscriptions", description: "See the accounts you follow" },
  { command: "subscribe", description: "Follow an account. Add its @username." },
  { command: "unsubscribe", description: "Unfollow an account. Add its @username." },
];

export async function registerCommands(token) {
  if (!token) throw new Error("Set TELEGRAM_BOT_TOKEN in .dev.vars.");
  const telegram = async (method, body) => {
    let result;
    try {
      const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(12_000),
      });
      result = await response.json();
    } catch {
      throw new Error(`Could not reach Telegram for ${method}.`);
    }
    if (!result.ok) throw new Error(`Telegram rejected ${method} (${result.error_code}).`);
    return result.result;
  };
  await telegram("setMyCommands", { scope, commands });
  const registered = await telegram("getMyCommands", { scope });
  if (registered.length !== commands.length || commands.some(({ command, description }, index) =>
    registered[index].command !== command || registered[index].description !== description)) {
    throw new Error("Telegram returned a different command menu.");
  }
  console.log(`Telegram private-chat commands verified: ${commands.map(({ command }) => `/${command}`).join(", ")}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await registerCommands(process.env.TELEGRAM_BOT_TOKEN);
}
