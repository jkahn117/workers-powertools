/**
 * Integration tests for the vanilla-worker Items API.
 *
 * These tests run inside the Workers runtime via @cloudflare/vitest-plugin, with the
 * Worker and bindings from cloudflare.config.ts. exports.default.fetch dispatches
 * requests through the full Worker fetch handler, so bindings, compatibility flags,
 * and the Workers runtime environment are all active.
 *
 * Run: pnpm test (from this directory)
 */

import { env, exports } from "cloudflare:workers";
import { describe, it, expect, vi } from "vite-plus/test";

/** Store a record as the KV layer would: its key is the SHA-256 of the Idempotency-Key value. */
async function storeRecord(idempotencyKeyHeader: string, status: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(idempotencyKeyHeader));
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  await env.IDEMPOTENCY_KV.put(
    `idempotency:${hash}`,
    JSON.stringify({ idempotencyKey: hash, status, expiresAt: Date.now() + 60_000 }),
  );
}

function postItem(idempotencyKeyHeader: string) {
  return exports.default.fetch("http://example.com/items", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyKeyHeader },
    body: JSON.stringify({ name: "Widget" }),
  });
}

describe("Items API", () => {
  describe("GET /items", () => {
    it("returns an empty array initially", async () => {
      const response = await exports.default.fetch("http://example.com/items");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([]);
    });

    it.todo("returns created items after POST /items");
  });

  describe("POST /items", () => {
    it("creates an item and returns 201", async () => {
      const response = await exports.default.fetch("http://example.com/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "Widget" }),
      });
      expect(response.status).toBe(201);
      const item = await response.json<{ id: string; name: string }>();
      expect(item.name).toBe("Widget");
      expect(item.id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("returns 400 when name is missing", async () => {
      const response = await exports.default.fetch("http://example.com/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(response.status).toBe(400);
    });

    it.todo("returns the same response on duplicate Idempotency-Key (after Step 4)");
  });

  describe("GET /items/:id", () => {
    it.todo("returns 404 for an unknown item id");
    it.todo("returns the item after it has been created");
  });

  // ── Powertools behaviour ───────────────────────────────────────────────────
  // Add these once you have wired in the powertools utilities.

  describe("Logger (after Step 1)", () => {
    it.todo("every response includes a cf-ray or x-request-id correlation ID");
    // Tip: check response headers, or inspect Workers Logs in the dashboard.
    // For unit-style tests, spy on console.log inside the worker module.
  });

  describe("Metrics (after Step 3)", () => {
    it("writes itemCreated to Analytics Engine on POST /items", async () => {
      const writeDataPoint = vi.spyOn(env.METRICS, "writeDataPoint");
      const response = await exports.default.fetch("http://example.com/items", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-request-id": "req-metrics" },
        body: JSON.stringify({ name: "Gadget" }),
      });
      expect(response.status).toBe(201);
      await vi.waitFor(() => expect(writeDataPoint).toHaveBeenCalledOnce());
      expect(writeDataPoint.mock.calls[0]?.[0]).toEqual({
        indexes: ["itemCreated"],
        blobs: ["items-api", "vanilla-worker", "itemCreated", "Count", "req-metrics", "api"],
        doubles: [1],
      });
    });
  });

  describe("Idempotency (after Step 4)", () => {
    it.todo("second POST with same Idempotency-Key returns 200 with stored result");
    it("second POST with same key while first is in-progress returns 409", async () => {
      // A claim another request holds.
      await storeRecord("busy-1", "IN_PROGRESS");

      const response = await postItem("busy-1");

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "idempotency_in_progress" });
    });

    it("POST with a key whose first request completed without a stored result returns 409 with its own code", async () => {
      // The first request created the item, but its result could not be stored.
      await storeRecord("done-1", "COMPLETED_WITHOUT_RESULT");

      const response = await postItem("done-1");

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ code: "idempotency_response_not_stored" });
    });
  });
});
