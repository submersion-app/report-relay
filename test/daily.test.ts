import { beforeEach, expect, test, vi } from "vitest";
import { blockCommentSql, unblockIssueSql } from "../src/blocks";
import { runDaily, runHourly } from "../src/daily";
import { forgetToken } from "../src/github";
import worker from "../src/index";
import { FakeGitHub } from "./fake_github";
import { advance, call, DAY, night, post, rows, sendBody, testEnv } from "./support";

let fake: FakeGitHub;
beforeEach(() => {
  forgetToken();
  vi.spyOn(console, "error").mockImplementation(() => {});
  fake = new FakeGitHub();
});
const send = async (changes = {}) => {
  const body = await sendBody(changes);
  return { ...body, status: (await call(post("/v1/reports", body))).status };
};
const reports = () => rows("reports");
const lose = () => { fake.loseAnswerTo = (method, path) => method === "POST" && /\/(issues|comments)$/.test(path); };
const fail = () => { fake.before = (method, path) => method === "POST" && path.endsWith("/issues") ? new Response("{}", { status: 502 }) : undefined; };

/** Records of issues that need no sending. */
async function seed(count: number, first = 1000): Promise<void> {
  for (let n = first; n < first + count; n++) {
    fake.addIssue({ number: n });
    await testEnv.DB.prepare(
      `INSERT INTO reports (report_id, installation_hash, text_hash, kind, issue_number, is_comment, status, created_at, updated_at, checked_at)
       VALUES (?1, 'i', 't', 'bug', ?2, 0, 'published', 0, 0, ?2)`,
    ).bind(`r${n}`, n).run();
  }
}

test("expired counters go every hour", async () => {
  await send();
  advance(22 * 3600);
  await runHourly(testEnv);
  expect(await rows("rate_counts")).toHaveLength(3);
  advance(3600 + 1);
  await runHourly(testEnv);
  expect(await rows("rate_counts")).toEqual([]);
});

test("the schedule runs the right job", async () => {
  await send();
  fake.issues[0]!.state = "closed";
  const run = (cron: string) =>
    worker.scheduled({ cron, scheduledTime: 0, noRetry() {} }, testEnv);
  await run("5 * * * *");
  expect((await reports())[0]!.issue_state).toBe("open");
  advance(2);
  await run("35 3 * * *");
  expect((await reports())[0]!.issue_state).toBe("closed");
  advance(31 * DAY);
  await run("35 3 * * *");
  expect(await reports()).toHaveLength(1);
  await run("35 4 * * *");
  expect(await reports()).toEqual([]);
});

test("records go 30 days after closing, not after 29", async () => {
  await send();
  fake.issues[0]!.state = "closed";
  await night();
  advance(29 * DAY);
  await night();
  expect(await reports()).toHaveLength(1);
  advance(DAY);
  await night();
  expect(await reports()).toEqual([]);
});

test("records go 30 days after Remove, not after 29", async () => {
  const { token } = await send();
  await call(post("/v1/reports/delete", { token }));
  advance(29 * DAY);
  await night();
  expect(await reports()).toHaveLength(1);
  advance(DAY + 1);
  await night();
  expect(await reports()).toEqual([]);
});

test("an open issue keeps its record", async () => {
  await send();
  advance(400 * DAY);
  await night();
  expect(await reports()).toHaveLength(1);
});

test("catches up on closing and reopening, up to the last day", async () => {
  await send();
  fake.issues[0]!.state = "closed";
  await night();
  expect((await reports())[0]).toMatchObject({ issue_state: "closed", closed_at: expect.any(Number) });
  advance(31 * DAY);
  fake.issues[0]!.state = "open";
  await night();
  expect((await reports())[0]).toMatchObject({ issue_state: "open", closed_at: null });
});

for (const gone of ["deleted", "transferred", "missing"] as const) {
  test(`an issue that is ${gone} counts as closed`, async () => {
    await send();
    fake.issues[0]!.gone = gone;
    await night();
    expect((await reports())[0]).toMatchObject({ issue_state: "closed" });
  });
}

test("a lost App access closes nothing", async () => {
  await send();
  fake.before = (_, path) => (path.startsWith("/repos") ? new Response("{}", { status: 404 }) : undefined);
  await night();
  expect((await reports())[0]).toMatchObject({ issue_state: "open", closed_at: null });
});

test("catches up on the label, also when the record is gone", async () => {
  await send();
  await send({ target: { type: "comment", issueNumber: 100 } });
  fake.issues[0]!.labels.push("reporter-blocked");
  await night();
  const [first] = await reports();
  expect(await rows("blocks")).toMatchObject([{ issue_number: 100, installation_hash: first!.installation_hash }]);

  await testEnv.DB.prepare("DELETE FROM reports").run();
  await night();
  expect(await rows("blocks")).toHaveLength(1);
  fake.issues[0]!.labels = [];
  await night();
  expect(await rows("blocks")).toEqual([]);
});

test("deleting an abusive issue does not lift its block", async () => {
  await send();
  fake.issues[0]!.labels.push("reporter-blocked");
  await night();
  fake.issues[0]!.gone = "deleted";
  await night();
  expect(await rows("blocks")).toHaveLength(1);
});

