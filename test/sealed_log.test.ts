import { expect, test } from "vitest";
import { outputPath } from "../scripts/log_output";
import { findLogsSql, noLogMessage, readLogSql } from "../scripts/log_sql";
import { newLogKey, NoKey, openLog, printable, sealLog } from "../scripts/sealed_log";
import { parseReport } from "../src/validate";
import fixture from "./fixtures/sealed_log_v1.json";
import { rows, sendBody, testEnv } from "./support";

const id = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const text = "=== Submersion debug log ===\nDäive 水 \u{1F3C4}\n";

// The app seals the same way; both are held to this file.
test("opens the shared sample", async () => {
  expect(await openLog(fixture.sealed, fixture.reportId, [fixture.key])).toBe(fixture.text);
});

test("each recipient opens it, whatever other keys are there", async () => {
  const [first, second, other] = [await newLogKey(), await newLogKey(), await newLogKey()];
  const sealed = await sealLog(text, id, [first.publicKey, second.publicKey]);
  expect(await openLog(sealed, id, [first])).toBe(text);
  expect(await openLog(sealed, id, [other, second])).toBe(text);
  await expect(openLog(sealed, id, [other])).rejects.toThrow(NoKey);
  await expect(openLog(sealed, id, [])).rejects.toThrow(NoKey);
});

test("the relay takes what is sealed, down to an empty text", async () => {
  const key = await newLogKey();
  for (const content of ["", text]) {
    const log = await sealLog(content, id, [key.publicKey]);
    expect(parseReport(await sendBody({ log })).log).toBe(log);
  }
});

test("a changed byte or another report's ID does not open", async () => {
  const key = await newLogKey();
  const sealed = await sealLog(text, id, [key.publicKey]);
  await expect(openLog(sealed, id.replace("1a", "2a"), [key])).rejects.toThrow();
  const bytes = Uint8Array.from(atob(sealed), (c) => c.charCodeAt(0));
  for (const at of [0, 5, 36, 50, 70, bytes.length - 20, bytes.length - 1]) {
    const changed = Uint8Array.from(bytes);
    changed[at]! ^= 1;
    await expect(openLog(btoa(String.fromCharCode(...changed)), id, [key]), `byte ${at}`).rejects.toThrow();
  }
  for (const length of [0, 4, 36, 100, 130]) {
    const cut = btoa(String.fromCharCode(...bytes.slice(0, length)));
    await expect(openLog(cut, id, [key]), `cut at ${length}`).rejects.toThrow();
  }
});

test("a log that unpacks to more than 10 MB is refused", async () => {
  const key = await newLogKey();
  const sealed = await sealLog("0".repeat(20 * 1024 * 1024), id, [key.publicKey]);
  await expect(openLog(sealed, id, [key])).rejects.toThrow("too large");
});

test("a log cannot act on the terminal", () => {
  expect(printable("a\x1b[31mb\u009b\r\n\tc\x07\x7f\u202ed\u2066")).toBe("a[31mb\n\tcd");
  expect(printable(text)).toBe(text);
});

test("finds logs by issue or by reference", async () => {
  for (const [report, issue] of [[id, 7], [id.replace("1a", "2a"), 7], [id.replace("1a", "3a"), 8]] as const) {
    await testEnv.DB.prepare(
      `INSERT INTO reports (report_id, installation_hash, text_hash, kind, issue_number, is_comment, status, created_at, updated_at)
       VALUES (?, 'i', 't', 'bug', ?, 0, 'published', 0, 0)`,
    ).bind(report, issue).run();
    await testEnv.DB.prepare("INSERT INTO logs VALUES (?, 5, 3, 'abc')").bind(report).run();
  }
  const find = async (target: string, now = 6) =>
    (await testEnv.DB.prepare(findLogsSql(target, now)).all<{ report_id: string }>()).results.map((row) => row.report_id);
  expect(await rows("logs")).toHaveLength(3);
  expect(await find("7")).toHaveLength(2);
  expect(await find("#8")).toHaveLength(1);
  expect(await find("R-1A2B3C4D5E6F")).toEqual([id]);
  expect(await find("r-1a2b3c4d5e6f")).toEqual([id]);
  expect((await testEnv.DB.prepare(readLogSql(id)).first())!.body).toBe("abc");

  // The cleanup may be late, but nobody reads a log past its time.
  expect(await find("7", 90 * 86400 + 4)).toHaveLength(2);
  expect(await find("7", 90 * 86400 + 5)).toEqual([]);
});

test("nothing else gets into a statement", () => {
  for (const target of ["", "0", "7;", "7 OR 1=1", "R-1A2B", "R-1A2B3C4D5E6F'", "x"]) {
    expect(() => findLogsSql(target, 0), target).toThrow();
  }
  expect(() => readLogSql("' OR 1=1")).toThrow();
});

test("an issue number that finds no log points to the reference", () => {
  for (const issue of ["7", "#7"]) expect(noLogMessage(issue)).toContain("reference");
  expect(noLogMessage("R-1A2B3C4D5E6F")).toBe("No log: none was sent, or it was deleted.");
});

test("a log is saved where the command was typed, never into a checkout", () => {
  // A worktree has a file there and a clone has a folder.
  const checkouts = ["/home/me/relay/.git", "/home/me/app/.git"];
  const links: Record<string, string> = {
    "/home/me/notes": "/home/me/relay/docs",
    "/home/me/relay/out": "/home/me/Downloads",
  };
  const save = (file: string, from: string) =>
    outputPath(file, from, (path) => checkouts.includes(path), (folder) => links[folder] ?? folder);
  expect(save("crash.txt", "/home/me/Downloads")).toBe("/home/me/Downloads/crash.txt");
  expect(save("/tmp/crash.txt", "/home/me/relay")).toBe("/tmp/crash.txt");
  expect(save("../crash.txt", "/home/me/relay")).toBe("/home/me/crash.txt");
  // Where a link leads counts, not where it stands.
  expect(save("out/crash.txt", "/home/me/relay")).toBe("/home/me/Downloads/crash.txt");
  for (const [file, from] of [
    ["crash.txt", "/home/me/relay"],
    ["crash.txt", "/home/me/relay/docs"],
    ["../app/lib/crash.txt", "/home/me/relay"],
    ["/home/me/app/crash.txt", "/home/me/Downloads"],
    ["/home/me/notes/crash.txt", "/home/me/Downloads"],
    ["crash.txt", "/home/me/notes"],
  ] as const) {
    expect(() => save(file, from), `${file} from ${from}`).toThrow("outside");
  }
});
