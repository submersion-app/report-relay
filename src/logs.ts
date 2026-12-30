import { RelayError, type Env } from "./http";

/** Refuses a log that is too large or for which there is no space left. */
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
 * or takes that one away. Does nothing unless the record was written at [time]
 * by the sender: another request may have come first.
 */
export function logStatement(
  env: Env,
  record: { reportId: string; tokenHash: string; time: number; log: string | null },
): D1PreparedStatement {
  const { reportId, tokenHash, time, log } = record;
  const own = `FROM reports WHERE report_id = ?1 AND token_hash = ?2 AND updated_at = ?3
    AND status = 'pending'`;
  if (log === null) {
    return env.DB.prepare(`DELETE FROM logs WHERE report_id IN (SELECT report_id ${own})`).bind(
      reportId,
      tokenHash,
      time,
    );
  }
  return env.DB.prepare(
    `INSERT INTO logs (report_id, created_at, size, body) SELECT ?1, ?3, ?4, ?5 ${own}
     ON CONFLICT (report_id) DO UPDATE SET
       created_at = excluded.created_at, size = excluded.size, body = excluded.body`,
  ).bind(reportId, tokenHash, time, log.length, log);
}
