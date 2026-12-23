/**
 * Sends a report full of text GitHub likes to act on, twice, and checks that
 * it became one issue. For a relay that points at a scratch repository:
 *
 *   npm run send-test -- https://report.submersion.app
 */
import { formatReport } from "../src/format.ts";

const base = process.argv[2];
if (base === undefined) {
  console.error("Usage: npm run send-test -- <relay address>");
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
  environment: { appVersion: "0.0.0", platform: "test", osVersion: "0" },
};
const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
const { hash } = await formatReport(report);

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
  formatVersion: 1,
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
console.log(`Token, to try status and Remove with: ${token}`);
