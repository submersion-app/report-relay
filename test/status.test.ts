import { beforeEach, expect, test, vi } from "vitest";
import { forgetToken } from "../src/github";
import { FakeGitHub } from "./fake_github";
import { answer, call, post, rows, sendBody } from "./support";

let fake: FakeGitHub;
beforeEach(() => {
  forgetToken();
  vi.spyOn(console, "error").mockImplementation(() => {});
  fake = new FakeGitHub();
});
const status = async (tokens: unknown) => answer(await call(post("/v1/reports/status", { tokens })));
const publish = async (changes = {}) => {
  const body = await sendBody(changes);
  await call(post("/v1/reports", body));
  return body;
};
const url = "https://github.com/submersion-app/submersion/issues";

test("tells the state of the reports asked for, and no others", async () => {
  const issue = await publish();
  const comment = await publish({ target: { type: "comment", issueNumber: 100 } });
  await publish();
  expect(await status([issue.token, comment.token, "0".repeat(64)])).toEqual([200, {
    reports: expect.toSatisfy((reports: { isComment: boolean }[]) => {
      expect(reports.sort((a, b) => Number(a.isComment) - Number(b.isComment))).toEqual([
        { token: issue.token, issueNumber: 100, issueUrl: `${url}/100`, isComment: false, textHash: issue.textHash, state: "open" },
        { token: comment.token, issueNumber: 100, issueUrl: `${url}/100#issuecomment-9000`, isComment: true, textHash: comment.textHash, state: "open" },
      ]);
      return true;
    }),
  }]);
  expect(await status([])).toEqual([200, { reports: [] }]);
});

test("a pending report is left out", async () => {
  fake.loseAnswerTo = (method, path) => method === "POST" && path.endsWith("/issues");
  const { token } = await publish();
  expect(await status([token])).toEqual([200, { reports: [] }]);
});

test("takes 100 tokens and refuses 101 or anything else", async () => {
  const token = (n: number) => n.toString(16).padStart(64, "0");
  const known = await publish();
  const hundred = [known.token, ...Array.from({ length: 99 }, (_, i) => token(i))];
  expect(await status(hundred)).toMatchObject([200, { reports: [{ token: known.token }] }]);
  for (const bad of [[...hundred, token(100)], "x", ["short"], [1], null]) {
    expect(await status(bad)).toMatchObject([400, { error: "invalid" }]);
  }
});

test("Remove forgets the token and keeps what a block needs", async () => {
  const { token } = await publish();
  const [before] = await rows("reports");
  const removed = await call(post("/v1/reports/delete", { token }));
  expect(await answer(removed)).toEqual([204, null]);

  const [after] = await rows("reports");
  expect(after).toMatchObject({ token_hash: null, installation_hash: before!.installation_hash });
  expect(after!.removed_at).toBeCloseTo(Date.now() / 1000, -1);
  expect(await status([token])).toEqual([200, { reports: [] }]);
});

test("Remove answers the same for a token it does not know", async () => {
  expect((await call(post("/v1/reports/delete", { token: "0".repeat(64) }))).status).toBe(204);
  expect((await call(post("/v1/reports/delete", { token: "x" }))).status).toBe(400);
});
