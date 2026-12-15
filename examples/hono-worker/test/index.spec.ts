/**
 * Integration tests for the hono-worker Items API.
 *
 * Same API contract as vanilla-worker — compare how powertools integration
 * differs when using Hono middleware vs. manual wiring in a plain Worker.
 *
 * Run: pnpm test (from this directory)
 */

import { env, SELF } from "cloudflare:test";
import { describe, it, expect, vi } from "vitest";

describe("Items API", () => {
  describe("GET /items", () => {
    it("returns an empty array initially", async () => {
      const response = await SELF.fetch("http://example.com/items");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([]);
    });

    it.todo("returns created items after POST /items");
  });

  describe("POST /items", () => {
    it("creates an item and returns 201", async () => {
      const response = await SELF.fetch("http://example.com/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Widget" }),
      });
      expect(response.status).toBe(201);
      const item = (await response.json()) as { id: string; name: string };
      expect(item.name).toBe("Widget");
      expect(item.id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("returns 400 when name is missing", async () => {
      const response = await SELF.fetch("http://example.com/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(400);
    });

    it("returns the same response on duplicate Idempotency-Key", async () => {
      const send = () =>
        SELF.fetch("http://example.com/items", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": "dup-1" },
          body: JSON.stringify({ name: "Gadget" }),
        });
      const first = await send();
      const second = await send();

      expect(second.status).toBe(201);
      expect(await second.json()).toEqual(await first.json());
    });
  });

  describe("GET /items/:id", () => {
    it.todo("returns 404 for an unknown item id");
    it.todo("returns the item after it has been created");
  });

  // ── Powertools behaviour ───────────────────────────────────────────────────
  // The Hono middleware wires up powertools at the app level, so these
  // behaviours apply to ALL routes without per-handler boilerplate.

  describe("Logger middleware (after Step 1)", () => {
    it.todo("correlation_id is consistent across log entries within one request");
    // Tip: the injectLogger middleware calls logger.addContext automatically.
    // You don't need to call it in each handler.
  });

  describe("Metrics middleware (after Step 3)", () => {
    it("writes itemCreated to Analytics Engine on POST /items", async () => {
      const writeDataPoint = vi.spyOn(env.METRICS, "writeDataPoint");
      const response = await SELF.fetch("http://example.com/items", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-request-id": "req-metrics" },
        body: JSON.stringify({ name: "Gadget" }),
      });
      expect(response.status).toBe(201);
      await vi.waitFor(() => expect(writeDataPoint).toHaveBeenCalledOnce());
      expect(writeDataPoint.mock.calls.map(([point]) => point?.blobs)).toEqual([
        ["items-api", "hono-worker", "itemCreated", "Count", "req-metrics", "api"],
      ]);
    });

    it("uses the logger's generated request ID when the request has none", async () => {
      const writeDataPoint = vi.spyOn(env.METRICS, "writeDataPoint");
      writeDataPoint.mockClear();
      const log = vi.spyOn(console, "log");
      const response = await SELF.fetch("http://example.com/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Gizmo" }),
      });
      expect(response.status).toBe(201);
      await vi.waitFor(() => expect(writeDataPoint).toHaveBeenCalledOnce());
      const line = log.mock.calls.map(([text]) => String(text)).find((text) => text.includes('"Item created"'));
      const requestId = (JSON.parse(line ?? "{}") as { requestId?: string }).requestId;
      expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
      expect(writeDataPoint.mock.calls[0]?.[0]?.blobs?.[4]).toBe(requestId);
    });
    // Tip: request_duration and request_count are opt-in with requestMetrics: true.
  });

  describe("Idempotency middleware (after Step 4)", () => {
    it("does not store a failed POST, so a corrected retry with the same key creates the item", async () => {
      const send = (body: object) =>
        SELF.fetch("http://example.com/items", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": "fix-1" },
          body: JSON.stringify(body),
        });

      expect((await send({})).status).toBe(400);
      expect((await send({ name: "Fixed" })).status).toBe(201);
    });

    it("returns 422 when the key is reused with a different body", async () => {
      const send = (name: string) =>
        SELF.fetch("http://example.com/items", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": "reuse-1" },
          body: JSON.stringify({ name }),
        });

      expect((await send("First")).status).toBe(201);
      expect((await send("Second")).status).toBe(422);
    });
    it.todo("second POST with same key while first is in-progress returns 409");
    // Compare: in vanilla-worker this required wrapping the handler manually.
    // Here, it's a single middleware on the POST /items route.
  });
});
