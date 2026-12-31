import { beforeEach, expect, test, vi } from "vitest";
import { runHourly } from "../src/daily";
import { forgetToken } from "../src/github";
import { FakeGitHub } from "./fake_github";
import { advance, answer, call, DAY, fakeLog, night, post, rows, sendBody, testEnv } from "./support";

let fake: FakeGitHub;
beforeEach(() => {
  forgetToken();
  vi.spyOn(console, "error").mockImplementation(() => {});
  fake = new FakeGitHub();
});

const send = async (body: unknown, on = testEnv) => answer(await call(post("/v1/reports", body), on));
const published = [200, { result: "published" }];
const refused = [413, { error: "log_refused" }];
const isCreate = (method: string, path: string) => method === "POST" && path.endsWith("/issues");
const creates = () => fake.count("POST", /\/issues$/);
const logs = () => rows("logs");
/** Removes the report while the relay asks GitHub for the user name. */
const removeDuring = (token: string) => async (_: string, path: string) => {
  if (path.startsWith("/users/")) await call(post("/v1/reports/delete", { token }));
};

test("stores the log once and says so in the issue", async () => {
  const body = await sendBody({ log: fakeLog() });
  expect(await send(body)).toMatchObject(published);
  expect(await logs()).toMatchObject([{ report_id: body.reportId, size: 400, body: fakeLog() }]);
  expect(fake.issues[0]!.body).toContain("\nDebug log: sent privately to the maintainers</pre>");

  expect(await send({ ...body, log: fakeLog(400, "B") })).toMatchObject(published);
  expect(await logs()).toMatchObject([{ body: fakeLog() }]);
  expect(creates()).toBe(1);
});

test("a report without a log stores none", async () => {
  expect(await send(await sendBody())).toMatchObject(published);
  expect(await logs()).toEqual([]);
});

test("nothing published, no log kept", async () => {
  fake.similar = [fake.addIssue().number];
  expect(await send(await sendBody({ log: fakeLog() }))).toMatchObject([200, { result: "similar" }]);
  expect(await logs()).toEqual([]);

  const { number } = fake.addIssue({ state: "closed" });
  const comment = await sendBody({ log: fakeLog(), target: { type: "comment", issueNumber: number } });
  expect(await send(comment)).toEqual([409, { error: "target_closed" }]);
  expect(await logs()).toEqual([]);

  fake.before = (method, path) => (isCreate(method, path) ? new Response("{}", { status: 422 }) : undefined);
  await send(await sendBody({ log: fakeLog(), target: { type: "new" } }));
  expect(await rows("reports")).toEqual([]);
  expect(await logs()).toEqual([]);
});

test("a lost answer keeps the log, and a retry finds the report", async () => {
  fake.loseAnswerTo = isCreate;
  const body = await sendBody({ log: fakeLog() });
  expect(await send(body)).toEqual([503, { error: "github_unavailable" }]);
  expect(await logs()).toHaveLength(1);
  fake.loseAnswerTo = undefined;
  advance(61);
  expect(await send({ ...body, log: fakeLog(400, "B") })).toMatchObject(published);
  expect(await logs()).toMatchObject([{ body: fakeLog() }]);
  expect(creates()).toBe(1);
});

test("a retry of what GitHub never got replaces the log, or clears it", async () => {
  const fail = () => {
    fake.before = (method, path) => (isCreate(method, path) ? new Response("{}", { status: 502 }) : undefined);
  };
  fail();
  const body = await sendBody({ log: fakeLog() });
  await send(body);
  advance(61);
  await send({ ...body, log: fakeLog(400, "B") });
  expect(await logs()).toMatchObject([{ body: fakeLog(400, "B") }]);

  advance(61);
  fake.before = undefined;
  const { log: _, textHash: __, formatVersion: ___, ...fields } = body as typeof body & { log: string };
  expect(await send(await sendBody(fields))).toMatchObject(published);
  expect(await logs()).toEqual([]);
  expect(fake.issues[0]!.body).not.toContain("Debug log");
});

test("the same send twice at once is one report with one log", async () => {
  const body = await sendBody({ log: fakeLog() });
  await Promise.all([send(body), send(body)]);
  expect(creates()).toBe(1);
  expect(await logs()).toHaveLength(1);
});

