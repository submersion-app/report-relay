import { beforeEach, expect, test, vi } from "vitest";
import { forgetToken } from "../src/github";
import { FakeGitHub } from "./fake_github";
import { advance, answer, call, post, rows, sendBody, testEnv } from "./support";

let fake: FakeGitHub;
beforeEach(() => {
  forgetToken();
  vi.spyOn(console, "error").mockImplementation(() => {});
  fake = new FakeGitHub();
});
const status = async (body: unknown, ip?: string) => (await call(post("/v1/reports", body, ip))).status;

test("five reports a day for each installation", async () => {
  const { installationId } = await sendBody();
  for (let i = 0; i < 5; i++) expect(await status(await sendBody({ installationId }), `192.0.2.${i}`)).toBe(200);
  const sixth = await call(post("/v1/reports", await sendBody({ installationId }), "192.0.2.9"));
  expect(await answer(sixth)).toEqual([429, { error: "rate_limited" }]);

  advance(23 * 3600 + 1);
  expect(await status(await sendBody({ installationId }))).toBe(200);
});

test("ten reports a day for each address", async () => {
  for (let i = 0; i < 10; i++) expect(await status(await sendBody())).toBe(200);
  expect(await status(await sendBody())).toBe(429);
  expect(await status(await sendBody(), "192.0.2.2")).toBe(200);
  expect(fake.issues).toHaveLength(11);
});

test("reports sent at once do not slip past the limit", async () => {
  const { installationId } = await sendBody();
  const bodies = await Promise.all(Array.from({ length: 8 }, () => sendBody({ installationId })));
  const answers = await Promise.all(bodies.map((body) => status(body)));
  expect(answers.filter((s) => s === 200)).toHaveLength(5);
  expect(fake.issues).toHaveLength(5);
});

test("being offered similar issues does not count", async () => {
  fake.similar = [fake.addIssue().number];
  const { installationId } = await sendBody();
  for (let i = 0; i < 6; i++) expect(await status(await sendBody({ installationId }))).toBe(200);
  fake.similar = [];
  expect(await status(await sendBody({ installationId }))).toBe(200);
});

test("a repeated send is answered even when the limit is reached", async () => {
  const first = await sendBody();
  await status(first);
  for (let i = 0; i < 4; i++) await status(await sendBody({ installationId: first.installationId }));
  expect(await status(first)).toBe(200);
});

test("a retry returns no place that another report took", async () => {
  fake.loseAnswerTo = (method, path) => method === "POST" && path.endsWith("/issues");
  const lost = await sendBody({ target: { type: "new" } });
  await status(lost, "192.0.2.1");
  fake.issues.pop();
  fake.loseAnswerTo = undefined;
  await status(await sendBody(), "192.0.2.2");
  advance(61);
  fake.addIssue({ number: 7, state: "closed" });
  expect(await status({ ...lost, target: { type: "comment", issueNumber: 7 } }, "192.0.2.2")).toBe(409);
  const counts = (await rows("rate_counts")).filter((row) => row.bucket === "reports-address");
  expect(counts.map((row) => row.count)).toEqual([1, 1]);
});

test("refused text counts as a request", async () => {
  await status({ formatVersion: 1 });
  expect(await rows("rate_counts")).toMatchObject([{ bucket: "requests", count: 1 }]);
});

test("a hundred requests a day for each address, whatever they ask", async () => {
  const env = { ...testEnv, REQUESTS_PER_ADDRESS: "3" };
  const ask = async (path: string, body: unknown) => (await call(post(path, body), env)).status;
  expect(await ask("/v1/reports", await sendBody())).toBe(200);
  expect(await ask("/v1/reports/status", { tokens: [] })).toBe(200);
  expect(await ask("/v1/reports/delete", { token: "a".repeat(64) })).toBe(204);
  expect(await ask("/v1/reports/status", { tokens: [] })).toBe(429);
  expect(await ask("/v1/reports", await sendBody())).toBe(429);
  expect(testEnv.REQUESTS_PER_ADDRESS).toBe("100");
});

// One subscriber usually holds a whole /64 and can use any address in it.
test("an IPv6 network counts as one address", async () => {
  await status(await sendBody(), "2001:db8:1:2:aaaa::1");
  await status(await sendBody(), "2001:db8:1:2::ffff");
  await status(await sendBody(), "2001:db8:1:3::1");
  const perAddress = (await rows("rate_counts")).filter((row) => row.bucket === "requests");
  expect(perAddress.map((row) => row.count).sort()).toEqual([1, 2]);
});

test("no counter lasts a day", async () => {
  await status(await sendBody());
  for (const row of await rows("rate_counts")) {
    expect((row.expires_at as number) - Date.now() / 1000).toBeLessThanOrEqual(23 * 3600);
  }
});
