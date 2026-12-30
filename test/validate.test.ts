import { expect, test } from "vitest";
import { RelayError } from "../src/http";
import { parseReport, type Report } from "../src/validate";
import { fakeLog, sendBody } from "./support";

async function problem(changes: Record<string, unknown>): Promise<string | undefined | null> {
  const body = { ...(await sendBody()), ...changes };
  try {
    parseReport(body);
    return null;
  } catch (error) {
    expect(error).toBeInstanceOf(RelayError);
    expect((error as RelayError).code).toBe("invalid");
    return (error as RelayError).field;
  }
}

test("takes what the app sends", async () => {
  const body = await sendBody({ target: { type: "comment", issueNumber: 7 } });
  const report: Report = parseReport(body);
  expect(report.target).toEqual({ type: "comment", issueNumber: 7 });
  expect(report.title).toBe("Chart is empty");
});

// A surfer is one code point and two UTF-16 units.
const surfer = "\u{1F3C4}";
for (const [field, limit] of [["title", 120], ["description", 10000], ["expected", 2000]] as const) {
  test(`${field} may hold ${limit} code points`, async () => {
    expect(await problem({ [field]: surfer.repeat(limit) })).toBeNull();
    expect(await problem({ [field]: surfer.repeat(limit + 1) })).toBe(field);
  });
}

test("20 steps of 500 code points", async () => {
  const step = surfer.repeat(500);
  expect(await problem({ steps: Array(20).fill(step), description: "x" })).toBeNull();
  expect(await problem({ steps: Array(21).fill("x") })).toBe("steps");
  expect(await problem({ steps: [`${step}x`] })).toBe("steps");
  expect(await problem({ steps: [1] })).toBe("steps");
  expect(await problem({ steps: "x" })).toBe("steps");
});

test("a title and a description are needed", async () => {
  expect(await problem({ title: " \n " })).toBe("title");
  expect(await problem({ description: "\u0007" })).toBe("description");
  expect(await problem({ title: undefined })).toBe("title");
});

test("a change request has no steps and no expected result", async () => {
  expect(await problem({ kind: "change", steps: [], expected: "" })).toBeNull();
  expect(await problem({ kind: "change", expected: "" })).toBe("steps");
  expect(await problem({ kind: "change", steps: [] })).toBe("expected");
});

test("a user name follows GitHub's rule", async () => {
  for (const name of ["", "octo-cat", "a", "x".repeat(39)]) {
    expect(await problem({ githubUsername: name }), name).toBeNull();
  }
  for (const name of ["-a", "a-", "a--b", "a b", "a/b", "@a", "x".repeat(40), "a\n"]) {
    expect(await problem({ githubUsername: name }), name).toBe("githubUsername");
  }
});

test("refuses unknown versions, IDs and targets", async () => {
  for (const changes of [
    { formatVersion: 3 },
    { formatVersion: "1" },
    { reportId: "x" },
    { token: "a".repeat(63) },
    { installationId: 5 },
    { textHash: "" },
    { kind: "question" },
    { target: { type: "other" } },
    { target: { type: "comment" } },
    { target: { type: "comment", issueNumber: 0 } },
    { target: { type: "comment", issueNumber: 1.5 } },
    { target: null },
    { environment: null },
  ]) {
    expect(await problem(changes), JSON.stringify(changes)).toBeTypeOf("string");
  }
  for (const body of [null, [], "x", 1]) expect(() => parseReport(body)).toThrow(RelayError);
});

test("environment fields hold at most 100 code points", async () => {
  const environment = { appVersion: "1", platform: "web", osVersion: surfer.repeat(100) };
  expect(await problem({ environment })).toBeNull();
  expect(await problem({ environment: { ...environment, platform: "x".repeat(101) } })).toBe("environment");
});

// Escaping makes `<` four characters, and GitHub takes 65536 in all.
test("text that GitHub would refuse as too long is refused here", async () => {
  expect(await problem({ description: "&".repeat(10000), expected: "&".repeat(2000), steps: Array(20).fill("&".repeat(500)) })).toBe("description");
});

test("a log and format 2 need each other", async () => {
  const withLog = parseReport(await sendBody({ log: fakeLog() }));
  expect([withLog.log, withLog.hasLog]).toEqual([fakeLog(), true]);
  const without = parseReport(await sendBody());
  expect([without.log, without.hasLog]).toEqual([null, false]);

  expect(await problem({ formatVersion: 2 })).toBe("log");
  expect(await problem({ formatVersion: 1, log: fakeLog() })).toBe("log");
  expect(await problem({ formatVersion: 3, log: fakeLog() })).toBe("formatVersion");
});

test("a change request has no log", async () => {
  expect(await problem({ formatVersion: 2, kind: "change", steps: [], expected: "", log: fakeLog() })).toBe("log");
});

test("a log is the base64 of something sealed", async () => {
  const start = fakeLog(396);
  for (const log of [7, null, "", fakeLog(401), `${start}-_-_`, `BBBB${start}`, `${start}=AAA`, `${start}A===`]) {
    expect(await problem({ formatVersion: 2, log }), String(log).slice(-8)).toBe("log");
  }
  expect(await problem({ formatVersion: 2, log: fakeLog(700_000) })).toBeNull();
});
