// These statements go through a command line, which takes no parameters.

/** The logs of an issue, its comments included, or of one report. */
export function findLogsSql(target: string): string {
  const issue = /^#?([1-9]\d{0,17})$/.exec(target)?.[1];
  const reference = /^R-([0-9A-F]{12})$/i.exec(target)?.[1]?.toLowerCase();
  if (issue === undefined && reference === undefined) {
    throw new Error(`Neither an issue number nor a reference: ${target}`);
  }
  const where =
    issue !== undefined
      ? `issue_number = ${issue}`
      : `replace(report_id, '-', '') LIKE '${reference}%'`;
  return `SELECT report_id, logs.created_at AS sent_at, size, issue_number
    FROM logs JOIN reports USING (report_id) WHERE ${where} ORDER BY sent_at`;
}

/** What to say when [target] has no log. */
export function noLogMessage(target: string): string {
  if (/^R-/i.test(target)) return "No log: none was sent, or it was deleted.";
  return [
    "No log is linked to this issue. If it says that one was sent, try the reference",
    "at the end of the report (R-...): after a lost answer from GitHub it takes the",
    "relay up to two days to link them. Otherwise the log was deleted.",
  ].join("\n");
}

export function readLogSql(reportId: string): string {
  if (!/^[0-9a-f-]{36}$/.test(reportId)) throw new Error("Not a report ID");
  return `SELECT body FROM logs WHERE report_id = '${reportId}'`;
}
