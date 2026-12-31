import { hmac } from "./hash";
import { now, RelayError, type Env } from "./http";

/** With the hourly cleanup, no hash of an address outlives 24 hours. */
const windowSeconds = 23 * 3600;

type Bucket = "requests" | "reports-address" | "reports-installation" | "removed";

/** Counts one request from the caller and returns the hash of its address. */
export async function countRequest(request: Request, env: Env): Promise<string> {
  const address = network(request.headers.get("cf-connecting-ip") ?? "");
  const addressHash = await hmac(env, "address", address);
  const [count] = await add(env, [["requests", addressHash]]);
  if (count! > Number(env.REQUESTS_PER_ADDRESS)) throw new RelayError("rate_limited");
  return addressHash;
}

/**
 * Takes a place for one published report, or throws `rate_limited`. Counting
 * comes before publishing, so reports sent at once cannot share a place.
 */
export async function checkLimits(
  env: Env,
  installationHash: string,
  addressHash: string,
): Promise<void> {
  const [installation, address] = await add(env, places(installationHash, addressHash));
  if (
    installation! > Number(env.REPORTS_PER_INSTALLATION) ||
    address! > Number(env.REPORTS_PER_ADDRESS)
  ) {
    await giveBack(env, installationHash, addressHash);
    throw new RelayError("rate_limited");
  }
}

/** Returns the place of a report that was not published after all. */
export async function giveBack(
  env: Env,
  installationHash: string,
  addressHash: string,
): Promise<void> {
  const statement = env.DB.prepare(
    "UPDATE rate_counts SET count = count - 1 WHERE bucket = ? AND key_hash = ? AND count > 0",
  );
  await env.DB.batch(places(installationHash, addressHash).map((key) => statement.bind(...key)));
}

const places = (installationHash: string, addressHash: string): [Bucket, string][] => [
  ["reports-installation", installationHash],
  ["reports-address", addressHash],
];

/** Raises each counter by one, restarting expired ones, and returns them. */
async function add(env: Env, keys: [Bucket, string][]): Promise<number[]> {
  const time = now();
  const statement = env.DB.prepare(
    `INSERT INTO rate_counts (bucket, key_hash, count, expires_at) VALUES (?1, ?2, 1, ?3)
     ON CONFLICT (bucket, key_hash) DO UPDATE SET
       count = CASE WHEN expires_at <= ?4 THEN 1 ELSE count + 1 END,
       expires_at = CASE WHEN expires_at <= ?4 THEN ?3 ELSE expires_at END
     RETURNING count`,
  );
  const results = await env.DB.batch<{ count: number }>(
    keys.map((key) => statement.bind(...key, time + windowSeconds, time)),
  );
  return results.map((result) => result.results[0]!.count);
}

/**
 * Remembers for a day that the report behind a token was removed. The send may
 * still be uploading its log, and there is no record yet that would tell.
 */
export function rememberRemoval(env: Env, tokenHash: string): D1PreparedStatement {
  return env.DB.prepare(
    `INSERT INTO rate_counts (bucket, key_hash, count, expires_at) VALUES (?1, ?2, 1, ?3)
     ON CONFLICT (bucket, key_hash) DO UPDATE SET expires_at = excluded.expires_at`,
  ).bind("removed" satisfies Bucket, tokenHash, now() + windowSeconds);
}

/** Whether a report was removed lately. The parameter ?2 is the hash of its token. */
export const isRemovedSql =
  "EXISTS (SELECT 1 FROM rate_counts WHERE bucket = 'removed' AND key_hash = ?2)";

/** The /64 of an IPv6 address, which one subscriber usually holds whole. */
function network(address: string): string {
  if (!address.includes(":")) return address;
  const [head = "", tail] = address.split("::");
  const groups = (part: string) => (part === "" ? [] : part.split(":"));
  const start = groups(head);
  const end = groups(tail ?? "");
  const missing = tail === undefined ? 0 : Math.max(0, 8 - start.length - end.length);
  const all = [...start, ...Array<string>(missing).fill("0"), ...end];
  return all
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16))
    .join(":");
}
