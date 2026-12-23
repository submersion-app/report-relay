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

const url = "https://github.com/submersion-app/submersion/issues";
const send = async (body: unknown, ip?: string) => answer(await call(post("/v1/reports", body, ip)));
const unavailable = [503, { error: "github_unavailable" }];
const lose = () => {
  fake.loseAnswerTo = (method, path) => method === "POST" && path.endsWith("/issues");
};
const creates = () => fake.count("POST", /\/issues$/);

test("publishes a report as an issue", async () => {
  const body = await sendBody({ githubUsername: "octo-cat" });
  expect(await send(body)).toEqual([200, {
    result: "published", issueNumber: 100, issueUrl: `${url}/100`, isComment: false, textHash: body.textHash,
  }]);
  expect(fake.issues[0]!.title).toBe("Chart is empty");
  expect(fake.issues[0]!.body).toContain("GitHub user: @octo-cat");
});

test("refuses text that differs from the preview", async () => {
  expect(await send({ ...(await sendBody()), title: "Changed" })).toEqual([409, { error: "text_mismatch" }]);
  expect(fake.requests).toEqual([]);
});

test("offers similar issues first, once", async () => {
  fake.similar = [fake.addIssue({ title: "Empty chart" }).number];
  const body = await sendBody();
  expect(await send(body)).toEqual([200, {
    result: "similar", issues: [{ number: 100, title: "Empty chart", url: `${url}/100` }],
  }]);
  expect(creates()).toBe(0);
  expect(await rows("reports")).toEqual([]);

  expect(await send({ ...body, target: { type: "new" } })).toMatchObject([200, { result: "published" }]);
});

test("publishes without suggestions when the search fails", async () => {
  fake.similar = [fake.addIssue().number];
  fake.before = (_, path) => (path === "/search/issues" ? new Response("{}", { status: 403 }) : undefined);
  expect(await send(await sendBody())).toMatchObject([200, { result: "published" }]);
});

test("adds a report to an existing issue", async () => {
  const { number } = fake.addIssue();
  const body = await sendBody({ target: { type: "comment", issueNumber: number } });
  expect(await send(body)).toEqual([200, {
    result: "published", issueNumber: number, issueUrl: `${url}/${number}#issuecomment-9000`,
    isComment: true, textHash: body.textHash,
  }]);
  expect(creates()).toBe(0);
});

test("an issue that takes no comments is target_closed, and another choice works at once", async () => {
  for (const issue of [{ state: "closed" }, { locked: true }, { gone: "deleted" }, { isPullRequest: true }] as const) {
    const { number } = fake.addIssue(issue);
    const body = await sendBody({ target: { type: "comment", issueNumber: number } });
    expect(await send(body)).toEqual([409, { error: "target_closed" }]);
    expect(await send({ ...body, target: { type: "new" } })).toMatchObject([200, { result: "published" }]);
  }
});

test("an unknown user name publishes nothing", async () => {
  expect(await send(await sendBody({ githubUsername: "nobody" }))).toEqual([
    400, { error: "invalid", field: "githubUsername" },
  ]);
  expect(creates()).toBe(0);
});

test("a repeated send returns the first result", async () => {
  const body = await sendBody();
  const first = await send(body);
  const edited = await sendBody({ ...body, title: "Edited", textHash: undefined });
  expect(await send(edited)).toEqual(first);
  expect(creates()).toBe(1);
});

test("a report ID needs its token", async () => {
  const body = await sendBody();
  await send(body);
  expect(await send({ ...body, token: "0".repeat(64) })).toEqual([400, { error: "invalid", field: "token" }]);
});

test("the same report twice at once is one issue", async () => {
  const body = await sendBody();
  const answers = await Promise.all([1, 2, 3].map(() => send(body)));
  expect(creates()).toBe(1);
  expect(answers.filter(([status]) => status === 200).length).toBeGreaterThan(0);
  for (const [status] of answers) expect([200, 503]).toContain(status);
});

for (const kind of ["issue", "comment"] as const) {
  test(`an ${kind} whose answer was lost is found again, not repeated`, async () => {
    const open = fake.addIssue();
    const target = kind === "issue" ? { type: "new" as const } : { type: "comment" as const, issueNumber: open.number };
    const body = await sendBody({ target });
    fake.loseAnswerTo = (method, path) => method === "POST" && /\/(issues|comments)$/.test(path);
    expect(await send(body)).toEqual(unavailable);
    fake.loseAnswerTo = undefined;
    expect(await send(body)).toEqual(unavailable);

    advance(61);
    const edited = await sendBody({ ...body, title: "Edited", textHash: undefined });
    expect(await send(edited)).toMatchObject([200, {
      result: "published", isComment: kind === "comment", textHash: body.textHash,
    }]);
    expect(fake.count("POST", /\/(issues|comments)$/)).toBe(1);
  });
}

