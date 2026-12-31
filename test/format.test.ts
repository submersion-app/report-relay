import { expect, test } from "vitest";
import { clean, formatReport, reportReference } from "../src/format";
import v1 from "./fixtures/format_v1.json";
import v2 from "./fixtures/format_v2.json";

// The app builds the preview from the same files.
for (const item of [...v1, ...v2]) {
  test(`builds the app's text: ${item.name}`, async () => {
    const built = await formatReport({
      ...item.input,
      kind: item.input.kind as "bug" | "change",
      environment: item.environment,
    });
    expect(built).toEqual({ title: item.title, body: item.body, hash: item.hash });
  });
}

test("trims only the end, whatever it is made of", () => {
  const middle = `a${" ".repeat(5_000)}\n\t b`;
  expect(clean(`${middle} \t\n \n`)).toBe(middle);
  expect(clean(" \n\t")).toBe("");
  // Other blank characters count as text, as in the app.
  expect(clean("a\u3000")).toBe("a\u3000");
});

test("the reference is the start of the report ID", () => {
  expect(reportReference("1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d")).toBe("R-1A2B3C4D5E6F");
});
