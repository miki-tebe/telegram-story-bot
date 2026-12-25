// Test-only entry point: production queue and API calls, mocked MTProto module.
import worker, { StoryJobs as ProductionStoryJobs } from "../src/index.ts";
import type { Env } from "../src/index.ts";

export class StoryJobs extends ProductionStoryJobs {
  override fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/test-check-due") {
      this.ctx.storage.sql.exec("UPDATE watched_users SET next_check = 0");
      return Promise.resolve(new Response("OK"));
    }
    return super.fetch(request);
  }
}

export default {
  ...worker,
  async fetch(request: Request, env: Env) {
    if (new URL(request.url).pathname === "/test-scheduled") {
      await env.STORY_JOBS.getByName("telegram-session-v1").fetch("https://jobs/test-check-due");
      await worker.scheduled({} as ScheduledController, env);
      return new Response("OK");
    }
    return worker.fetch(request, env);
  },
};
