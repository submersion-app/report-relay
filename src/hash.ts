import { toHex } from "./format";
import type { Env } from "./http";

/**
 * A keyed hash, so the few possible IP addresses cannot be tried out against
 * a copy of the database. [purpose] keeps equal values apart between columns.
 */
export async function hmac(
  env: Env,
  purpose: "token" | "installation" | "address",
  value: string,
): Promise<string> {
  if (!env.HASH_KEY) throw new Error("HASH_KEY is not set");
  if (cached?.secret !== env.HASH_KEY) {
    cached = { secret: env.HASH_KEY, key: await hmacKey(env.HASH_KEY, "sign") };
  }
  const bytes = new TextEncoder().encode(`${purpose}:${value}`);
  return toHex(await crypto.subtle.sign("HMAC", cached.key, bytes));
}

// A status request hashes up to 100 tokens.
let cached: { secret: string; key: CryptoKey } | undefined;

export function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}
