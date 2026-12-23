/**
 * Blocks and unblocks where a label cannot:
 *
 *   npm run block -- comment 123456789            whoever sent this comment
 *   npm run block -- comment 123456789 --remove   lifts that
 *   npm run block -- issue 123 --remove           for an issue that was deleted
 *
 * A comment's number is the one after `#issuecomment-` in its link.
 */
import { execFileSync } from "node:child_process";
import { blockCommentSql, unblockIssueSql } from "../src/blocks.ts";

const [kind, number = "", flag, ...rest] = process.argv.slice(2);
const remove = flag === "--remove";
const isValid =
  /^\d+$/.test(number) &&
  rest.length === 0 &&
  (flag === undefined || remove) &&
  (kind === "comment" || (kind === "issue" && remove));
if (!isValid) {
  console.error("Usage: npm run block -- comment <id> [--remove] | issue <number> --remove");
  process.exit(2);
}
const sql = kind === "comment" ? blockCommentSql(number, remove) : unblockIssueSql(number);
const output = execFileSync(
  "npx",
  ["wrangler", "d1", "execute", "report-relay", "--remote", "--json", "--command", sql],
  { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] },
);
const changed = (JSON.parse(output) as { results: unknown[] }[])[0]!.results.length > 0;
if (changed) console.log(remove ? "Unblocked." : "Blocked.");
else console.log("Nothing changed: no such report or block, or it was done before.");