/** Runs [inner] once, while the relay asks GitHub for the user name. */
const during = (inner: () => Promise<unknown>) => {
  let hasRun = false;
  fake.delay = async (_, path) => {
    if (hasRun || !path.startsWith("/users/")) return;
    hasRun = true;
    await inner();
  };
};

test("a send that another one overtook leaves that one's log alone", async () => {
  advance(0);
  fake.before = (method, path) => (isCreate(method, path) ? new Response("{}", { status: 502 }) : undefined);
  const fields = { githubUsername: "octo-cat", target: { type: "new" } } as const;
  const body = await sendBody({ ...fields, log: fakeLog() });
  during(() => send(body));
  expect(await send({ ...body, log: fakeLog(400, "B") })).toEqual([503, { error: "github_unavailable" }]);
  expect(await logs()).toMatchObject([{ report_id: body.reportId, body: fakeLog() }]);

  // The one that came first said that it has no log.
  const plain = { ...fields, reportId: crypto.randomUUID(), token: "c".repeat(64) };
  const other = await sendBody(plain);
  during(() => send(other));
  await send(await sendBody({ ...plain, log: fakeLog() }));
  expect(await logs()).toMatchObject([{ report_id: body.reportId }]);
});

test("logs sent at once cannot share the last space", async () => {
  const full = { ...testEnv, LOG_STORAGE_BYTES: "500" };
  const fields = { log: fakeLog(), githubUsername: "octo-cat", target: { type: "new" } } as const;
  during(async () => expect(await send(await sendBody(fields), full)).toMatchObject(published));
  expect(await send(await sendBody(fields), full)).toEqual(refused);
  expect(await logs()).toHaveLength(1);
  expect(await rows("reports")).toHaveLength(1);
  expect(creates()).toBe(1);
  const places = (await rows("rate_counts")).filter((row) => row.bucket === "reports-address");
  expect(places.map((row) => row.count)).toEqual([1]);
});

test("a retry whose space was taken meanwhile leaves no record", async () => {
  const full = { ...testEnv, LOG_STORAGE_BYTES: "500" };
  const fields = { log: fakeLog(), githubUsername: "octo-cat", target: { type: "new" } } as const;
  const lost = { ...fields, reportId: crypto.randomUUID(), token: "b".repeat(64) };
  fake.before = (method, path) => (isCreate(method, path) ? new Response("{}", { status: 502 }) : undefined);
  await send(await sendBody({ ...lost, log: null }), full);
  fake.before = undefined;
  advance(61);
  const other = await sendBody(fields);
  during(() => send(other, full));
  expect(await send(await sendBody(lost), full)).toEqual(refused);
  expect(await rows("reports")).toMatchObject([{ report_id: other.reportId }]);
});

test("a log over the limit is refused and takes no place", async () => {
  const small = { ...testEnv, LOG_BYTES: "300", REPORTS_PER_INSTALLATION: "1" };
  const body = await sendBody({ log: fakeLog(404) });
  expect(await send(body, small)).toEqual(refused);
  expect(fake.requests).toEqual([]);
  expect(await rows("reports")).toEqual([]);
  // 400 characters are 300 bytes.
  const fits = await sendBody({ log: fakeLog(400), installationId: body.installationId });
  expect(await send(fits, small)).toMatchObject(published);
});

test("no log is taken once they fill the space, but a report without one is", async () => {
  const full = { ...testEnv, LOG_STORAGE_BYTES: "1000" };
  const first = await sendBody({ log: fakeLog() });
  expect(await send(first, full)).toMatchObject(published);
  expect(await send(await sendBody({ log: fakeLog() }), full)).toMatchObject(published);
  expect(await send(await sendBody({ log: fakeLog() }), full)).toEqual(refused);
  expect(await send(first, full)).toMatchObject(published);
  expect(await send(await sendBody(), full)).toMatchObject(published);
});

test("a report without a log needs no table for logs", async () => {
  await testEnv.DB.prepare("DROP TABLE logs").run();
  expect(await send(await sendBody())).toMatchObject(published);
  advance(DAY);
  await runHourly(testEnv).catch(() => {});
  expect(await rows("rate_counts")).toEqual([]);
});

