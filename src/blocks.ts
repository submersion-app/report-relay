// Statements the webhook, the daily job and the maintainer's script share.

/** Blocks whoever opened the issues in the JSON array ?1, at time ?2. */
export const blockOpenersSql = `
  INSERT INTO blocks (installation_hash, issue_number, created_at)
  SELECT installation_hash, issue_number, ?2 FROM reports
  WHERE status = 'published' AND is_comment = 0
    AND issue_number IN (SELECT value FROM json_each(?1))
  ON CONFLICT DO NOTHING`;

/** Lifts the blocks that came from the issues in the JSON array ?1. */
export const unblockOpenersSql = `
  DELETE FROM blocks
  WHERE comment_id IS NULL AND issue_number IN (SELECT value FROM json_each(?1))`;

/**
 * Blocks whoever wrote a comment, which has no label of its own, or lifts
 * that again. Returns a row when there was something to do.
 */
export function blockCommentSql(commentId: string, remove: boolean): string {
  // The statement goes through a command line, so it cannot take parameters.
  if (!/^[1-9]\d{0,17}$/.test(commentId)) throw new Error("Not a comment ID");
  if (remove) return `DELETE FROM blocks WHERE comment_id = ${commentId} RETURNING issue_number`;
  return `INSERT INTO blocks (installation_hash, issue_number, comment_id, created_at)
    SELECT installation_hash, issue_number, comment_id, unixepoch() FROM reports
    WHERE comment_id = ${commentId} ON CONFLICT DO NOTHING RETURNING issue_number`;
}
