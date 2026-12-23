import { blockOpenersSql, unblockOpenersSql } from "./blocks";
import { blockedLabel, GitHub, type Issue } from "./github";
import { now, type Env } from "./http";
import { lookUp, markPublished, type ReportRow } from "./reports";

const day = 86400;
const retentionSeconds = 30 * day;

// The free plan allows 50 requests and 50 database queries in one run.
const maxCalls = 40;
const maxLookups = 5;

/** Runs hourly so that no hash of an address outlives 24 hours. */
export async function runHourly(env: Env): Promise<void> {
  await env.DB.prepare("DELETE FROM rate_counts WHERE expires_at <= ?").bind(now()).run();
}

export async function runDaily(env: Env): Promise<void> {
  const github = new GitHub(env, maxCalls);
  await settlePending(env, github);
  await compareIssues(env, github);
  // Last, so that a reopening the webhook missed still saves its record.
  await deleteExpired(env);
}

/** Finds out what became of sends whose answer never came. */
async function settlePending(env: Env, github: GitHub): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM reports WHERE status = 'pending' AND checked_at = 0 AND created_at <= ?
     ORDER BY created_at LIMIT ?`,
  )
    .bind(now() - day, maxLookups)
    .all<ReportRow>();
  for (const row of results) {
    if (github.calls >= maxCalls / 2) return;
    try {
      const posted = await lookUp(github, row);
      if (posted === null) {
        await env.DB.prepare("UPDATE reports SET checked_at = ? WHERE report_id = ?")
          .bind(now(), row.report_id)
          .run();
      } else {
        await markPublished(env, row.report_id, posted);
      }
    } catch (error) {
      logFailure(error);
    }
  }
}

/** Applies the states and labels that the webhook missed. */
async function compareIssues(env: Env, github: GitHub): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT issue_number FROM (
       SELECT issue_number, checked_at FROM reports WHERE status = 'published'
       UNION ALL SELECT issue_number, checked_at FROM blocks WHERE comment_id IS NULL)
     GROUP BY issue_number ORDER BY MIN(checked_at), issue_number LIMIT ?`,
  )
    .bind(maxCalls)
    .all<{ issue_number: number }>();

  const tried: number[] = [];
  const issues = new Map<number, Issue | "gone">();
  for (const { issue_number: number } of results) {
    if (github.isSpent) break;
    try {
      issues.set(number, await github.getIssue(number));
    } catch (error) {
      logFailure(error);
    }
    tried.push(number);
  }

  const where = (test: (issue: Issue | "gone") => boolean) =>
    JSON.stringify([...issues].filter(([, issue]) => test(issue)).map(([number]) => number));
  const isClosed = (issue: Issue | "gone") => issue === "gone" || issue.state === "closed";
  const isBlocked = (issue: Issue | "gone") =>
    issue !== "gone" && issue.labels.includes(blockedLabel);
  const listed = "issue_number IN (SELECT value FROM json_each(?1))";
  const time = now();
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE reports SET issue_state = 'closed', closed_at = COALESCE(closed_at, ?2)
       WHERE status = 'published' AND ${listed}`,
    ).bind(where(isClosed), time),
    env.DB.prepare(
      `UPDATE reports SET issue_state = 'open', closed_at = NULL
       WHERE status = 'published' AND ${listed}`,
    ).bind(where((issue) => !isClosed(issue))),
    env.DB.prepare(blockOpenersSql).bind(where(isBlocked), time),
    // An issue that is gone has no label to read, so its block stays.
    env.DB.prepare(unblockOpenersSql).bind(where((issue) => issue !== "gone" && !isBlocked(issue))),
    // Failed ones too, or they would stand first in line every day.
    env.DB.prepare(
      `UPDATE reports SET checked_at = ?2 WHERE status = 'published' AND ${listed}`,
    ).bind(JSON.stringify(tried), time),
    env.DB.prepare(`UPDATE blocks SET checked_at = ?2 WHERE ${listed}`).bind(
      JSON.stringify(tried),
      time,
    ),
  ]);
}

async function deleteExpired(env: Env): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM reports WHERE closed_at <= ?1 OR removed_at <= ?1
       OR (status = 'pending' AND created_at <= ?1)`,
  )
    .bind(now() - retentionSeconds)
    .run();
}

function logFailure(error: unknown): void {
  console.error("daily job", error instanceof Error ? error.name : typeof error);
}
