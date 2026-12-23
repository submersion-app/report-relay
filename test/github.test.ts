import { beforeEach, expect, test, vi } from "vitest";
import { buildText } from "../src/format";
import { GitHub, forgetToken } from "../src/github";
import { FakeGitHub } from "./fake_github";
import { advance, publicKey, testEnv } from "./support";

let fake: FakeGitHub;
let github: GitHub;
beforeEach(() => {
  forgetToken();
  vi.spyOn(console, "error").mockImplementation(() => {});
  fake = new FakeGitHub();
  github = new GitHub(testEnv);
});
const unavailable = { code: "github_unavailable" };
const bytes = (text: string) =>
  Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));

test("signs in as the App and reuses the token until shortly before it ends", async () => {
  await github.userExists("octo-cat");
  await new GitHub(testEnv).userExists("octo-cat");
  expect(fake.tokensIssued).toBe(1);

  const [head, claims, signature] = fake.requests[0]!.headers.get("authorization")!.slice(7).split(".");
  const signed = new TextEncoder().encode(`${head}.${claims}`);
  expect(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, bytes(signature!), signed)).toBe(true);
  const { iss, iat, exp } = JSON.parse(atob(claims!));
  expect(iss).toBe("77");
  expect(exp - iat).toBeLessThanOrEqual(600);
  expect(fake.requests[1]!.headers.get("authorization")).toBe("Bearer ghs_1");

  advance(54 * 60);
  await github.userExists("octo-cat");
  expect(fake.tokensIssued).toBe(1);
  advance(2 * 60);
  await github.userExists("octo-cat");
  expect(fake.tokensIssued).toBe(2);
});

test("a refused token is not used again", async () => {
  await github.userExists("octo-cat");
  fake.before = (_, path) => (path.startsWith("/users") ? new Response("{}", { status: 401 }) : undefined);
  await expect(github.userExists("octo-cat")).rejects.toMatchObject(unavailable);
  fake.before = undefined;
  expect(await github.userExists("octo-cat")).toBe(true);
  expect(fake.tokensIssued).toBe(2);
});

test("an issue gets its type and the label", async () => {
  const bug = await github.createIssue("Bug title", "body", "bug");
  await github.createIssue("Wish", "body", "change");

  expect(fake.issues[0]).toMatchObject({
    number: bug, title: "Bug title", body: "body", type: "Bug", labels: ["reported-in-app"],
  });
  expect(fake.issues[1]!.type).toBe("Feature");
});

test("a comment starts with the title, which stays literal", async () => {
  const { number } = fake.addIssue();
  await github.createComment(number, "A </pre> <b>title</b> @octocat", "### What happened");
  expect(fake.comments[0]!.body).toBe(
    "<pre>A &lt;/pre&gt; &lt;b&gt;title&lt;/b&gt; @octocat</pre>\n\n### What happened",
  );
});

test("a title cannot change what is searched", async () => {
  await github.searchOpenIssues('repo:x is:closed "a b" -label:c NOT (d) OR user:y');
  const scope = " repo:submersion-app/submersion is:issue is:open";
  const queries = fake.requests.map((r) => r.url.searchParams.get("q")).filter((q) => q !== null);
  expect(queries).toEqual([
    `repo x is closed a b label c d user y${scope}`,
    `(closed OR label OR repo OR user)${scope}`,
  ]);
});

test("a long title is cut and an empty one is not searched", async () => {
  await github.searchOpenIssues("x".repeat(120) + " " + "\u{1F3C4}y".repeat(120));
  const words = fake.requests.at(-1)!.url.searchParams.get("q")!.split(" repo:")[0]!;
  expect(words.length).toBeLessThanOrEqual(200);
  const before = fake.requests.length;
  expect(await github.searchOpenIssues("?! \u{1F3C4}")).toEqual([]);
  expect(fake.requests).toHaveLength(before);
});

test("offers up to five similar issues", async () => {
  fake.similar = [1, 2, 3, 4, 5, 6].map((n) => fake.addIssue({ number: n, title: `Issue ${n}` }).number);
  const found = await github.searchOpenIssues("Issue");
  expect(found).toHaveLength(5);
  expect(found[0]).toEqual({
    number: 1, title: "Issue 1", url: "https://github.com/submersion-app/submersion/issues/1",
  });
});

test("knows whether a user exists", async () => {
  expect(await github.userExists("octo-cat")).toBe(true);
  expect(await github.userExists("nobody")).toBe(false);
});

for (const status of [403, 429, 500, 503]) {
  test(`${status} means GitHub is unavailable`, async () => {
    await github.userExists("octo-cat");
    fake.before = () => new Response("{}", { status });
    await expect(github.createIssue("t", "b", "bug")).rejects.toMatchObject(unavailable);
    await expect(github.getIssue(1)).rejects.toMatchObject(unavailable);
    await expect(github.userExists("octo-cat")).rejects.toMatchObject(unavailable);
  });
}

