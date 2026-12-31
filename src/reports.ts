import { formatReport, reportReference } from "./format";
import { GitHub, GitHubRefused, publicUrl, type Posted } from "./github";
import { hmac } from "./hash";
import { json, now, readJson, RelayError, type Env } from "./http";
import { checkLimits, countRequest, giveBack, isRemovedSql } from "./limits";
import { checkLog, hasRoomSql, logStatement } from "./logs";
import { parseReport, type Report } from "./validate";

export interface ReportRow {
  report_id: string;
  token_hash: string | null;
  installation_hash: string;
  text_hash: string;
  kind: "bug" | "change";
  issue_number: number | null;
  comment_id: number | null;
  is_comment: number;
  status: "pending" | "published";
  issue_state: "open" | "closed";
  /** When it was last sent. */
  created_at: number;
  updated_at: number;
  checked_at: number;
  closed_at: number | null;
  removed_at: number | null;
}

/** Room for a report and a sealed log in base64. */
const maxRequest = 1024 * 1024;

/** How long a send may still be on its way to GitHub. */
const pendingSeconds = 60;

export async function handleSend(request: Request, env: Env): Promise<Response> {
  const addressHash = await countRequest(request, env);
  const report = parseReport(await readJson(request, maxRequest));
  const text = await formatReport(report);
  if (text.hash !== report.textHash) throw new RelayError("text_mismatch");

  const tokenHash = await hmac(env, "token", report.token);
  const installationHash = await hmac(env, "installation", report.installationId);
  const { blocked, removed } = (await env.DB.prepare(
    `SELECT EXISTS (SELECT 1 FROM blocks WHERE installation_hash = ?1) AS blocked,
       ${isRemovedSql} AS removed`,
  )
    .bind(installationHash, tokenHash)
    .first<{ blocked: number; removed: number }>())!;
  if (blocked === 1) throw new RelayError("blocked");
  if (removed === 1) throw new RelayError("invalid", "token");

  const github = new GitHub(env);
  const row = await env.DB.prepare("SELECT * FROM reports WHERE report_id = ?")
    .bind(report.reportId)
    .first<ReportRow>();
  // The record's updated_at while it is this request's to change. Another
  // request may take over after a minute.
  let turn: number | null = null;
  if (row === null) {
    await checkLimits(env, installationHash, addressHash);
  } else {
    if (row.token_hash !== tokenHash) throw new RelayError("invalid", "token");
    if (row.status === "published") return published(env, row);
    turn = await takeTurn(env, row);
    const posted = await lookUp(github, row);
    if (posted !== null) {
      await markPublished(env, row.report_id, posted);
      return published(env, {
        text_hash: row.text_hash,
        issue_number: posted.issueNumber,
        comment_id: posted.commentId,
      });
    }
  }

  // Undoes what this request did, unless the report is public or may be.
  const release = async () => {
    if (turn !== null) await deletePending(env, report.reportId, turn);
    // A retry goes on using the place that the first send took.
    if (row === null) await giveBack(env, installationHash, addressHash);
  };
  let mayBePublic = false;
  try {
    const { target } = report;
    if (report.log !== null) await checkLog(env, report.reportId, report.log);
    if (target.type === "comment") {
      const issue = await github.getIssue(target.issueNumber);
      if (issue === "gone" || !issue.takesComments) throw new RelayError("target_closed");
    }
    if (report.githubUsername !== "" && !(await github.userExists(report.githubUsername))) {
      throw new RelayError("invalid", "githubUsername");
    }
    if (target.type === "undecided") {
      const issues = await github.searchOpenIssues(text.title).catch(() => []);
      if (issues.length > 0) {
        await release();
        return json(200, { result: "similar", issues });
      }
    }
    turn = await writePending(env, report, turn, tokenHash, installationHash);
    // Another request with the same report came first, or a Remove did.
    if (turn === null) throw new RelayError("github_unavailable");
    mayBePublic = true;
    const posted = await post(github, report, text);
    await markPublished(env, report.reportId, posted);
    return published(env, {
      text_hash: text.hash,
      issue_number: posted.issueNumber,
      comment_id: posted.commentId,
    });
  } catch (error) {
    if (!mayBePublic || error instanceof GitHubRefused) {
      await release();
    }
    throw error;
  }
}

/**
 * Lets this request settle a send whose answer was lost, unless the send may
 * still be on its way or another retry is at it. Returns the new updated_at.
 */
