import { deleteExpired, runDaily, runHourly } from "./daily";
import { cors, RelayError, type Env } from "./http";
import { handleSend } from "./reports";
import { handleDelete, handleStatus } from "./status";
import { handleWebhook } from "./webhook";

const routes: Record<string, (request: Request, env: Env) => Promise<Response>> = {
  "/v1/reports": handleSend,
  "/v1/reports/status": handleStatus,
  "/v1/reports/delete": handleDelete,
  "/v1/github/webhook": handleWebhook,
};

/** Must match the times in wrangler.toml. */
const jobs: Record<string, (env: Env) => Promise<void>> = {
  "5 * * * *": runHourly,
  "35 3 * * *": runDaily,
  "35 4 * * *": deleteExpired,
};

export default {
  async fetch(request, env): Promise<Response> {
    const route = routes[new URL(request.url).pathname];
    if (route === undefined) return new Response(null, { status: 404 });
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          ...cors,
          "access-control-allow-methods": "POST",
          "access-control-allow-headers": "content-type",
          "access-control-max-age": "86400",
        },
      });
    }
    if (request.method !== "POST") {
      return new Response(null, { status: 405, headers: { ...cors, allow: "POST, OPTIONS" } });
    }
    try {
      return await route(request, env);
    } catch (error) {
      if (error instanceof RelayError) return error.toResponse();
      // Messages can quote the request, so only the kind of error is logged.
      console.error("unexpected failure", error instanceof Error ? error.name : typeof error);
      return new RelayError("github_unavailable").toResponse();
    }
  },

  async scheduled(controller, env): Promise<void> {
    const job = jobs[controller.cron];
    if (job === undefined) throw new Error(`No job for ${controller.cron}`);
    await job(env);
  },
} satisfies ExportedHandler<Env>;
