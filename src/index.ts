import { runDaily, runHourly } from "./daily";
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

/** Must match the hourly entry in wrangler.toml. */
const hourly = "5 * * * *";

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
    if (controller.cron === hourly) await runHourly(env);
    else await runDaily(env);
  },
} satisfies ExportedHandler<Env>;
