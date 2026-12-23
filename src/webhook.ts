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
  const time = now();
  // updated_at tells a daily job under way that it knows less than this.
  const update = (columns: string) =>
    env.DB.prepare(
      `UPDATE reports SET ${columns} updated_at = ?1
       WHERE status = 'published' AND issue_number = ?2`,
    ).bind(time, issue.number);
  const issues = JSON.stringify([issue.number]);
  const isBlockLabel = label?.name === blockedLabel;
  if (action === "closed" || action === "deleted" || action === "transferred") {
    await update("issue_state = 'closed', closed_at = COALESCE(closed_at, ?1),").run();
  } else if (action === "reopened") {
    await update("issue_state = 'open', closed_at = NULL,").run();
  } else if (action === "labeled" && isBlockLabel) {
    await env.DB.batch([
      env.DB.prepare(blockOpenersSql).bind(issues, time, time + 1),
      update(""),
    ]);
  } else if (action === "unlabeled" && isBlockLabel) {
    await env.DB.batch([env.DB.prepare(unblockOpenersSql).bind(issues, time + 1), update("")]);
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
