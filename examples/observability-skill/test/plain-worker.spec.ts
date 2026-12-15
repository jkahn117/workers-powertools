import { env } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";

import worker from "../src/plain-worker.ts";
import { captureLines } from "./lines.ts";

async function get(path: string, headers: Record<string, string> = {}): Promise<Response> {
  const request = new Request<unknown, IncomingRequestCfProperties>(`http://example.com${path}`, { headers });
  return worker.fetch(request, env);
}

describe("plain-worker: a wide event with no library", () => {
  it("writes one info line with route, status, duration and the order", async () => {
    await env.ORDERS.put("orders/o-1", JSON.stringify({ total: 4200 }));
    const stop = captureLines();
    const response = await get("/orders/o-1", { "x-request-id": "req-1" });
    const lines = stop();

    expect(response.status).toBe(200);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      consoleMethod: "log",
      level: "info",
      service: "orders-api",
      requestId: "req-1",
      path: "/orders/o-1",
      route: "/orders/:id",
      status: 200,
      order: { id: "o-1", total: 4200 },
    });
    expect(lines[0]?.durationMs).toEqual(expect.any(Number));
    // An all-zero ID means observability is off; it is still 32 hex characters.
    expect(lines[0]?.traceId === undefined || /^[0-9a-f]{32}$/.test(String(lines[0]?.traceId))).toBe(true);
  });

  it("generates a request ID when the request has no header", async () => {
    const stop = captureLines();
    await get("/orders/missing");
    expect(stop()[0]?.requestId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("writes a missing order as a warning on console.warn", async () => {
    const stop = captureLines();
    const response = await get("/orders/missing");
    const [line] = stop();

    expect(response.status).toBe(404);
    expect(line).toMatchObject({ consoleMethod: "warn", level: "warn", message: "Order not found", status: 404 });
  });

  it("writes an unreadable record as an error with why and fix", async () => {
    await env.ORDERS.put("orders/o-bad", "{not json");
    const stop = captureLines();
    const response = await get("/orders/o-bad");
    const [line] = stop();

    expect(response.status).toBe(500);
    expect(line).toMatchObject({
      consoleMethod: "error",
      level: "error",
      message: "Order unreadable",
      status: 500,
      error: {
        name: "SyntaxError",
        why: "The record orders/o-bad in the ORDERS namespace is not valid JSON",
        fix: "Rewrite the record from the orders database, then find the writer that stored it",
      },
    });
  });

  it("keeps overlapping requests apart", async () => {
    await env.ORDERS.put("orders/o-2", JSON.stringify({ total: 1 }));
    const stop = captureLines();
    await Promise.all([get("/orders/o-2", { "x-request-id": "a" }), get("/orders/missing", { "x-request-id": "b" })]);
    const lines = stop();

    expect(lines).toHaveLength(2);
    expect(lines.find((line) => line.requestId === "a")).toMatchObject({ level: "info", order: { id: "o-2" } });
    expect(lines.find((line) => line.requestId === "b")).toMatchObject({ level: "warn", order: { id: "missing" } });
  });
});