test("a report GitHub never got is sent again after a minute, edits included", async () => {
  const body = await sendBody();
  fake.before = (method, path) =>
    method === "POST" && path.endsWith("/issues") ? new Response("{}", { status: 502 }) : undefined;
  expect(await send(body)).toEqual(unavailable);
  fake.before = undefined;
  expect(await send(body)).toEqual(unavailable);

  advance(61);
  const edited = await sendBody({ ...body, title: "Edited", textHash: undefined });
  expect(await send(edited)).toMatchObject([200, { result: "published", textHash: edited.textHash }]);
  expect(fake.issues).toHaveLength(1);
});

test("a send GitHub refused can be repeated at once and does not count", async () => {
  const body = await sendBody();
  fake.before = (method, path) =>
    method === "POST" && path.endsWith("/issues") ? new Response("{}", { status: 403 }) : undefined;
  for (let i = 0; i < 6; i++) expect(await send(body)).toEqual(unavailable);
  fake.before = undefined;
  expect(await send(body)).toMatchObject([200, { result: "published" }]);
});

test("nothing is posted while a lost report cannot be looked for", async () => {
  const body = await sendBody();
  fake.loseAnswerTo = (method, path) => method === "POST" && path.endsWith("/issues");
  await send(body);
  advance(61);
  fake.before = (method, path) =>
    method === "GET" && path.endsWith("/issues") ? new Response("{}", { status: 500 }) : undefined;
  expect(await send(body)).toEqual(unavailable);
  expect(creates()).toBe(1);
});

for (const slowOneFails of [false, true]) {
  test(`a slow retry that lost its turn ${slowOneFails ? "removes no record" : "does not post"}`, async () => {
    const body = await sendBody({ githubUsername: "octo-cat", target: { type: "new" } });
    fake.before = (method, path) =>
      method === "POST" && path.endsWith("/issues") ? new Response("{}", { status: 502 }) : undefined;
    await send(body);
    fake.before = undefined;
    const failed = creates();
    advance(61);

    // The first retry hangs at the user name until the second one is posting,
    // and the second one's answer comes after the first is done.
    const posting = Promise.withResolvers<void>();
    let fast: Promise<unknown> | undefined;
    fake.delay = async (method, path) => {
      if (path.startsWith("/users") && fast === undefined) {
        advance(61);
        fast = send(body);
        await posting.promise;
        if (slowOneFails) throw new TypeError("connection lost");
      } else if (method === "POST" && path.endsWith("/issues")) {
        posting.resolve();
        await slow;
      }
    };
    const slow = send(body);
    expect(await slow).toEqual(unavailable);
    expect(await fast).toMatchObject([200, { result: "published" }]);
    expect(await send(body)).toMatchObject([200, { result: "published" }]);
    expect(creates() - failed).toBe(1);
  });
}

test("a lost report is found although its label is gone", async () => {
  const body = await sendBody();
  lose();
  await send(body);
  fake.loseAnswerTo = undefined;
  fake.issues[0]!.labels = [];
  advance(61);
  expect(await send(body)).toMatchObject([200, { result: "published" }]);
  expect(creates()).toBe(1);
});

test("a blocked installation publishes nothing", async () => {
  const body = await sendBody();
  await send(body);
  await testEnv.DB.prepare(
    "INSERT INTO blocks (installation_hash, issue_number, created_at) SELECT installation_hash, issue_number, 0 FROM reports",
  ).run();
  const next = await sendBody({ installationId: body.installationId });
  expect(await send(next)).toEqual([403, { error: "blocked" }]);
  expect(creates()).toBe(1);
});

test("the database holds nothing of what was sent", async () => {
  const body = await sendBody({ title: "Private title", description: "Private words", githubUsername: "octo-cat" });
  await send(body, "198.51.100.7");
  const stored = JSON.stringify([await rows("reports"), await rows("rate_counts"), await rows("blocks")]);
  expect(await rows("rate_counts")).toHaveLength(3);
  for (const secret of ["Private", "octo-cat", body.token, body.installationId, "198.51.100.7", "Import", "android"]) {
    expect(stored).not.toContain(secret);
  }
  const plain = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("198.51.100.7"));
  const hex = [...new Uint8Array(plain)].map((b) => b.toString(16).padStart(2, "0")).join("");
  expect(stored).not.toContain(hex);
});