test("adding up the sizes reads no log", async () => {
  const plan = await testEnv.DB.prepare(
    "EXPLAIN QUERY PLAN SELECT COALESCE(SUM(size), 0) AS used FROM logs WHERE report_id <> ?",
  ).bind("x").all<{ detail: string }>();
  expect(plan.results.map((step) => step.detail).join()).toContain("COVERING INDEX logs_age");
});

test("a log goes within 90 days after sending, not after 89, and its record stays", async () => {
  await send(await sendBody({ log: fakeLog() }));
  advance(89 * DAY);
  await runHourly(testEnv);
  expect(await logs()).toHaveLength(1);
  // The last run before the 90 days are over.
  advance(DAY - 3600);
  await runHourly(testEnv);
  expect(await logs()).toEqual([]);
  expect(await rows("reports")).toHaveLength(1);
});

test("Remove deletes the log at once, and no other", async () => {
  const body = await sendBody({ log: fakeLog() });
  const other = await sendBody({ log: fakeLog() });
  await send(body);
  await send(other);
  expect((await call(post("/v1/reports/delete", { token: body.token }))).status).toBe(204);
  expect(await logs()).toMatchObject([{ report_id: other.reportId }]);
  expect(await rows("reports")).toHaveLength(2);
});

test("Remove stops a send that is still uploading", async () => {
  const body = await sendBody({ log: fakeLog(), target: { type: "new" } });
  const { readable, writable } = new TransformStream<Uint8Array>();
  const headers = { "content-type": "application/json", "cf-connecting-ip": "192.0.2.1" };
  const sending = call(new Request("https://relay.test/v1/reports", { method: "POST", headers, body: readable }));
  const writer = writable.getWriter();
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  await writer.write(bytes.slice(0, 200));
  expect((await call(post("/v1/reports/delete", { token: body.token }))).status).toBe(204);
  await writer.write(bytes.slice(200));
  await writer.close();

  expect(await answer(await sending)).toEqual([400, { error: "invalid", field: "token" }]);
  expect([creates(), await rows("reports"), await logs()]).toEqual([0, [], []]);
});

test("Remove stops a send that has not been recorded yet, and gives its place back", async () => {
  const body = await sendBody({ log: fakeLog(), githubUsername: "octo-cat", target: { type: "new" } });
  fake.delay = removeDuring(body.token);
  expect(await send(body)).toEqual([503, { error: "github_unavailable" }]);
  expect([creates(), await rows("reports"), await logs()]).toEqual([0, [], []]);
  const places = (await rows("rate_counts")).filter((row) => String(row.bucket).startsWith("reports"));
  expect(places.map((row) => row.count)).toEqual([0, 0]);
});

test("Remove stops a retry of a send whose answer was lost", async () => {
  fake.before = (method, path) => (isCreate(method, path) ? new Response("{}", { status: 502 }) : undefined);
  const body = await sendBody({ log: fakeLog(), githubUsername: "octo-cat", target: { type: "new" } });
  await send(body);
  advance(61);
  const before = creates();
  fake.before = undefined;
  fake.delay = removeDuring(body.token);
  expect(await send(body)).toEqual([503, { error: "github_unavailable" }]);
  expect(creates()).toBe(before);
  expect(await logs()).toEqual([]);
});

test("a removed token is forgotten within a day", async () => {
  await call(post("/v1/reports/delete", { token: "a".repeat(64) }));
  expect((await rows("rate_counts")).map((row) => row.bucket).sort()).toEqual(["removed", "requests"]);
  advance(DAY);
  await runHourly(testEnv);
  expect(await rows("rate_counts")).toEqual([]);
});

test("a log goes with the record of a closed issue", async () => {
  await send(await sendBody({ log: fakeLog() }));
  fake.issues[0]!.state = "closed";
  await night();
  advance(29 * DAY);
  await night();
  expect(await logs()).toHaveLength(1);
  advance(DAY);
  await night();
  expect([await rows("reports"), await logs()]).toEqual([[], []]);
});

test("the log of a report GitHub never got goes with it", async () => {
  fake.before = (method, path) => (isCreate(method, path) ? new Response("{}", { status: 502 }) : undefined);
  await send(await sendBody({ log: fakeLog() }));
  advance(31 * DAY);
  await night();
  expect([await rows("reports"), await logs()]).toEqual([[], []]);
});
