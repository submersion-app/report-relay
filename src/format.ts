/**
 * The public text of a report. The app builds the same text for its preview,
 * and test/fixtures holds both to it. A change to the output needs a new format
 * version in both. Version 2 is version 1 with the line about a log.
 */

export interface ReportText {
  kind: "bug" | "change";
  title: string;
  description: string;
  steps: string[];
  expected: string;
  githubUsername: string;
  reportId: string;
  /** Whether a debug log goes with the report, which the text then says. */
  hasLog?: boolean;
  environment: { appVersion: string; platform: string; osVersion: string };
}

/** Longest line inside a block, in code points. GitHub does not wrap `<pre>`. */
const lineLength = 100;

/** The public code that identifies a report on GitHub. */
export function reportReference(reportId: string): string {
  return `R-${reportId.replaceAll("-", "").slice(0, 12).toUpperCase()}`;
}

/** How the relay's own part of a report starts. */
export const reportFooter = (reference: string): string =>
  `Sent from the app without a GitHub account. Reference ${reference}`;

export async function formatReport(
  report: ReportText,
): Promise<{ title: string; body: string; hash: string }> {
  const { title, body } = buildText(report);
  const bytes = new TextEncoder().encode(`${title}\n${body}`);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return { title, body, hash: toHex(digest) };
}

export function buildText(report: ReportText): { title: string; body: string } {
  const isBug = report.kind === "bug";
  const steps = report.steps.map(oneLine).filter((step) => step !== "");
  const expected = clean(report.expected);
  const { appVersion, platform, osVersion } = report.environment;
  const parts = [
    section(isBug ? "What happened" : "What I would like", clean(report.description)),
  ];
  if (isBug && steps.length > 0) {
    const numbered = steps.map((step, index) => `${index + 1}. ${step}`);
    parts.push(section("Steps to reproduce", numbered.join("\n")));
  }
  if (isBug && expected !== "") parts.push(section("Expected behavior", expected));
  const lines = [oneLine(`Submersion ${appVersion}`), oneLine(`${platform} ${osVersion}`)];
  if (report.hasLog) lines.push("Debug log: sent privately to the maintainers");
  parts.push(section("Environment", lines.join("\n")));
  let footer = reportFooter(reportReference(report.reportId));
  const username = report.githubUsername.trim().replace(/^@/, "");
  if (username !== "") footer += `\nGitHub user: @${username}`;
  parts.push(footer);
  return { title: oneLine(report.title), body: parts.join("\n\n") };
}

const section = (heading: string, text: string) => `### ${heading}\n${block(text)}`;

// These name the characters they act on instead of using trim() or \s, whose
// idea of whitespace differs between JavaScript and the app's Dart.

export function clean(text: string): string {
  const cleaned = text
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F]/g, "")
    .replace(/^\n+/, "");
  // Not /[ \t\n]+$/: on a long run inside the text, that takes longer than the
  // free plan allows for a whole request.
  let end = cleaned.length;
  while (end > 0 && " \t\n".includes(cleaned[end - 1]!)) end--;
  return cleaned.slice(0, end);
}

export const oneLine = (text: string): string =>
  clean(text)
    .replace(/[ \t\n]+/g, " ")
    .replace(/^ +| +$/g, "");

/** Text GitHub shows as it is: not formatted, linked or notifying anyone. */
export function block(text: string): string {
  const escaped = text
    .split("\n")
    .flatMap(wrap)
    .join("\n")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
  return `<pre>${escaped}</pre>`;
}

/** Cuts [line] at the last space that fits, or at the limit without one. */
function wrap(line: string): string[] {
  let rest = Array.from(line);
  const lines: string[] = [];
  while (rest.length > lineLength) {
    const cut = rest.lastIndexOf(" ", lineLength);
    const atSpace = cut > 0;
    lines.push(rest.slice(0, atSpace ? cut : lineLength).join(""));
    rest = rest.slice(atSpace ? cut + 1 : lineLength);
  }
  return [...lines, rest.join("")];
}

export const toHex = (buffer: ArrayBuffer): string =>
  Array.from(new Uint8Array(buffer), (byte) => byte.toString(16).padStart(2, "0")).join("");
