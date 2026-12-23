/**
 * Blocks the installation that sent a comment, or lifts that block:
 *
 *   npm run block-comment -- 123456789
 *   npm run block-comment -- 123456789 --remove
 *
 * The number is the one after `#issuecomment-` in the comment's link.
 */
import { execFileSync } from "node:child_process";
import { blockCommentSql } from "../src/blocks.ts";

const [commentId, flag, ...rest] = process.argv.slice(2);
if (commentId === undefined || (flag !== undefined && flag !== "--remove") || rest.length > 0) {
  console.error("Usage: npm run block-comment -- <comment id> [--remove]");
  process.exit(2);
}
const remove = flag === "--remove";
const output = execFileSync(
  "npx",
  ["wrangler", "d1", "execute", "report-relay", "--remote", "--json", "--command", blockCommentSql(commentId, remove)],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
);
const changed = (JSON.parse(output) as { results: unknown[] }[])[0]!.results.length > 0;
if (changed) console.log(remove ? "Unblocked." : "Blocked.");
else console.log("Nothing changed: no such report or block, or it was done before.");
