import { json, readJson, type Env } from "./http";
import { countRequest } from "./limits";
export async function handleStatus(request: Request, env: Env): Promise<Response> { await countRequest(request, env); return json(200, {}); }
export async function handleDelete(request: Request, env: Env): Promise<Response> { await readJson(request); await countRequest(request, env); return new Response(null, { status: 204 }); }
