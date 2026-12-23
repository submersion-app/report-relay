import { blockOpenersSql, unblockOpenersSql } from "./blocks";
import { blockedLabel } from "./github";
import { hmacKey } from "./hash";
import { now, readText, type Env } from "./http";

interface IssueEvent {
  action: string;
  issue: { number: number };
  label?: { name: string };
  repository: { full_name: string };
}

/** Keeps the records in step with GitHub. The daily job catches lost events. */
export async function handleWebhook(request: Request, env: Env): Promise<Response> {
  const body = await readText(request, 1024 * 1024);
  if (!(await isSigned(env, body, request.headers.get("x-hub-signature-256")))) {
    return new Response(null, { status: 401 });
  }
  if (request.headers.get("x-github-event") === "issues") {
    const event = JSON.parse(body) as IssueEvent;
    const ours = event.repository.full_name.toLowerCase() === env.GITHUB_REPOSITORY.toLowerCase();
    if (ours) await apply(env, event);
  }
  return new Response(null, { status: 204 });
}

async function apply(env: Env, { action, issue, label }: IssueEvent): Promise<void> {
  const issues = JSON.stringify([issue.number]);
  switch (action) {
    case "closed":
    case "deleted":
    case "transferred":
      await env.DB.prepare(
        `UPDATE reports SET issue_state = 'closed', closed_at = COALESCE(closed_at, ?)
         WHERE status = 'published' AND issue_number = ?`,
      )
        .bind(now(), issue.number)
        .run();
      break;
    case "reopened":
      await env.DB.prepare(
        `UPDATE reports SET issue_state = 'open', closed_at = NULL
         WHERE status = 'published' AND issue_number = ?`,
      )
        .bind(issue.number)
        .run();
      break;
    case "labeled":
      if (label?.name === blockedLabel) {
        await env.DB.prepare(blockOpenersSql).bind(issues, now()).run();
      }
      break;
    case "unlabeled":
      if (label?.name === blockedLabel) {
        await env.DB.prepare(unblockOpenersSql).bind(issues).run();
      }
  }
}

async function isSigned(env: Env, body: string, header: string | null): Promise<boolean> {
  const hex = /^sha256=([0-9a-f]{64})$/.exec(header ?? "")?.[1];
  if (hex === undefined || !env.GITHUB_WEBHOOK_SECRET) return false;
  const signature = Uint8Array.from(hex.match(/../g)!, (pair) => parseInt(pair, 16));
  const key = await hmacKey(env.GITHUB_WEBHOOK_SECRET, "verify");
  // verify() compares in constant time.
  return crypto.subtle.verify("HMAC", key, signature, new TextEncoder().encode(body));
}
