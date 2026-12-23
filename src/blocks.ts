// Statements the webhook, the daily job and the maintainer's script share.

/**
 * Blocks whoever opened the issues in the JSON array ?1, at time ?2, leaving
 * out records that changed at ?3 or later.
 */
export const blockOpenersSql = `
  INSERT INTO blocks (installation_hash, issue_number, created_at)
  SELECT installation_hash, issue_number, ?2 FROM reports
  WHERE status = 'published' AND is_comment = 0 AND updated_at < ?3
    AND issue_number IN (SELECT value FROM json_each(?1))
  ON CONFLICT DO NOTHING`;

/** Lifts the blocks from before ?2 of the issues in the JSON array ?1. */
export const unblockOpenersSql = `
  DELETE FROM blocks
  WHERE comment_id IS NULL AND created_at < ?2
    AND issue_number IN (SELECT value FROM json_each(?1))`;

/**
 * Blocks whoever wrote a comment, which has no label of its own, or lifts
 * that again. Returns a row when there was something to do.
 */
export function blockCommentSql(commentId: string, remove: boolean): string {
  checkNumber(commentId);
  if (remove) return `DELETE FROM blocks WHERE comment_id = ${commentId} RETURNING issue_number`;
  return `INSERT INTO blocks (installation_hash, issue_number, comment_id, created_at)
    SELECT installation_hash, issue_number, comment_id, unixepoch() FROM reports
    WHERE comment_id = ${commentId} ON CONFLICT DO NOTHING RETURNING issue_number`;
}

/** Lifts the block of an issue that was deleted, and its label with it. */
export function unblockIssueSql(issue: string): string {
  checkNumber(issue);
  return `DELETE FROM blocks WHERE comment_id IS NULL AND issue_number = ${issue}
    RETURNING issue_number`;
}

/** These statements go through a command line, which takes no parameters. */
function checkNumber(text: string): void {
  if (!/^[1-9]\d{0,17}$/.test(text)) throw new Error(`Not a number: ${text}`);
}
