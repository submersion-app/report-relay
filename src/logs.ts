import { RelayError, type Env } from "./http";

/** The longest a log is kept. Most go sooner, with their report's record. */
export const logRetentionSeconds = 90 * 86400;

/**
 * Whether a log still fits in beside the others. ?9 is its length and ?10 the
 * space for all of them.
 */
export const hasRoomSql = (reportId: "?1" | "?6") =>
  `(SELECT COALESCE(SUM(size), 0) FROM logs WHERE report_id <> ${reportId}) + ?9 <= ?10`;

/**
 * Refuses a log that is too large or for which there is no space left. This is
 * to answer early: the space counts when the record is written.
 */
export async function checkLog(env: Env, reportId: string, log: string): Promise<void> {
  const padding = log.endsWith("==") ? 2 : log.endsWith("=") ? 1 : 0;
  if ((log.length / 4) * 3 - padding > Number(env.LOG_BYTES)) throw new RelayError("log_refused");
  const { used } = (await env.DB.prepare(
    "SELECT COALESCE(SUM(size), 0) AS used FROM logs WHERE report_id <> ?",
  )
    .bind(reportId)
    .first<{ used: number }>())!;
  if (used + log.length > Number(env.LOG_STORAGE_BYTES)) throw new RelayError("log_refused");
}

/**
 * Gives the pending record a log, in place of any that an earlier send left,
 * or takes that one away. It has to follow the statement that writes the
 * record in the same batch, and does nothing if that one wrote nothing:
 * another request came first then, perhaps in the same second.
 */
export function logStatement(
  env: Env,
  record: { reportId: string; time: number; log: string | null },
): D1PreparedStatement {
  const { reportId, time, log } = record;
  if (log === null) {
    return env.DB.prepare("DELETE FROM logs WHERE report_id = ? AND changes() > 0").bind(reportId);
  }
  return env.DB.prepare(
    `INSERT INTO logs (report_id, created_at, size, body)
     SELECT ?1, ?2, ?3, ?4 WHERE changes() > 0
     ON CONFLICT (report_id) DO UPDATE SET
       created_at = excluded.created_at, size = excluded.size, body = excluded.body`,
  ).bind(reportId, time, log.length, log);
}
