import { blockOpenersSql, unblockOpenersSql } from "./blocks";
import { blockedLabel, GitHub, type Issue } from "./github";
import { now, type Env } from "./http";
import { logRetentionSeconds } from "./logs";
import { lookUp, markPublished, type ReportRow } from "./reports";

const day = 86400;
const retentionSeconds = 30 * day;

// The free plan allows 50 requests and 50 database queries in one run.
const maxCalls = 40;
const maxLookups = 5;
/** Issues between two saves, so a run that is cut short keeps its progress. */
const chunk = 10;

/** Runs hourly so that no hash of an address outlives 24 hours, and no log 90 days. */
export async function runHourly(env: Env): Promise<void> {
  const time = now();
  await env.DB.prepare("DELETE FROM rate_counts WHERE expires_at <= ?").bind(time).run();
  // An hour early, because the next run may be the first one past the limit.
  await env.DB.prepare("DELETE FROM logs WHERE created_at <= ?")
    .bind(time - logRetentionSeconds + 3600)
    .run();
}

/** Compares the records with GitHub, for webhooks and answers that got lost. */
export async function runDaily(env: Env): Promise<void> {
  const github = new GitHub(env, maxCalls);
  const start = now();
  for (const step of [settlePending, compareChanged, compareOldestChecked]) {
    try {
      await step(env, github, start);
    } catch (error) {
      logFailure(error);
    }
  }
}

/**
 * Runs an hour after the comparison, so that a reopening the webhook missed
 * still saves its record, and on its own, so that nothing can hold it up.
 */
export async function deleteExpired(env: Env): Promise<void> {
  await env.DB.prepare(
    `DELETE FROM reports WHERE closed_at <= ?1 OR removed_at <= ?1
       OR (status = 'pending' AND created_at <= ?1)`,
  )
    .bind(now() - retentionSeconds)
    .run();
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

type Found = Map<number, Issue | "gone">;

/** The relay's own issues that changed lately, all in one request. */
async function compareChanged(env: Env, github: GitHub, start: number): Promise<void> {
  // Three days, so that one or two failed runs lose nothing.
  const issues = await github.recentlyChanged(start - 3 * day);
  const found: Found = new Map(issues.map((issue) => [issue.number, issue]));
  await save(env, start, found, [...found.keys()]);
}

/**
 * The others in turn: issues people opened on GitHub that hold a report as a
 * comment, and issues that are gone and so in no list.
 */
async function compareOldestChecked(env: Env, github: GitHub, start: number): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT issue_number FROM (
       SELECT issue_number, checked_at FROM reports WHERE status = 'published'
       UNION ALL SELECT issue_number, checked_at FROM blocks WHERE comment_id IS NULL)
     GROUP BY issue_number HAVING MIN(checked_at) < ?
     ORDER BY MIN(checked_at), issue_number LIMIT ?`,
  )
    .bind(start, maxCalls)
    .all<{ issue_number: number }>();

  let found: Found = new Map();
  let tried: number[] = [];
  for (const { issue_number: number } of results) {
    if (github.isSpent) break;
    try {
      found.set(number, await github.getIssue(number));
    } catch (error) {
      logFailure(error);
    }
    // Failed ones too, or they would stand first in line every day.
    tried.push(number);
    if (tried.length === chunk) {
      await save(env, start, found, tried);
      found = new Map();
      tried = [];
    }
  }
  if (tried.length > 0) await save(env, start, found, tried);
}

/** Applies what GitHub said, except where a webhook has said more since. */
async function save(env: Env, start: number, found: Found, tried: number[]): Promise<void> {
  const where = (test: (issue: Issue | "gone") => boolean) =>
    JSON.stringify([...found].filter(([, issue]) => test(issue)).map(([number]) => number));
  const isClosed = (issue: Issue | "gone") => issue === "gone" || issue.state === "closed";
  const isBlocked = (issue: Issue | "gone") =>
    issue !== "gone" && issue.labels.includes(blockedLabel);
  const listed = "issue_number IN (SELECT value FROM json_each(?1))";
  const stale = `status = 'published' AND updated_at < ?2 AND ${listed}`;
  const all = JSON.stringify(tried);
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE reports SET issue_state = 'closed', closed_at = COALESCE(closed_at, ?2)
       WHERE ${stale}`,
    ).bind(where(isClosed), start),
    env.DB.prepare(
      `UPDATE reports SET issue_state = 'open', closed_at = NULL WHERE ${stale}`,
    ).bind(where((issue) => !isClosed(issue)), start),
    env.DB.prepare(blockOpenersSql).bind(where(isBlocked), start, start),
    // An issue that is gone has no label to read, so its block stays.
    env.DB.prepare(unblockOpenersSql).bind(
      where((issue) => issue !== "gone" && !isBlocked(issue)),
      start,
    ),
    env.DB.prepare(
      `UPDATE reports SET checked_at = ?2 WHERE status = 'published' AND ${listed}`,
    ).bind(all, start),
    env.DB.prepare(`UPDATE blocks SET checked_at = ?2 WHERE ${listed}`).bind(all, start),
  ]);
}

function logFailure(error: unknown): void {
  console.error("daily job", error instanceof Error ? error.name : typeof error);
}