for (const kind of ["issue", "comment"] as const) {
  test(`a lost ${kind} is found after a day`, async () => {
    fake.addIssue();
    lose();
    const target = kind === "comment" ? { type: "comment", issueNumber: 100 } : { type: "new" };
    expect((await send({ target })).status).toBe(503);
    fake.loseAnswerTo = undefined;
    advance(DAY - 60);
    await night();
    expect((await reports())[0]!.status).toBe("pending");
    advance(120);
    await night();
    expect((await reports())[0]).toMatchObject({
      status: "published",
      issue_number: kind === "comment" ? 100 : 101,
      comment_id: kind === "comment" ? 9000 : null,
    });
  });
}

test("a report GitHub never got goes 30 days after it was sent", async () => {
  fail();
  await send();
  advance(29 * DAY);
  await night();
  expect(await reports()).toHaveLength(1);
  advance(DAY + 1);
  await night();
  expect(await reports()).toEqual([]);
});

test("a second lost send is looked for again", async () => {
  fail();
  const body = await send();
  advance(2 * DAY);
  await night();
  fake.before = undefined;
  lose();
  await call(post("/v1/reports", body));
  fake.loseAnswerTo = undefined;
  advance(2 * DAY);
  await night();
  expect((await reports())[0]!.status).toBe("published");
});

test("makes at most 40 GitHub calls, oldest-checked first, in few queries", async () => {
  await seed(60);
  const prepare = vi.spyOn(testEnv.DB, "prepare");
  await night();
  expect(fake.requests).toHaveLength(40);
  // One more is the cleanup. The free plan allows 50 queries in one run.
  expect(prepare.mock.calls.length).toBeLessThan(40);
  prepare.mockRestore();
  const asked = fake.requests.map((r) => r.path).filter((p) => /issues\/\d+$/.test(p));
  expect(asked[0]).toMatch(/1000$/);
  expect(asked).toHaveLength(38);

  await night();
  const unchecked = (await reports()).filter((r) => (r.checked_at as number) < 3000);
  expect(unchecked).toEqual([]);
});

test("sees a change to the relay's own issues the next night, however many there are", async () => {
  await seed(60);
  for (const issue of fake.issues) Object.assign(issue, { byApp: true, createdAt: 0 });
  Object.assign(fake.issues[59]!, { state: "closed", labels: ["reporter-blocked"], updatedAt: Date.now() });
  await night();
  expect((await reports())[59]).toMatchObject({ issue_number: 1059, issue_state: "closed" });
  expect(await rows("blocks")).toHaveLength(1);
});

test("does not undo what a webhook reports meanwhile", async () => {
  await send();
  advance(2);
  fake.delay = async (_, path) => {
    if (!path.endsWith("/issues")) return;
    // Closed and blocked after GitHub made up its answer.
    await testEnv.DB.batch([
      testEnv.DB.prepare("UPDATE reports SET issue_state = 'closed', closed_at = ?1, updated_at = ?1").bind(Math.floor(Date.now() / 1000)),
      testEnv.DB.prepare("INSERT INTO blocks SELECT installation_hash, issue_number, NULL, ?1, 0 FROM reports").bind(Math.floor(Date.now() / 1000)),
    ]);
  };
  await runDaily(testEnv);
  expect((await reports())[0]!.issue_state).toBe("closed");
  expect(await rows("blocks")).toHaveLength(1);
});

test("a failing step does not stop the others", async () => {
  await send();
  fake.issues[0]!.state = "closed";
  advance(2);
  const prepare = testEnv.DB.prepare.bind(testEnv.DB);
  vi.spyOn(testEnv.DB, "prepare").mockImplementation((sql) => {
    if (sql.includes("'pending' AND checked_at")) throw new Error("D1 is down");
    return prepare(sql);
  });
  await runDaily(testEnv);
  vi.restoreAllMocks();
  expect((await reports())[0]!.issue_state).toBe("closed");
});

test("one failing answer keeps what was learned and still deletes", async () => {
  await seed(3);
  await testEnv.DB.prepare("UPDATE reports SET removed_at = 1 WHERE report_id = 'r1002'").run();
  fake.issues[0]!.state = "closed";
  fake.before = (_, path) => (path.endsWith("/1001") ? new Response("{}", { status: 500 }) : undefined);
  await night();
  expect((await reports()).map((r) => [r.report_id, r.issue_state])).toEqual([["r1000", "closed"], ["r1001", "open"]]);
});

test("a maintainer blocks and unblocks whoever wrote a comment", async () => {
  fake.addIssue();
  const { installationId } = await send({ target: { type: "comment", issueNumber: 100 } });
  const run = (sql: string) => testEnv.DB.prepare(sql).all();
  expect((await run(blockCommentSql("1", false))).results).toEqual([]);
  expect((await run(blockCommentSql("9000", false))).results).toHaveLength(1);
  expect((await send({ installationId })).status).toBe(403);
  await night();
  expect((await run(blockCommentSql("9000", true))).results).toHaveLength(1);
  expect((await send({ installationId })).status).toBe(200);
  for (const bad of ["", "x", "1; DROP TABLE reports", "-1"]) expect(() => blockCommentSql(bad, false)).toThrow();
});

test("a maintainer lifts the block of an issue that no longer exists", async () => {
  await send();
  fake.issues[0]!.labels.push("reporter-blocked");
  await night();
  expect((await testEnv.DB.prepare(unblockIssueSql("100")).all()).results).toHaveLength(1);
  expect(await rows("blocks")).toEqual([]);
  expect(() => unblockIssueSql("1 OR 1")).toThrow();
});
