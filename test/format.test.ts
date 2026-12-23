import { expect, test } from "vitest";
import { formatReport, reportReference } from "../src/format";
import cases from "./fixtures/format_v1.json";

// The app builds the preview from the same file.
for (const item of cases) {
  test(`builds the app's text: ${item.name}`, async () => {
    const built = await formatReport({
      ...item.input,
      kind: item.input.kind as "bug" | "change",
      environment: item.environment,
    });
    expect(built).toEqual({ title: item.title, body: item.body, hash: item.hash });
  });
}

test("the reference is the start of the report ID", () => {
  expect(reportReference("1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d")).toBe("R-1A2B3C4D5E6F");
});
