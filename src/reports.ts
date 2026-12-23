import { formatReport, reportReference } from "./format";
import { GitHub, GitHubRefused, publicUrl, type Posted } from "./github";
import { hmac } from "./hash";
import { json, now, readJson, RelayError, type Env } from "./http";
import { checkLimits, countRequest, giveBack } from "./limits";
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

/** How long a send may still be on its way to GitHub. */
const pendingSeconds = 60;

export async function handleSend(request: Request, env: Env): Promise<Response> {
  const report = parseReport(await readJson(request));
  const text = await formatReport(report);
  if (text.hash !== report.textHash) throw new RelayError("text_mismatch");

  const addressHash = await countRequest(request, env);
  const tokenHash = await hmac(env, "token", report.token);
  const installationHash = await hmac(env, "installation", report.installationId);
  const block = await env.DB.prepare("SELECT 1 FROM blocks WHERE installation_hash = ?")
    .bind(installationHash)
    .first();
  if (block !== null) throw new RelayError("blocked");

  const github = new GitHub(env);
  const row = await env.DB.prepare("SELECT * FROM reports WHERE report_id = ?")
    .bind(report.reportId)
    .first<ReportRow>();
  if (row === null) {
    await checkLimits(env, installationHash, addressHash);
  } else {
    if (row.token_hash !== tokenHash) throw new RelayError("invalid", "token");
    if (row.status === "published") return published(env, row);
    const found = await findEarlierSend(env, github, row);
    if (found !== null) return published(env, found);
  }

  // From here on the report holds a place in the limits. It is given back,
  // and the record goes, unless the report is public or may be.
  let ownsRecord = row !== null;
  let mayBePublic = false;
  try {
    const { target } = report;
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
        await release(env, report, ownsRecord, installationHash, addressHash);
        return json(200, { result: "similar", issues });
      }
    }
    const wrote = await writePending(env, report, row, tokenHash, installationHash);
    // Another request with the same report came first.
    if (!wrote) throw new RelayError("github_unavailable");
    ownsRecord = true;
    mayBePublic = true;
    const posted = await post(github, report, text);
    await markPublished(env, report.reportId, posted);
    return published(env, {
      ...posted,
      text_hash: text.hash,
      issue_number: posted.issueNumber,
      comment_id: posted.commentId,
    });
  } catch (error) {
    if (!mayBePublic || error instanceof GitHubRefused) {
      await release(env, report, ownsRecord, installationHash, addressHash);
    }
    throw error;
  }
}

/**
 * What became of a send without a recorded result: the published record, or
 * null when it never reached GitHub and may be sent again. Throws while that
 * cannot be known.
 */
async function findEarlierSend(
  env: Env,
  github: GitHub,
  row: ReportRow,
): Promise<ReportRow | null> {
  const time = now();
  if (time - row.updated_at < pendingSeconds) throw new RelayError("github_unavailable");
  // Of several retries at once, only the first gets to look and post.
  const { meta } = await env.DB.prepare(
    "UPDATE reports SET updated_at = ?1 WHERE report_id = ?2 AND status = 'pending' AND updated_at = ?3",
  )
    .bind(time, row.report_id, row.updated_at)
    .run();
  if (meta.changes === 0) throw new RelayError("github_unavailable");
  const posted = await lookUp(github, row);
  if (posted === null) return null;
  await markPublished(env, row.report_id, posted);
  return { ...row, issue_number: posted.issueNumber, comment_id: posted.commentId };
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

/** Records the send before GitHub hears of it. False when another one did. */
async function writePending(
  env: Env,
  report: Report,
  row: ReportRow | null,
  tokenHash: string,
  installationHash: string,
): Promise<boolean> {
  const time = now();
  const issue = report.target.type === "comment" ? report.target.issueNumber : null;
  const isComment = issue === null ? 0 : 1;
  const statement =
    row === null
      ? env.DB.prepare(
          `INSERT INTO reports (report_id, token_hash, installation_hash, text_hash, kind,
             issue_number, is_comment, status, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?8) ON CONFLICT DO NOTHING`,
        ).bind(
          report.reportId,
          tokenHash,
          installationHash,
          report.textHash,
          report.kind,
          issue,
          isComment,
          time,
        )
      : env.DB.prepare(
          `UPDATE reports SET text_hash = ?1, kind = ?2, issue_number = ?3, is_comment = ?4,
             created_at = ?5, updated_at = ?5, checked_at = 0
           WHERE report_id = ?6 AND status = 'pending'`,
        ).bind(report.textHash, report.kind, issue, isComment, time, report.reportId);
  return (await statement.run()).meta.changes > 0;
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

async function release(
  env: Env,
  report: Report,
  ownsRecord: boolean,
  installationHash: string,
  addressHash: string,
): Promise<void> {
  if (ownsRecord) {
    await env.DB.prepare("DELETE FROM reports WHERE report_id = ? AND status = 'pending'")
      .bind(report.reportId)
      .run();
  }
  await giveBack(env, installationHash, addressHash);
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
