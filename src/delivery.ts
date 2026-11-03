import { BotApiError } from "./bot.ts";

// Telegram uploads have no idempotency key. Reserve each story durably before
// sending; a crash with an outstanding reservation means delivery is uncertain.
export class DeliveryJournal {
  private storage: DurableObjectStorage;
  constructor(storage: DurableObjectStorage) {
    this.storage = storage;
    storage.sql.exec("CREATE TABLE IF NOT EXISTS pending_uploads (job INTEGER NOT NULL, story INTEGER NOT NULL, PRIMARY KEY (job, story))");
  }
  pending(job: number): number[] {
    return this.storage.sql.exec<{ story: number }>("SELECT story FROM pending_uploads WHERE job = ?", job).toArray().map((row) => row.story);
  }
  async deliver(job: number, story: number, sent: number[], upload: () => Promise<unknown>): Promise<"sent" | "uncertain"> {
    if (sent.includes(story)) return "sent";
    if (this.pending(job).includes(story)) return "uncertain";
    this.storage.sql.exec("INSERT INTO pending_uploads VALUES (?, ?)", job, story);
    await this.storage.sync();
    try { await upload(); }
    catch (error) {
      // An explicit rate-limit rejection can be retried. A lost response or
      // server error may occur after Telegram accepted the file; keep the marker.
      if (error instanceof BotApiError && error.code === 429) {
        this.storage.sql.exec("DELETE FROM pending_uploads WHERE job = ? AND story = ?", job, story);
        await this.storage.sync();
      }
      throw error;
    }
    const confirmed = [...sent, story];
    this.storage.transactionSync(() => {
      this.storage.sql.exec("UPDATE jobs SET sent = ? WHERE id = ?", JSON.stringify(confirmed), job);
      this.storage.sql.exec("DELETE FROM pending_uploads WHERE job = ? AND story = ?", job, story);
    });
    await this.storage.sync();
    sent.push(story);
    return "sent";
  }
  finish(job: number) {
    this.storage.transactionSync(() => {
      this.storage.sql.exec("DELETE FROM pending_uploads WHERE job = ?", job);
      this.storage.sql.exec("DELETE FROM jobs WHERE id = ?", job);
    });
  }
}
