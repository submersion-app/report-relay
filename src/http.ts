export interface Env {
  DB: D1Database;
  /** `owner/name` of the repository the reports go to. */
  GITHUB_REPOSITORY: string;
  GITHUB_APP_ID: string;
  /** The App's name in its address on GitHub; it posts as `<slug>[bot]`. */
  GITHUB_APP_SLUG: string;
  GITHUB_INSTALLATION_ID: string;
  REPORTS_PER_INSTALLATION: string;
  REPORTS_PER_ADDRESS: string;
  REQUESTS_PER_ADDRESS: string;
  /** The largest sealed log, in bytes. */
  LOG_BYTES: string;
  /** What all logs together may take up in the database, in bytes. */
  LOG_STORAGE_BYTES: string;
  /** Secret: the App's private key as PKCS #8 PEM. */
  GITHUB_APP_KEY: string;
  /** Secret: signs what GitHub sends to the webhook. */
  GITHUB_WEBHOOK_SECRET: string;
  /** Secret: keys every hash in the database. */
  HASH_KEY: string;
}

const statuses = {
  invalid: 400,
  blocked: 403,
  text_mismatch: 409,
  target_closed: 409,
  log_refused: 413,
  rate_limited: 429,
  github_unavailable: 503,
} as const;

export type ErrorCode = keyof typeof statuses;

/** An answer the app knows how to word. */
export class RelayError extends Error {
  constructor(
    readonly code: ErrorCode,
    readonly field?: string,
  ) {
    super(code);
  }

  toResponse(): Response {
    return json(statuses[this.code], { error: this.code, field: this.field });
  }
}

// Self-hosted copies of the web app call the relay from their own origin. It
// uses no cookies, so there is nothing another site could borrow.
export const cors = { "access-control-allow-origin": "*" };

export function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: { ...cors, "cache-control": "no-store" } });
}

export const now = (): number => Math.floor(Date.now() / 1000);

/** The body as text, or `invalid` once it exceeds [limit] bytes. */
export async function readText(request: Request, limit: number): Promise<string> {
  if (Number(request.headers.get("content-length")) > limit) throw new RelayError("invalid");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > limit) throw new RelayError("invalid");
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

export async function readJson(request: Request, limit = 128 * 1024): Promise<unknown> {
  const text = await readText(request, limit);
  try {
    return JSON.parse(text);
  } catch {
    throw new RelayError("invalid");
  }
}
