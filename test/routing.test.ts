import { expect, test, vi } from "vitest";
import { answer, call, post, testEnv } from "./support";

test("an unknown path is 404", async () => {
  expect((await call(post("/v1/other", {}))).status).toBe(404);
  expect((await call(new Request("https://relay.test/"))).status).toBe(404);
});

test("a wrong method is 405", async () => {
  const response = await call(new Request("https://relay.test/v1/reports"));
  expect(response.status).toBe(405);
  expect(response.headers.get("allow")).toBe("POST, OPTIONS");
});

test("any origin may call, without credentials", async () => {
  const preflight = await call(
    new Request("https://relay.test/v1/reports", {
      method: "OPTIONS",
      headers: { origin: "https://dives.example", "access-control-request-method": "POST" },
    }),
  );
  expect(preflight.status).toBe(204);
  expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
  expect(preflight.headers.get("access-control-allow-headers")).toBe("content-type");
  expect(preflight.headers.has("access-control-allow-credentials")).toBe(false);

  const refused = await call(post("/v1/reports", {}));
  expect(refused.headers.get("access-control-allow-origin")).toBe("*");
});

test("a body is limited, to 1 MB where a log may be in it", async () => {
  const status = JSON.stringify({ tokens: "x".repeat(128 * 1024) });
  expect(await answer(await call(post("/v1/reports/status", status)))).toEqual([400, { error: "invalid" }]);
  const report = JSON.stringify({ title: "x".repeat(900 * 1024) });
  expect(await answer(await call(post("/v1/reports", report)))).toEqual([400, { error: "invalid", field: "formatVersion" }]);
});

test("a body over the limit is refused, whatever its length header says", async () => {
  const large = JSON.stringify({ title: "x".repeat(1024 * 1024) });
  expect(await answer(await call(post("/v1/reports", large)))).toEqual([400, { error: "invalid" }]);

  const { readable, writable } = new TransformStream<Uint8Array>();
  const writer = writable.getWriter();
  void writer.write(new TextEncoder().encode(large)).then(() => writer.close()).catch(() => {});
  const streamed = new Request("https://relay.test/v1/reports", { method: "POST", body: readable });
  expect(await answer(await call(streamed))).toEqual([400, { error: "invalid" }]);
});

test("a body that is not JSON is invalid", async () => {
  expect(await answer(await call(post("/v1/reports", "{")))).toEqual([400, { error: "invalid" }]);
});

test("an unexpected failure is 503 and logs nothing about the request", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const broken = {
    ...testEnv,
    DB: { prepare: () => { throw new TypeError("secret text"); } } as unknown as D1Database,
  };
  const response = await call(post("/v1/reports/delete", { token: "a".repeat(64) }), broken);

  expect(await answer(response)).toEqual([503, { error: "github_unavailable" }]);
  expect(log.mock.calls).toEqual([["unexpected failure", "TypeError"]]);
});
