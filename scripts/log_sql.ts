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

export function readLogSql(reportId: string): string {
  if (!/^[0-9a-f-]{36}$/.test(reportId)) throw new Error("Not a report ID");
  return `SELECT body FROM logs WHERE report_id = '${reportId}'`;
}
