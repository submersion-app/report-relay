/**
 * Sends a report full of text GitHub likes to act on, twice, and checks that
 * it became one issue. For a relay that points at a scratch repository:
 *
 *   npm run send-test -- https://report.submersion.app
 *   npm run send-test -- https://report.submersion.app --log
 *
 * The second sends a debug log too, sealed for the keys on this machine.
 */
import { formatReport } from "../src/format.ts";
import { readLogKeys } from "./log_keys.ts";
import { sealLog } from "./sealed_log.ts";

const [base, flag] = process.argv.slice(2);
const hasLog = flag === "--log";
if (base === undefined || (flag !== undefined && !hasLog)) {
  console.error("Usage: npm run send-test -- <relay address> [--log]");
  process.exit(2);
}

const report = {
  kind: "bug" as const,
  reportId: crypto.randomUUID(),
  title: "Test </pre> <b>bold</b> @github #1",
  description: "@github #1 GH-1 https://example.com **bold** </pre><img src=x>\n\n### heading\n- [ ] box",
  steps: ["`code`", "<!-- hidden -->"],
  expected: "All of this is shown as it was typed.",
  githubUsername: "",
  hasLog,
  environment: { appVersion: "0.0.0", platform: "test", osVersion: "0" },
};
const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
const { hash } = await formatReport(report);

const keys = hasLog ? readLogKeys().map((key) => key.publicKey) : [];
if (hasLog && keys.length === 0) {
  console.error("There is no key here. Create one with npm run log-key.");
  process.exit(1);
}
const log = hasLog
  ? await sealLog("=== Submersion debug log ===\nA test.\n", report.reportId, keys)
  : undefined;

async function post(path: string, body: object): Promise<any> {
  const response = await fetch(new URL(path, base), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) throw new Error(`${path}: ${response.status} ${JSON.stringify(answer)}`);
  return answer;
}

const body = {
  ...report,
  formatVersion: hasLog ? 2 : 1,
  log,
  token,
  installationId: crypto.randomUUID(),
  textHash: hash,
  target: { type: "new" },
};
const first = await post("/v1/reports", body);
const second = await post("/v1/reports", body);
if (JSON.stringify(first) !== JSON.stringify(second)) throw new Error("The second send differs");
const { reports } = await post("/v1/reports/status", { tokens: [token] });
if (reports[0]?.state !== "open") throw new Error("The status is not open");

console.log(`Published once: ${first.issueUrl}`);
console.log("Check there that nothing is linked, formatted or notified.");
if (hasLog) {
  const reference = report.reportId.replaceAll("-", "").slice(0, 12).toUpperCase();
  console.log(`Open its log with: npm run log -- R-${reference}`);
}
console.log(`Token, to try status and Remove with: ${token}`);
