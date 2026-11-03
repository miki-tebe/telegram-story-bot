import { Api } from "teleproto";
import type { TelegramClient } from "teleproto";
import type { StoryTarget } from "./bot.ts";

export async function resolveStoryPeer(
  client: Pick<TelegramClient, "invoke" | "getInputEntity">,
  target: StoryTarget,
  beforePhoneLookup: () => Promise<void>,
) {
  if (target.kind === "username") return client.getInputEntity(target.value);
  await beforePhoneLookup();
  const result = await client.invoke(new Api.contacts.ResolvePhone({ phone: target.value }));
  // Use the returned user's access hash, without importing or modifying contacts.
  return client.getInputEntity(result.users[0] ?? result.peer);
}

export function phoneLookupDelay(lastLookup: number, now: number): number {
  return Math.max(0, lastLookup + 3100 - now);
}
