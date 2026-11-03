// Test-only Worker: exercises real SQLite storage and output synchronization.
import { DurableObject } from "cloudflare:workers";
import { DeliveryJournal } from "../src/delivery.ts";
import { BotApi, safeError } from "../src/bot.ts";

export class DeliveryProbe extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS jobs (id INTEGER PRIMARY KEY, sent TEXT NOT NULL DEFAULT '[]')");
    for (const id of [1, 2, 3, 4]) ctx.storage.sql.exec("INSERT OR IGNORE INTO jobs (id) VALUES (?)", id);
  }
  async fetch(request: Request) {
    // A fresh journal for every call models a restart with no in-memory state.
    const journal = new DeliveryJournal(this.ctx.storage);
    const action = new URL(request.url).pathname;
    const job = action.startsWith("/rate") ? 3 : action.startsWith("/confirmed") ? 2 : action.startsWith("/server") ? 4 : 1;
    const sent = JSON.parse(this.ctx.storage.sql.exec<{ sent: string }>("SELECT sent FROM jobs WHERE id = ?", job).one().sent) as number[];
    let outcome: string;
    try {
      if (action === "/finish") {
        journal.finish(job);
        return Response.json({ pending: journal.pending(job), jobs: this.ctx.storage.sql.exec("SELECT id FROM jobs WHERE id = ?", job).toArray().length });
      }
      outcome = await journal.deliver(job, job + 6, sent, async () => {
        await new BotApi("test").call("sendVideo", { chat_id: 5, video: job === 3 ? "rate-test" : job === 4 ? "server-test" : "test-file" });
        if (action === "/accepted-interrupted") throw new Error("Simulated reset after Telegram accepted the file");
      });
    } catch (error) { outcome = safeError(error); }
    return Response.json({ outcome, pending: journal.pending(job), sent });
  }
}
export default {
  fetch(request: Request, env: { PROBE: DurableObjectNamespace }) {
    return env.PROBE.getByName("test").fetch(request);
  },
};
