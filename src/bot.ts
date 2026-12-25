import { videoUpload } from "./upload.ts";

export type InlineKeyboard = { text: string; callback_data?: string; switch_inline_query_chosen_chat?: {
  query: string; allow_user_chats?: boolean; allow_bot_chats?: boolean; allow_group_chats?: boolean;
} }[][];

export interface TelegramUpdate {
  update_id: number;
  callback_query?: { id: string; data?: string; inline_message_id?: string;
    from?: { id: number }; message?: { message_id: number; chat: { id: number; type: string } };
  };
  inline_query?: { id: string; query: string; offset: string };
  message?: { message_id: number; date: number; text?: string; chat: { id: number; type: string } };
}
export function isUpdate(value: unknown): value is TelegramUpdate {
  if (!value || typeof value !== "object") return false;
  const v = value as TelegramUpdate;
  if (!Number.isSafeInteger(v.update_id) || v.update_id < 0) return false;
  if (v.callback_query !== undefined) {
    const q = v.callback_query;
    if (!q || typeof q.id !== "string" || !q.id || (q.data !== undefined && typeof q.data !== "string")
      || (q.inline_message_id !== undefined && typeof q.inline_message_id !== "string")) return false;
  }
  if (v.inline_query !== undefined) {
    const q = v.inline_query;
    if (!q || typeof q.id !== "string" || !q.id || typeof q.query !== "string" || typeof q.offset !== "string") return false;
  }
  if (!v.message) return true;
  return typeof v.message === "object" && Number.isSafeInteger(v.message.message_id)
    && Number.isFinite(v.message.date) && !!v.message.chat
    && Number.isSafeInteger(v.message.chat.id) && typeof v.message.chat.type === "string"
    && (v.message.text === undefined || typeof v.message.text === "string");
}
export function usernameFrom(text: string): string | null {
  const match = /^@([a-z][a-z0-9_]{3,30}[a-z0-9])$/i.exec(text.trim());
  return match ? match[1] : null;
}
export type StoryTarget = { kind: "username" | "phone"; value: string; story?: { id: number; owner: string } };
export type ChatAction = "typing" | "upload_photo" | "upload_video";
export function storyTargetFrom(text: string): StoryTarget | null {
  const username = usernameFrom(text);
  if (username) return { kind: "username", value: username };
  // Require a country code; never guess one from a local number.
  const value = text.trim();
  if (!/^\+?[\d ()-]+$/.test(value)) return null;
  const digits = value.replace(/[+ ()-]/g, "");
  return /^[1-9]\d{6,14}$/.test(digits) ? { kind: "phone", value: `+${digits}` } : null;
}
export function acceptsMessage(update: TelegramUpdate, now = Date.now()): boolean {
  const m = update.message;
  return !!m && m.chat.type === "private" && typeof m.text === "string"
    && m.date * 1000 >= now - 600_000 && m.date * 1000 <= now + 60_000;
}
export class BotApiError extends Error {
  code: number;
  retryAfter: number;
  constructor(code: number, retryAfter = 0) {
    super(`Telegram Bot API error ${code}`); this.code = code; this.retryAfter = retryAfter;
  }
}
export class BotApi {
  private token: string;
  private request: typeof fetch;
  // Workers' native fetch requires the global receiver. Wrap it so calling
  // this.request() cannot bind native fetch to a BotApi instance.
  constructor(token: string, request: typeof fetch = (...args) => fetch(...args)) { this.token = token; this.request = request; }
  private async send(method: string, init: RequestInit): Promise<unknown> {
    // Never log this URL: it contains the bot token.
    const response = await this.request(`https://api.telegram.org/bot${this.token}/${method}`, {
      method: "POST", ...init,
    });
    const result = await response.json() as { ok: boolean; result?: unknown; error_code?: number; description?: string; parameters?: { retry_after?: number } };
    if (!response.ok || !result.ok) {
      // A restarted job may edit its saved status to the same text. Telegram
      // reports that harmless no-op as 400; it isn't a failed progress update.
      if (method === "editMessageText" && result.error_code === 400 && /message is not modified/i.test(result.description ?? "")) return;
      throw new BotApiError(result.error_code ?? response.status, result.parameters?.retry_after);
    }
    return result.result;
  }
  async call(method: string, body: Record<string, unknown> | FormData, timeoutMs = 45_000): Promise<unknown> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try { return await this.send(method, {
      signal: abort.signal,
      ...(body instanceof FormData ? { body } : {
        headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      }),
    }); } finally { clearTimeout(timer); }
  }
  async video(chat: number, chunks: AsyncIterable<Uint8Array>, size: number, name: string, signal: AbortSignal, caption?: string) {
    const abort = new AbortController();
    const combined = AbortSignal.any([signal, abort.signal]);
    const upload = videoUpload(chat, chunks, size, name, combined, caption);
    // Workers uses this stream's exact length for Content-Length. A regular
    // ReadableStream would use chunked transfer encoding instead.
    const fixed = new FixedLengthStream(upload.length);
    const pump = upload.body.pipeTo(fixed.writable, { signal: combined });
    try {
      const [result] = await Promise.all([
        this.send("sendVideo", { body: fixed.readable, headers: { "Content-Type": upload.contentType }, signal: combined }),
        pump,
      ]);
      return result;
    } finally {
      // Stop Telegram downloads if the upload fails or the receiver replies early.
      abort.abort();
      await pump.catch(() => {});
    }
  }
  text(chat: number, text: string, timeoutMs = 45_000) { return this.call("sendMessage", { chat_id: chat, text }, timeoutMs); }
  menu(chat: number, text: string, keyboard: InlineKeyboard) {
    return this.call("sendMessage", { chat_id: chat, text, reply_markup: { inline_keyboard: keyboard } });
  }
  editText(chat: number, message: number, text: string) {
    return this.call("editMessageText", { chat_id: chat, message_id: message, text }, 3000);
  }
  action(chat: number, action: ChatAction) { return this.call("sendChatAction", { chat_id: chat, action }, 2500); }
  media(chat: number, data: Uint8Array, video: boolean, name: string, caption?: string) {
    const form = new FormData(); const field = video ? "video" : "photo";
    form.set("chat_id", String(chat));
    form.set(field, new Blob([new Uint8Array(data).buffer], { type: video ? "video/mp4" : "image/jpeg" }), name);
    if (caption) form.set("caption", caption);
    if (video) form.set("supports_streaming", "true");
    return this.call(video ? "sendVideo" : "sendPhoto", form);
  }
}
export function safeError(error: unknown): string {
  if (error instanceof BotApiError) return `BOT_API_${error.code}`;
  const rpc = (error as { errorMessage?: unknown })?.errorMessage;
  return typeof rpc === "string" && /^[A-Z_0-9]+$/.test(rpc) ? rpc : "REQUEST_FAILED";
}
export function friendlyError(error: unknown): string {
  const code = safeError(error);
  if (/^PHONE_(NOT_OCCUPIED|NUMBER_INVALID)$/.test(code)) return "I couldn't find an account using that phone number. Check the country code; their privacy settings may prevent phone lookup.";
  if (/USERNAME|PEER_ID_INVALID|CHANNEL_INVALID/.test(code)) return "I couldn't find that username. Check it and try again.";
  return "Story downloads are temporarily unavailable. Please try again later.";
}

export function diagnosticError(error: unknown, secrets: string[]): string {
  const value = error instanceof Error ? `${error.name}: ${error.message}` : "Unknown error";
  return secrets.filter(Boolean).reduce((text, secret) => text.split(secret).join("[redacted]"), value).slice(0, 300);
}
