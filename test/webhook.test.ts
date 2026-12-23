import { beforeEach, expect, test, vi } from "vitest";
import { forgetToken } from "../src/github";
import { FakeGitHub } from "./fake_github";
import { advance, call, post, rows, sendBody, testEnv } from "./support";

let fake: FakeGitHub;
beforeEach(() => {
  forgetToken();
  vi.spyOn(console, "error").mockImplementation(() => {});
  fake = new FakeGitHub();
});

async function sign(body: string, secret = testEnv.GITHUB_WEBHOOK_SECRET): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(body)));
  return `sha256=${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
async function deliver(payload: object, signature?: string | null, event = "issues"): Promise<number> {
  const body = JSON.stringify({ repository: { full_name: "submersion-app/submersion" }, ...payload });
  const request = post("/v1/github/webhook", body);
  request.headers.set("x-github-event", event);
  const signed = signature === undefined ? await sign(body) : signature;
  if (signed !== null) request.headers.set("x-hub-signature-256", signed);
  return (await call(request)).status;
}
const act = (action: string, number = 100, label?: string) =>
  deliver({ action, issue: { number }, ...(label ? { label: { name: label } } : {}) });
const publish = async (changes = {}) => {
  const body = await sendBody(changes);
  expect((await call(post("/v1/reports", body))).status).toBe(200);
  return body;
};

test("a wrong or missing signature is 401 and changes nothing", async () => {
  await publish();
  const payload = { action: "closed", issue: { number: 100 } };
  const wrong = [null, "", "sha256=", "sha256=zz", `sha256=${"0".repeat(64)}`, await sign("other"), await sign(JSON.stringify(payload), "x")];
  for (const signature of wrong) expect(await deliver(payload, signature), String(signature)).toBe(401);
  expect((await rows("reports"))[0]).toMatchObject({ issue_state: "open", closed_at: null });
});

test("a webhook secret that was never set lets nobody in", async () => {
  const body = "{}";
  const request = post("/v1/github/webhook", body);
  request.headers.set("x-hub-signature-256", `sha256=${"0".repeat(64)}`);
  const env = { ...testEnv, GITHUB_WEBHOOK_SECRET: undefined as unknown as string };
  expect((await call(request, env)).status).toBe(401);
});

for (const action of ["closed", "deleted", "transferred"]) {
  test(`${action} closes the issue's reports, its comments included`, async () => {
    await publish();
    await publish({ target: { type: "comment", issueNumber: 100 } });
    await publish();
    expect(await act(action)).toBe(204);
    const reports = await rows("reports");
    expect(reports.map((r) => [r.issue_number, r.issue_state, r.closed_at !== null])).toEqual([
      [100, "closed", true], [100, "closed", true], [101, "open", false],
    ]);
  });
}

test("an event marks the reports as changed", async () => {
  await publish();
  for (const [action, label] of [["closed"], ["reopened"], ["labeled", "reporter-blocked"], ["unlabeled", "reporter-blocked"]]) {
    advance(5);
    await act(action!, 100, label);
    expect((await rows("reports"))[0]!.updated_at, action).toBe(Math.floor(Date.now() / 1000));
  }
});

test("reopening clears the closing time", async () => {
  await publish();
  await act("closed");
  await act("reopened");
  expect((await rows("reports"))[0]).toMatchObject({ issue_state: "open", closed_at: null });
});

test("the label blocks whoever opened the issue, and removing it lifts that", async () => {
  const opener = await publish();
  const commenter = await publish({ target: { type: "comment", issueNumber: 100 } });
  await act("labeled", 100, "reporter-blocked");
  await act("labeled", 100, "reporter-blocked");
  expect(await rows("blocks")).toHaveLength(1);

  const again = async (installationId: string) =>
    (await call(post("/v1/reports", await sendBody({ installationId })))).status;
  expect(await again(opener.installationId)).toBe(403);
  expect(await again(commenter.installationId)).toBe(200);

  await act("unlabeled", 100, "reporter-blocked");
  expect(await again(opener.installationId)).toBe(200);
});

test("Remove does not avoid the block, and it lifts without the record", async () => {
  const { token, installationId } = await publish();
  await call(post("/v1/reports/delete", { token }));
  await act("labeled", 100, "reporter-blocked");
  expect((await call(post("/v1/reports", await sendBody({ installationId })))).status).toBe(403);

  await testEnv.DB.prepare("DELETE FROM reports").run();
  await act("unlabeled", 100, "reporter-blocked");
  expect(await rows("blocks")).toEqual([]);
});

test("an event before the job's start still counts for the label", async () => {
  await publish();
  await act("labeled", 100, "reporter-blocked");
  expect(await rows("blocks")).toHaveLength(1);
});

test("other labels, issues, events and repositories do nothing", async () => {
  await publish();
  fake.addIssue({ number: 500 });
  await publish({ target: { type: "comment", issueNumber: 500 } });
  const before = await rows("reports");
  expect(await act("labeled", 100, "bug")).toBe(204);
  expect(await act("labeled", 500, "reporter-blocked")).toBe(204);
  expect(await act("edited")).toBe(204);
  expect(await deliver({ zen: "x" }, undefined, "ping")).toBe(204);
  expect(await deliver({ action: "closed", issue: { number: 100 }, repository: { full_name: "a/b" } })).toBe(204);
  expect(await rows("blocks")).toEqual([]);
  expect(await rows("reports")).toEqual(before);
});