async function takeTurn(env: Env, row: ReportRow): Promise<number> {
  const time = now();
  if (time - row.updated_at < pendingSeconds) throw new RelayError("github_unavailable");
  const { meta } = await env.DB.prepare(
    `UPDATE reports SET updated_at = ?1
     WHERE report_id = ?2 AND status = 'pending' AND updated_at = ?3`,
  )
    .bind(time, row.report_id, row.updated_at)
    .run();
  if (meta.changes === 0) throw new RelayError("github_unavailable");
  return time;
}

/** Looks on GitHub for the report behind a pending record. */
export function lookUp(github: GitHub, row: ReportRow): Promise<Posted | null> {
  return github.findByReference(
    reportReference(row.report_id),
    // GitHub's clock may be a little behind.
    row.created_at - 60,
    row.is_comment === 1 ? row.issue_number : null,
  );
}

export async function markPublished(env: Env, reportId: string, posted: Posted): Promise<void> {
  const time = now();
  await env.DB.prepare(
    `UPDATE reports SET status = 'published', issue_number = ?, comment_id = ?, issue_state = ?,
       closed_at = ?, updated_at = ? WHERE report_id = ?`,
  )
    .bind(
      posted.issueNumber,
      posted.commentId,
      posted.state,
      posted.state === "closed" ? time : null,
      time,
      reportId,
    )
    .run();
}

/**
 * Records the send before GitHub hears of it, together with its log. Null when
 * another one did, or when the report was removed meanwhile. Throws when other
 * logs have taken the space since [checkLog].
 */
async function writePending(
  env: Env,
  report: Report,
  turn: number | null,
  tokenHash: string,
  installationHash: string,
): Promise<number | null> {
  const time = now();
  const issue = report.target.type === "comment" ? report.target.issueNumber : null;
  const isComment = issue === null ? 0 : 1;
  const { reportId, log } = report;
  const space = log === null ? [] : [log.length, Number(env.LOG_STORAGE_BYTES)];
  const statement =
    turn === null
      ? env.DB.prepare(
          `INSERT INTO reports (report_id, token_hash, installation_hash, text_hash, kind,
             issue_number, is_comment, status, created_at, updated_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?8 WHERE NOT ${isRemovedSql}
             ${log === null ? "" : `AND ${hasRoomSql("?1")}`}
           ON CONFLICT DO NOTHING`,
        ).bind(
          reportId,
          tokenHash,
          installationHash,
          report.textHash,
          report.kind,
          issue,
          isComment,
          time,
          ...space,
        )
      : env.DB.prepare(
          `UPDATE reports SET text_hash = ?1, kind = ?2, issue_number = ?3, is_comment = ?4,
             created_at = ?5, updated_at = ?5, checked_at = 0
           WHERE report_id = ?6 AND status = 'pending' AND updated_at = ?7 AND token_hash = ?8
             ${log === null ? "" : `AND ${hasRoomSql("?6")}`}`,
        ).bind(
          report.textHash,
          report.kind,
          issue,
          isComment,
          time,
          reportId,
          turn,
          tokenHash,
          ...space,
        );
  // Only a record that was there before can have a log to take away.
  const statements =
    log === null && turn === null
      ? [statement]
      : [statement, logStatement(env, { reportId, time, log })];
  const [written] = await env.DB.batch(statements);
  if (written!.meta.changes > 0) return time;
  const other = await env.DB.prepare(
    "SELECT 1 FROM reports WHERE report_id = ?1 AND updated_at IS NOT ?2",
  )
    .bind(reportId, turn)
    .first();
  if (other === null && log !== null) await checkLog(env, reportId, log);
  return null;
}

async function post(
  github: GitHub,
  report: Report,
  text: { title: string; body: string },
): Promise<Posted> {
  if (report.target.type === "comment") {
    const { issueNumber } = report.target;
    const commentId = await github.createComment(issueNumber, text.title, text.body);
    return { issueNumber, commentId, state: "open" };
  }
  const issueNumber = await github.createIssue(text.title, text.body, report.kind);
  return { issueNumber, commentId: null, state: "open" };
}

async function deletePending(env: Env, reportId: string, turn: number): Promise<void> {
  await env.DB.prepare(
    "DELETE FROM reports WHERE report_id = ? AND status = 'pending' AND updated_at = ?",
  )
    .bind(reportId, turn)
    .run();
}

function published(
  env: Env,
  row: Pick<ReportRow, "issue_number" | "comment_id" | "text_hash">,
): Response {
  return json(200, { result: "published", ...describe(env, row) });
}

/** Where a published report is, as the app reads it. */
export function describe(
  env: Env,
  row: Pick<ReportRow, "issue_number" | "comment_id" | "text_hash">,
) {
  return {
    issueNumber: row.issue_number!,
    issueUrl: publicUrl(env, row.issue_number!, row.comment_id),
    isComment: row.comment_id !== null,
    textHash: row.text_hash,
  };
}
