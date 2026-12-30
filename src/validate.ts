import { buildText, clean, oneLine, type ReportText } from "./format";
import { RelayError } from "./http";

export type Target =
  | { type: "undecided" }
  | { type: "new" }
  | { type: "comment"; issueNumber: number };

export interface Report extends ReportText {
  token: string;
  installationId: string;
  textHash: string;
  target: Target;
  /** The sealed debug log in base64, which only the maintainers can open. */
  log: string | null;
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const hex64 = /^[0-9a-f]{64}$/;
const username = /^[A-Za-z0-9](?:-?[A-Za-z0-9])*$/;

const base64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** How the base64 of a sealed log starts: `SLG1`, its format and version. */
const logStart = "U0xHM";
/** The parts of a sealed log other than its text, for one recipient. */
const minLog = 4 * Math.ceil((4 + 32 + 1 + 68 + 12 + 16) / 3);

/** GitHub takes 65536 characters; a comment also carries the title. */
const maxBody = 64000;

type Fields = Record<string, unknown>;

export function parseReport(json: unknown): Report {
  const body = object(json);
  const version = body.formatVersion;
  if (version !== 1 && version !== 2) throw new RelayError("invalid", "formatVersion");
  const kind = body.kind;
  if (kind !== "bug" && kind !== "change") throw new RelayError("invalid", "kind");
  const environment = object(body.environment, "environment");
  const log = parseLog(body.log, version === 2, kind);
  const report: Report = {
    kind,
    reportId: matching(body, "reportId", uuid),
    token: parseToken(body.token),
    installationId: matching(body, "installationId", uuid),
    textHash: matching(body, "textHash", hex64),
    title: text(body.title, 120, "title"),
    description: text(body.description, 10000, "description"),
    steps: steps(body.steps),
    expected: text(body.expected, 2000, "expected"),
    githubUsername: text(body.githubUsername, 39, "githubUsername"),
    environment: {
      appVersion: text(environment.appVersion, 100, "environment"),
      platform: text(environment.platform, 100, "environment"),
      osVersion: text(environment.osVersion, 100, "environment"),
    },
    target: target(body.target),
    log,
    hasLog: log !== null,
  };
  if (oneLine(report.title) === "") throw new RelayError("invalid", "title");
  if (clean(report.description) === "") throw new RelayError("invalid", "description");
  if (kind === "change" && report.steps.length > 0) throw new RelayError("invalid", "steps");
  if (kind === "change" && report.expected !== "") throw new RelayError("invalid", "expected");
  if (report.githubUsername !== "" && !username.test(report.githubUsername)) {
    throw new RelayError("invalid", "githubUsername");
  }
  if (buildText(report).body.length > maxBody) throw new RelayError("invalid", "description");
  return report;
}

/** Checks the shape only: decoding would cost most of a request's time. */
function parseLog(value: unknown, isExpected: boolean, kind: Report["kind"]): string | null {
  if (!isExpected && value === undefined) return null;
  if (
    !isExpected ||
    kind !== "bug" ||
    typeof value !== "string" ||
    value.length < minLog ||
    value.length % 4 !== 0 ||
    !value.startsWith(logStart) ||
    !base64.test(value)
  ) {
    throw new RelayError("invalid", "log");
  }
  return value;
}

export function parseToken(value: unknown): string {
  if (typeof value !== "string" || !hex64.test(value)) throw new RelayError("invalid", "token");
  return value;
}

export function object(value: unknown, field?: string): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RelayError("invalid", field);
  }
  return value as Fields;
}

function matching(body: Fields, field: string, pattern: RegExp): string {
  const value = body[field];
  if (typeof value !== "string" || !pattern.test(value)) throw new RelayError("invalid", field);
  return value;
}

/** A string of at most [limit] code points, as the app counts them. */
function text(value: unknown, limit: number, field: string): string {
  if (typeof value !== "string" || (value.length > limit && Array.from(value).length > limit)) {
    throw new RelayError("invalid", field);
  }
  return value;
}

function steps(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 20) throw new RelayError("invalid", "steps");
  return value.map((step) => text(step, 500, "steps"));
}

function target(value: unknown): Target {
  const { type, issueNumber } = object(value, "target");
  if (type === "undecided" || type === "new") return { type };
  if (type === "comment" && Number.isSafeInteger(issueNumber) && (issueNumber as number) > 0) {
    return { type, issueNumber: issueNumber as number };
  }
  throw new RelayError("invalid", "target");
}
