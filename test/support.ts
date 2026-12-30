import { env } from "cloudflare:test";
import { vi } from "vitest";
import { formatReport } from "../src/format";
import type { Env } from "../src/http";
import { deleteExpired, runDaily } from "../src/daily";
import worker from "../src/index";
import type { Report } from "../src/validate";

/** The secrets a deployment holds, made up for the tests. */
const keys = (await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
)) as CryptoKeyPair;
const der = (await crypto.subtle.exportKey("pkcs8", keys.privateKey)) as ArrayBuffer;
const base64 = btoa(String.fromCharCode(...new Uint8Array(der)));

export const publicKey = keys.publicKey;
export const testEnv: Env = {
  ...(env as unknown as Env),
  // Not from wrangler.toml: that names whichever repository is being served.
  GITHUB_REPOSITORY: "submersion-app/submersion",
  GITHUB_APP_ID: "77",
  GITHUB_APP_SLUG: "relay",
  GITHUB_INSTALLATION_ID: "88",
  GITHUB_APP_KEY: `-----BEGIN PRIVATE KEY-----\n${base64.replace(/.{64}/g, "$&\n")}\n-----END PRIVATE KEY-----\n`,
  GITHUB_WEBHOOK_SECRET: "webhook-secret",
  HASH_KEY: "hash-key",
};

export const DAY = 86400;

export async function call(request: Request, on: Env = testEnv): Promise<Response> {
  return worker.fetch(request as Parameters<typeof worker.fetch>[0], on);
}

/** Moves the clock, which stands still from then on. */
export function advance(seconds: number): void {
  const time = Date.now() + seconds * 1000;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(time);
}

/** A night: the daily job, a moment after what came before, and the cleanup. */
export async function night(): Promise<void> {
  advance(2);
  await runDaily(testEnv);
  await deleteExpired(testEnv);
}

export async function rows(table: string): Promise<Record<string, unknown>[]> {
  return (await testEnv.DB.prepare(`SELECT * FROM ${table}`).all()).results;
}

export function post(path: string, body: unknown, ip = "192.0.2.1"): Request {
  return new Request(`https://relay.test${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const hex = (length: number) =>
  [...crypto.getRandomValues(new Uint8Array(length))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");

/** What the app sends, with a hash that fits the text. */
export async function sendBody(changes: Partial<Report> = {}) {
  const report: Report = {
    reportId: crypto.randomUUID(),
    token: hex(32),
    installationId: crypto.randomUUID(),
    kind: "bug",
    title: "Chart is empty",
    description: "The chart stays blank.",
    steps: ["Import"],
    expected: "A chart",
    githubUsername: "",
    environment: { appVersion: "1.8.9.10192", platform: "android", osVersion: "16" },
    textHash: "",
    target: { type: "undecided" },
    log: null,
    ...changes,
  };
  const textHash = changes.textHash ?? (await formatReport({ ...report, hasLog: report.log !== null })).hash;
  const { log, ...fields } = report;
  return log === null
    ? { formatVersion: 1, ...fields, textHash }
    : { formatVersion: 2, ...fields, log, textHash };
}

/** Looks like a sealed log of [length] base64 characters. */
export const fakeLog = (length = 400, fill = "A"): string => "U0xHMQ".padEnd(length, fill);

export async function answer(response: Response): Promise<[number, unknown]> {
  const text = await response.text();
  return [response.status, text === "" ? null : JSON.parse(text)];
}
