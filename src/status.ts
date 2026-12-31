import { hmac } from "./hash";
import { cors, json, now, readJson, RelayError, type Env } from "./http";
import { countRequest, rememberRemoval } from "./limits";
import { describe, type ReportRow } from "./reports";
import { object, parseToken } from "./validate";

const maxTokens = 100;

/** The state of the published reports behind the tokens. */
export async function handleStatus(request: Request, env: Env): Promise<Response> {
  await countRequest(request, env);
  const { tokens } = object(await readJson(request));
  if (!Array.isArray(tokens) || tokens.length > maxTokens) {
    throw new RelayError("invalid", "tokens");
  }
  const parsed = tokens.map(parseToken);

  const byHash = new Map<string, string>();
  for (const token of parsed) byHash.set(await hmac(env, "token", token), token);
  const { results } = await env.DB.prepare(
    `SELECT * FROM reports
     WHERE status = 'published' AND token_hash IN (SELECT value FROM json_each(?))`,
  )
    .bind(JSON.stringify([...byHash.keys()]))
    .all<ReportRow>();
  return json(200, {
    reports: results.map((row) => ({
      token: byHash.get(row.token_hash!)!,
      ...describe(env, row),
      state: row.issue_state,
    })),
  });
}

/**
 * Forgets who may ask about a report, deletes its log, and stops a send that is
 * still on its way here. The rest of the record stays for up to 30 days, so
 * sending abuse and tapping Remove does not avoid a block.
 */
export async function handleDelete(request: Request, env: Env): Promise<Response> {
  await countRequest(request, env);
  const token = parseToken(object(await readJson(request)).token);
  const tokenHash = await hmac(env, "token", token);
  await env.DB.batch([
    rememberRemoval(env, tokenHash),
    env.DB.prepare(
      "DELETE FROM logs WHERE report_id IN (SELECT report_id FROM reports WHERE token_hash = ?)",
    ).bind(tokenHash),
    env.DB.prepare(
      "UPDATE reports SET token_hash = NULL, removed_at = ? WHERE token_hash = ?",
    ).bind(now(), tokenHash),
  ]);
  return new Response(null, { status: 204, headers: cors });
}
