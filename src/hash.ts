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
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.HASH_KEY),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(`${purpose}:${value}`)));
}
