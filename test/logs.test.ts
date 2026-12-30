import { beforeEach, expect, test, vi } from "vitest";
import { forgetToken } from "../src/github";
import { FakeGitHub } from "./fake_github";
import { advance, answer, call, fakeLog, post, rows, sendBody, testEnv } from "./support";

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
});