test("a dropped connection means GitHub is unavailable", async () => {
  fake.loseAnswerTo = () => true;
  await expect(github.userExists("octo-cat")).rejects.toMatchObject(unavailable);
});

test("reads an issue", async () => {
  const { number } = fake.addIssue({ state: "closed", labels: ["a", "b"] });
  expect(await github.getIssue(number)).toEqual({ state: "closed", labels: ["a", "b"], takesComments: false });
  expect(await github.getIssue(fake.addIssue().number)).toMatchObject({ takesComments: true });
  expect(await github.getIssue(fake.addIssue({ locked: true }).number)).toMatchObject({ takesComments: false });
  expect(await github.getIssue(fake.addIssue({ isPullRequest: true }).number)).toMatchObject({ takesComments: false });
});

test("a deleted or transferred issue is gone", async () => {
  expect(await github.getIssue(fake.addIssue({ gone: "deleted" }).number)).toBe("gone");
  expect(await github.getIssue(fake.addIssue({ gone: "transferred" }).number)).toBe("gone");
});

test("an issue of a renamed repository is not gone", async () => {
  const { number } = fake.addIssue();
  fake.renamed = true;
  await expect(github.getIssue(number)).rejects.toMatchObject(unavailable);
});

test("a report that quotes a reference is not taken for it", async () => {
  const quoting = `Could not send ${ref}</pre>\n\nSent from the app without a GitHub account. Reference ${ref}`;
  const body = bodyOf("11111111-3456-4000-8000-000000000000", quoting);
  const { number } = fake.addIssue({ body, byApp: true });
  await github.createComment(number, "t", body);
  expect(await github.findByReference(ref, since(), null)).toBeNull();
  expect(await github.findByReference(ref, since(), number)).toBeNull();
});

test("offers issues that share two words when none has them all", async () => {
  const near = fake.addIssue({ title: "Dive profile chart hover popup is bright white in dark mode" });
  const more = fake.addIssue({ title: "Bright popup in dark mode" });
  const far = fake.addIssue({ title: "Dive profile removal and dark" });
  const off = fake.addIssue({ title: "Dark roast" });
  fake.related = [off, far, near, more].map((issue) => issue.number);
  const found = await github.searchOpenIssues("The popup is too bright in dark mode OR");
  expect(found.map((issue) => issue.number)).toEqual([near.number, more.number]);
  const query = fake.requests.at(-1)!.url.searchParams.get("q");
  expect(query).toBe("(bright OR popup OR dark OR mode) repo:submersion-app/submersion is:issue is:open");
});

test("one word is searched once", async () => {
  await github.searchOpenIssues("The crash");
  expect(fake.count("GET", /^\/search/)).toBe(1);
});

test("a 404 is gone only while the repository answers", async () => {
  expect(await github.getIssue(404)).toBe("gone");
  fake.before = (_, path) => (path.startsWith("/repos") ? new Response("{}", { status: 404 }) : undefined);
  await expect(github.getIssue(404)).rejects.toMatchObject(unavailable);
});

/** The body of the relay's report with this ID. */
const bodyOf = (reportId: string, description = "x") =>
  buildText({
    kind: "bug", reportId, title: "t", description, steps: [], expected: "", githubUsername: "octo-cat",
    environment: { appVersion: "1", platform: "p", osVersion: "1" },
  }).body;
const abc = bodyOf("abcdef12-3456-4000-8000-000000000000");
const ref = "R-ABCDEF123456";
const since = () => Math.floor(Date.now() / 1000);

test("finds its own issue by reference, also on a later page", async () => {
  const mine = fake.addIssue({ body: abc.replaceAll("\n", "\r\n"), byApp: true });
  for (let i = 0; i < 120; i++) fake.addIssue({ byApp: true });
  expect(await github.findByReference(ref, since(), null)).toEqual({
    issueNumber: mine.number, commentId: null, state: "open",
  });
  expect(await github.findByReference("R-XYZ", since(), null)).toBeNull();
});

test("finds its own comment by reference", async () => {
  const { number } = fake.addIssue();
  const id = await github.createComment(number, "t", abc);
  expect(await github.findByReference(ref, since(), number)).toEqual({
    issueNumber: number, commentId: id, state: "open",
  });
  expect(await github.findByReference(ref, since(), null)).toBeNull();
});

test("a reference someone else wrote does not count", async () => {
  const { number } = fake.addIssue({ body: abc });
  fake.comments.push({ id: 1, issue: number, body: abc, byApp: false, createdAt: Date.now() });
  expect(await github.findByReference(ref, since(), null)).toBeNull();
  expect(await github.findByReference(ref, since(), number)).toBeNull();
});
