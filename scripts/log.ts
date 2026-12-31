/**
 * Opens the debug log that came with a report:
 *
 *   npm run log -- 6301                              by issue, comments included
 *   npm run log -- R-1A2B3C4D5E6F                    by the report's reference
 *   npm run log -- 6301 --out ~/Downloads/crash.txt  into a new file instead
 */
import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { readLogKeys } from "./log_keys.ts";
import { outputPath } from "./log_output.ts";
import { findLogsSql, noLogMessage, readLogSql } from "./log_sql.ts";
import { openLog, printable } from "./sealed_log.ts";

interface Found {
  report_id: string;
  sent_at: number;
  size: number;
  issue_number: number | null;
}

const [target, flag, file, ...rest] = process.argv.slice(2);
if (target === undefined || rest.length > 0 || (flag !== undefined && (flag !== "--out" || !file))) {
  fail("Usage: npm run log -- <issue number or reference> [--out <file>]", 2);
}

let sql: string;
let out: string | undefined;
try {
  sql = findLogsSql(target, Math.floor(Date.now() / 1000));
  // npm runs this in the package's folder and tells where it was typed.
  const from = process.env.INIT_CWD ?? process.cwd();
  if (file !== undefined) out = outputPath(file, from, existsSync, realpathSync);
} catch (error) {
  fail((error as Error).message, 2);
}
const found = query<Found>(sql);
if (found.length === 0) fail(noLogMessage(target));
if (found.length > 1) {
  for (const { report_id, sent_at, size } of found) {
    const sent = new Date(sent_at * 1000).toISOString();
    console.log(`${reference(report_id)}  ${sent}  ${Math.ceil(size / 1024)} KB`);
  }
  fail("Several logs. Run this again with one of the references.");
}

const { report_id: reportId } = found[0]!;
const [row] = query<{ body: string }>(readLogSql(reportId));
if (row === undefined) fail("The log was deleted just now.");
let text: string;
try {
  text = printable(await openLog(row.body, reportId, readLogKeys()));
} catch (error) {
  fail(`Cannot open this log. ${(error as Error).message}`);
}
if (out === undefined) {
  console.log(text);
} else {
  // Only for this user, and never over a file that is there.
  writeFileSync(out, text, { flag: "wx", mode: 0o600 });
  console.log(`Saved ${out}. Delete it once the issue is resolved.`);
}

function reference(id: string): string {
  return `R-${id.replaceAll("-", "").slice(0, 12).toUpperCase()}`;
}

function query<T>(command: string): T[] {
  const output = execFileSync(
    "npx",
    ["wrangler", "d1", "execute", "report-relay", "--remote", "--json", "--command", command],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] },
  );
  return (JSON.parse(output) as { results: T[] }[])[0]!.results;
}

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}
