import { BotApiError } from "./bot.ts";
import type { BotApi, ChatAction } from "./bot.ts";

// Status calls are best effort and independent of media delivery/retry state.
// Keep one editable message and refresh Telegram's short-lived action indicator.
export class ChatProgress {
  private bot: Pick<BotApi, "text" | "editText" | "action">;
  private chat: number;
  private message?: number;
  private save: (message: number) => Promise<void>;
  private text = "Checking active public stories…";
  private action: ChatAction = "typing";
  private displayed = "";
  private nextEdit = 0;
  private pauseUntil = 0;
  private lastAction?: ChatAction;
  private lastActionAt = -Infinity;
  private stopped = false;
  private timer?: ReturnType<typeof setTimeout>;
  private inFlight?: Promise<void>;
  constructor(bot: Pick<BotApi, "text" | "editText" | "action">, chat: number,
    message?: number, save: (message: number) => Promise<void> = async () => {}) {
    this.bot = bot; this.chat = chat; this.message = message; this.save = save;
  }
  async start() {
    await this.refresh();
    this.schedule();
  }
  async stage(text: string, action: ChatAction) {
    if (this.stopped) return;
    this.text = text; this.action = action;
    await this.inFlight;
    await this.refresh();
  }
  private failed(error: unknown) {
    const delay = error instanceof BotApiError && error.code === 429 ? Math.max(4000, error.retryAfter * 1000) : 4000;
    this.pauseUntil = Math.max(this.pauseUntil, Date.now() + delay);
  }
  private async update(text: string, force = false) {
    if (text === this.displayed || Date.now() < this.pauseUntil || (!force && Date.now() < this.nextEdit)) return false;
    this.nextEdit = Date.now() + 2000;
    try {
      if (this.message) await this.bot.editText(this.chat, this.message, text);
      else {
        const result = await this.bot.text(this.chat, text, 3000) as { message_id?: number } | undefined;
        if (Number.isSafeInteger(result?.message_id) && result!.message_id! > 0) {
          this.message = result!.message_id;
          await this.save(this.message!);
        }
      }
      this.displayed = text;
      return true;
    } catch (error) { this.failed(error); return false; }
  }
  private refresh(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      const changed = await this.update(this.text);
      // Sending a message can clear the action, so refresh it afterwards.
      if (!this.stopped && Date.now() >= this.pauseUntil
          && (changed || this.lastAction !== this.action || Date.now() - this.lastActionAt >= 4000)) {
        try {
          const action = this.action; const started = Date.now();
          await this.bot.action(this.chat, action);
          this.lastAction = action; this.lastActionAt = started;
        }
        catch (error) { this.failed(error); }
      }
    })().finally(() => { this.inFlight = undefined; });
    return this.inFlight;
  }
  private schedule() {
    if (this.stopped) return;
    const now = Date.now();
    const delay = now < this.pauseUntil ? Math.min(4000, this.pauseUntil - now)
      : Number.isFinite(this.lastActionAt) ? Math.max(250, this.lastActionAt + 4000 - now) : 4000;
    this.timer = setTimeout(() => {
      void this.refresh().finally(() => this.schedule());
    }, delay);
  }
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await this.inFlight;
  }
  async finish(text: string) {
    await this.stop();
    await this.update(text, true);
  }
}

export function completionText(sent: number, skipped: number, uncertain: number): string {
  const parts = [sent ? `Done — sent ${sent} ${sent === 1 ? "story" : "stories"}.` : uncertain ? "No additional files were sent." : "No files were sent."];
  if (skipped) parts.push(`${skipped} ${skipped === 1 ? "story was" : "stories were"} skipped because the file size or format isn't supported.`);
  if (uncertain) parts.push("An earlier upload was interrupted and may already be in this chat. I skipped resending it to avoid duplicates. If a story is missing, send the username or number again.");
  return parts.join(" ");
}
