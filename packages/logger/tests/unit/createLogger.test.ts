import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createLogger } from "../../src/index";
import type { TracingContext } from "../../src/index";

interface Output {
  method: "log" | "warn" | "error";
  event: Record<string, unknown>;
}

let output: Array<Output>;
let warnings: Array<string>;

beforeEach(() => {
  output = [];
  warnings = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => {
    output.push({ method: "log", event: JSON.parse(line) as Record<string, unknown> });
  });
  vi.spyOn(console, "error").mockImplementation((line: string) => {
    output.push({ method: "error", event: JSON.parse(line) as Record<string, unknown> });
  });
  vi.spyOn(console, "warn").mockImplementation((line: string) => {
    if (line.startsWith("{")) {
      output.push({ method: "warn", event: JSON.parse(line) as Record<string, unknown> });
    } else {
      warnings.push(line);
    }
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function onlyEvent(): Record<string, unknown> {
  expect(output).toHaveLength(1);
  return output[0]!.event;
}

function request(path = "/items/1", headers: Record<string, string> = {}): Request {
  return new Request(`https://example.com${path}?q=1`, { method: "POST", headers });
}

// A request whose `cf` object carries a few keys, as on Workers.
function withCf(): Request {
  const req = request("/");
  Object.defineProperty(req, "cf", {
    value: { colo: "ORD", country: "US", asn: 13_335, tlsVersion: "TLSv1.3" },
  });
  return req;
}

// A logger with a warning and a route recorded, for the "never throws" tests.
function failingLogger(redact?: (event: Record<string, unknown>) => void) {
  const log = createLogger({
    service: "svc",
    requestId: "r1",
    request: request("/items/1"),
    redact,
  });
  log.setRoute("/items/:id");
  log.warn("Slow checkout");
  return log;
}

describe("createLogger", () => {
  it("writes nothing until emit, then one line", () => {
    const log = createLogger({ service: "svc", requestId: "r1" });
    log.info("one");
    log.warn("two");
    expect(output).toHaveLength(0);
    log.emit();
    expect(output).toHaveLength(1);
  });

  it("returns independent loggers with no shared state", () => {
    const a = createLogger({ service: "svc", requestId: "a" });
    const b = createLogger({ service: "svc", requestId: "b" });
    a.set({ user: { id: 1 } });
    a.warn("a warned");
    b.set({ user: { id: 2 } });
    b.emit();
    a.emit();
    expect(output[0]!.event).toMatchObject({
      requestId: "b",
      level: "info",
      user: { id: 2 },
    });
    expect(output[1]!.event).toMatchObject({
      requestId: "a",
      level: "warn",
      message: "a warned",
      user: { id: 1 },
    });
  });

  it("writes reserved fields in order, then user fields, omitting undefined", () => {
    vi.useFakeTimers({ now: new Date("2026-01-02T03:04:05.000Z") });
    const log = createLogger({
      service: "svc",
      request: request("/items/1", { "x-request-id": "req-1" }),
      operation: "op",
    });
    log.set({ zeta: 1, alpha: 2 });
    log.setRoute("/items/:id");
    vi.advanceTimersByTime(25);
    log.emit({ status: 201 });
    const event = onlyEvent();
    expect(Object.keys(event)).toEqual([
      "level",
      "message",
      "timestamp",
      "service",
      "requestId",
      "operation",
      "method",
      "path",
      "route",
      "status",
      "durationMs",
      "zeta",
      "alpha",
    ]);
    expect(event).toEqual({
      level: "info",
      message: "POST /items/:id",
      timestamp: "2026-01-02T03:04:05.000Z",
      service: "svc",
      requestId: "req-1",
      operation: "op",
      method: "POST",
      path: "/items/1",
      route: "/items/:id",
      status: 201,
      durationMs: 25,
      zeta: 1,
      alpha: 2,
    });
  });

  describe("set", () => {
    it("deep-merges plain objects and replaces arrays and other values", () => {
      const log = createLogger({ requestId: "r" });
      log.set({ user: { id: 1, tags: ["a"], profile: { plan: "free" } }, count: 1 });
      log.set({ user: { tags: ["b"], profile: { region: "eu" } }, count: 2 });
      log.emit();
      expect(onlyEvent()).toMatchObject({
        user: { id: 1, tags: ["b"], profile: { plan: "free", region: "eu" } },
        count: 2,
      });
    });

    it("copies merged objects so later caller mutations do not leak in", () => {
      const log = createLogger({ requestId: "r" });
      const user = { id: 1 };
      log.set({ user });
      user.id = 2;
      log.emit();
      expect(onlyEvent()["user"]).toEqual({ id: 1 });
    });

    it("ignores a __proto__ key", () => {
      const log = createLogger({ requestId: "r" });
      log.set(JSON.parse(`{"__proto__":{"polluted":true},"ok":1}`) as Record<string, unknown>);
      log.emit();
      expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
      expect(onlyEvent()["ok"]).toBe(1);
    });

    it("copes with a circular plain object", () => {
      const log = createLogger({ requestId: "r" });
      const order: Record<string, unknown> = { id: 7, nested: {} };
      order["self"] = order;
      (order["nested"] as Record<string, unknown>)["parent"] = order;
      expect(() => log.set({ order })).not.toThrow();
      log.emit();
      expect(onlyEvent()["order"]).toEqual({
        id: 7,
        nested: { parent: "[Circular]" },
        self: "[Circular]",
      });
    });

    it("copies a shared, non-circular object in full each time", () => {
      const log = createLogger({ requestId: "r" });
      const shared = { a: 1 };
      log.set({ x: shared, y: { z: shared } });
      log.emit();
      expect(onlyEvent()).toMatchObject({ x: { a: 1 }, y: { z: { a: 1 } } });
    });
  });

  describe("levels", () => {
    it("defaults to info with a method and path message", () => {
      createLogger({ request: request("/orders") }).emit();
      expect(onlyEvent()).toMatchObject({ level: "info", message: "POST /orders" });
    });

    it("falls back to the operation, then to 'event'", () => {
      createLogger({ operation: "processBatch" }).emit();
      createLogger({}).emit();
      expect(output.map((line) => line.event["message"])).toEqual(["processBatch", "event"]);
    });

    it("emits the most severe level and its most recent message", () => {
      const log = createLogger({ requestId: "r" });
      log.info("first info");
      log.warn("first warn");
      log.info("later info");
      log.warn("second warn");
      log.emit();
      const event = onlyEvent();
      expect(output[0]!.method).toBe("warn");
      expect(event["level"]).toBe("warn");
      expect(event["message"]).toBe("second warn");
      expect(
        (event["requestLogs"] as Array<{ level: string; message: string }>).map((record) => [
          record.level,
          record.message,
        ]),
      ).toEqual([
        ["info", "first info"],
        ["warn", "first warn"],
        ["info", "later info"],
        ["warn", "second warn"],
      ]);
    });

    it("records each call with level, message and timestamp", () => {
      vi.useFakeTimers({ now: new Date("2026-01-02T03:04:05.000Z") });
      const log = createLogger({ requestId: "r" });
      log.info("a");
      log.info("b");
      log.emit();
      expect(onlyEvent()["requestLogs"]).toEqual([
        { level: "info", message: "a", timestamp: "2026-01-02T03:04:05.000Z" },
        { level: "info", message: "b", timestamp: "2026-01-02T03:04:05.000Z" },
      ]);
    });

    it("omits requestLogs when at most one call was recorded", () => {
      const log = createLogger({ requestId: "r" });
      log.info("Item saved", { item: { id: 7 } });
      log.emit();
      const event = onlyEvent();
      expect(event["requestLogs"]).toBeUndefined();
      expect(event["message"]).toBe("Item saved");
      expect(event["item"]).toEqual({ id: 7 });
    });

    it("drops debug calls entirely when the floor is above debug", () => {
      const log = createLogger({ requestId: "r" });
      log.debug("cache miss", { key: "k" });
      log.info("done");
      log.emit();
      const event = onlyEvent();
      expect(event["requestLogs"]).toBeUndefined();
      expect(event["key"]).toBeUndefined();
    });

    it("records debug calls at a debug floor without changing level or message", () => {
      const log = createLogger({ requestId: "r", level: "debug" });
      log.info("handled");
      log.debug("cache miss", { key: "k" });
      log.emit();
      const event = onlyEvent();
      expect(event["level"]).toBe("info");
      expect(event["message"]).toBe("handled");
      expect(event["key"]).toBe("k");
      expect((event["requestLogs"] as Array<{ level: string }>).map((record) => record.level)).toEqual([
        "info",
        "debug",
      ]);
    });
  });

  describe("error", () => {
    it("emits error, why, fix and link under an error object", () => {
      const log = createLogger({ requestId: "r" });
      const cause = new TypeError("Card declined");
      log.error("Payment failed", {
        error: cause,
        why: "The issuer declined the card",
        fix: "Ask the customer for another card",
        link: "https://example.com/runbooks/declined",
        orderId: "o-1",
      });
      log.emit();
      const event = onlyEvent();
      expect(output[0]!.method).toBe("error");
      expect(event["level"]).toBe("error");
      expect(event["message"]).toBe("Payment failed");
      expect(event["orderId"]).toBe("o-1");
      expect(event["error"]).toEqual({
        name: "TypeError",
        message: "Card declined",
        stack: cause.stack,
        why: "The issuer declined the card",
        fix: "Ask the customer for another card",
        link: "https://example.com/runbooks/declined",
      });
    });

    it("normalises a non-Error value", () => {
      const log = createLogger({ requestId: "r" });
      log.error("Failed", { error: "boom" });
      log.emit();
      expect(onlyEvent()["error"]).toEqual({ name: "Error", message: "boom" });
    });

    it("omits the error object when no details are given", () => {
      const log = createLogger({ requestId: "r" });
      log.error("Failed");
      log.emit();
      const event = onlyEvent();
      expect(event["level"]).toBe("error");
      expect(event["error"]).toBeUndefined();
    });

    it("is not lowered by a later warn or info", () => {
      const log = createLogger({ requestId: "r" });
      log.error("Failed");
      log.warn("Retrying");
      log.info("Done");
      log.emit();
      expect(onlyEvent()).toMatchObject({ level: "error", message: "Failed" });
    });
  });

  describe("level floor", () => {
    it("reads POWERTOOLS_LOG_LEVEL case-insensitively", () => {
      const quiet = createLogger({
        requestId: "r",
        env: { POWERTOOLS_LOG_LEVEL: "WARN" },
      });
      quiet.info("not written");
      quiet.emit();
      expect(output).toHaveLength(0);

      const loud = createLogger({
        requestId: "r",
        env: { POWERTOOLS_LOG_LEVEL: "WARN" },
      });
      loud.warn("written");
      loud.emit();
      expect(onlyEvent()["message"]).toBe("written");
    });

    it("prefers the level option over env", () => {
      const log = createLogger({
        requestId: "r",
        level: "ERROR",
        env: { POWERTOOLS_LOG_LEVEL: "debug" },
      });
      log.warn("below floor");
      log.emit();
      expect(output).toHaveLength(0);
    });

    it("ignores an unknown env value", () => {
      createLogger({ requestId: "r", env: { POWERTOOLS_LOG_LEVEL: "verbose" } }).emit();
      expect(onlyEvent()["level"]).toBe("info");
    });

    it("writes nothing when silent, even errors", () => {
      const log = createLogger({
        requestId: "r",
        env: { POWERTOOLS_LOG_LEVEL: "silent" },
      });
      log.error("Failed");
      log.emit();
      expect(output).toHaveLength(0);
    });
  });

  describe("sampling", () => {
    it("drops non-error events above the sample rate", () => {
      vi.spyOn(Math, "random").mockReturnValue(0.5);
      createLogger({ requestId: "r", sampleRate: 0.1 }).emit();
      const warned = createLogger({ requestId: "r", sampleRate: 0.1 });
      warned.warn("dropped");
      warned.emit();
      expect(output).toHaveLength(0);
    });

    it("keeps events below the sample rate", () => {
      vi.spyOn(Math, "random").mockReturnValue(0.05);
      createLogger({ requestId: "r", sampleRate: 0.1 }).emit();
      expect(output).toHaveLength(1);
    });

    it("never drops an error event", () => {
      vi.spyOn(Math, "random").mockReturnValue(0.99);
      const log = createLogger({ requestId: "r", sampleRate: 0 });
      log.error("Failed");
      log.emit();
      expect(onlyEvent()["level"]).toBe("error");
    });
  });

  describe("emit", () => {
    it("ignores a second emit and later calls, warning once", () => {
      const log = createLogger({ requestId: "r" });
      expect(log.emitted).toBe(false);
      log.emit();
      expect(log.emitted).toBe(true);
      log.emit();
      log.set({ late: true });
      log.info("late");
      log.setRoute("/late");
      expect(output).toHaveLength(1);
      expect(warnings).toHaveLength(1);
    });

    it("counts as emitted when sampled out or below the floor", () => {
      const log = createLogger({ requestId: "r", level: "silent" });
      log.emit();
      expect(log.emitted).toBe(true);
    });

    it("lets emit extra override reserved fields the caller owns", () => {
      createLogger({ requestId: "r", service: "svc" }).emit({ status: 404, route: "/x" });
      expect(onlyEvent()).toMatchObject({ status: 404, route: "/x", message: "event" });
    });

    it("keeps level, message, timestamp, durationMs and requestLogs under logger control", () => {
      const log = createLogger({ requestId: "r" });
      log.set({ level: "debug", message: "spoofed", durationMs: -1 });
      log.emit();
      expect(onlyEvent()).toMatchObject({ level: "info", message: "event" });
      expect(onlyEvent()["durationMs"]).toBeGreaterThanOrEqual(0);
    });
  });

  describe("request context", () => {
    it("takes requestId from x-request-id, then cf-ray, then a UUID", () => {
      createLogger({
        request: request("/", { "x-request-id": "xr", "cf-ray": "ray" }),
      }).emit();
      createLogger({ request: request("/", { "cf-ray": "ray-1" }) }).emit();
      createLogger({ request: request("/") }).emit();
      createLogger({
        request: request("/", { "x-request-id": "xr" }),
        requestId: "manual",
      }).emit();
      const ids = output.map((line) => line.event["requestId"]);
      expect(ids[0]).toBe("xr");
      expect(ids[1]).toBe("ray-1");
      expect(ids[2]).toMatch(/^[0-9a-f-]{36}$/);
      expect(ids[3]).toBe("manual");
    });

    it("exposes the request ID it will emit as a read-only requestId", () => {
      const generated = createLogger({ request: request("/") });
      const fromHeader = createLogger({ request: request("/", { "cf-ray": "ray-2" }) });
      expect(generated.requestId).toMatch(/^[0-9a-f-]{36}$/);
      expect(fromHeader.requestId).toBe("ray-2");
      expect(() => {
        // @ts-expect-error -- requestId is read-only
        fromHeader.requestId = "other";
      }).toThrow(TypeError);
      generated.emit();
      expect(onlyEvent()["requestId"]).toBe(generated.requestId);
    });

    it("adds traceId from ctx.tracing when present", () => {
      const ctx: TracingContext = {
        tracing: {
          getActiveSpan: () => ({
            spanContext: () => ({ traceId: "4bf92f3577b34da6a3ce929d0e0e4736" }),
          }),
        },
      };
      createLogger({ requestId: "r", ctx }).emit();
      expect(onlyEvent()["traceId"]).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    });

    it("omits traceId when ctx.tracing is missing, empty or throws", () => {
      createLogger({ requestId: "r" }).emit();
      createLogger({ requestId: "r", ctx: {} }).emit();
      createLogger({
        requestId: "r",
        ctx: { tracing: { getActiveSpan: () => undefined } },
      }).emit();
      createLogger({
        requestId: "r",
        ctx: {
          tracing: {
            getActiveSpan: () => {
              throw new Error("no tracing");
            },
          },
        },
      }).emit();
      expect(output).toHaveLength(4);
      for (const line of output) {
        expect("traceId" in line.event).toBe(false);
      }
    });

    it("omits an all-zero traceId, which marks an untraced request", () => {
      const ctx: TracingContext = {
        tracing: {
          getActiveSpan: () => ({
            spanContext: () => ({ traceId: "00000000000000000000000000000000" }),
          }),
        },
      };
      createLogger({ requestId: "r", ctx }).emit();
      expect(onlyEvent()).not.toHaveProperty("traceId");
    });

    it("omits cf by default and includes only requested keys", () => {
      createLogger({ request: withCf() }).emit();
      createLogger({ request: withCf(), cf: ["colo", "country", "missing"] }).emit();
      expect("cf" in output[0]!.event).toBe(false);
      expect(output[1]!.event["cf"]).toEqual({ colo: "ORD", country: "US" });
    });

    it("falls back from service to POWERTOOLS_SERVICE_NAME to service_undefined", () => {
      createLogger({ service: "opt", env: { POWERTOOLS_SERVICE_NAME: "env" } }).emit();
      createLogger({ env: { POWERTOOLS_SERVICE_NAME: "env" } }).emit();
      createLogger({}).emit();
      expect(output.map((line) => line.event["service"])).toEqual(["opt", "env", "service_undefined"]);
    });
  });

  describe("never throws", () => {
    const SCALARS = {
      level: "warn",
      message: "Slow checkout",
      service: "svc",
      requestId: "r1",
      method: "POST",
      path: "/items/1",
      route: "/items/:id",
      status: 200,
    };

    it("writes a fallback line when a field cannot be serialised (BigInt)", () => {
      const log = failingLogger();
      log.set({ total: 10n, user: { id: 1 } });
      expect(() => log.emit({ status: 200 })).not.toThrow();
      const event = onlyEvent();
      expect(event).toMatchObject(SCALARS);
      expect(typeof event["timestamp"]).toBe("string");
      expect(typeof event["durationMs"]).toBe("number");
      expect(event["logError"]).toMatch(/^serialise failed: .*BigInt/);
      expect(event).not.toHaveProperty("user");
      expect(output[0]!.method).toBe("warn");
    });

    it("writes a fallback line for a class instance that references itself", () => {
      class Node {
        self: Node = this;
      }
      const log = failingLogger();
      log.set({ node: new Node() });
      expect(() => log.emit({ status: 200 })).not.toThrow();
      expect(onlyEvent()).toMatchObject({
        ...SCALARS,
        logError: expect.stringMatching(/^serialise failed: /) as unknown,
      });
    });

    it("writes a fallback line when merging emit extra throws", () => {
      const log = failingLogger();
      const extra = {
        status: 200,
        get broken(): never {
          throw new Error("getter failed");
        },
      };
      expect(() => log.emit(extra)).not.toThrow();
      expect(onlyEvent()).toMatchObject({
        level: "warn",
        message: "Slow checkout",
        logError: "merge failed: getter failed",
      });
    });

    it("writes a redacted fallback line when redact fails on a field", () => {
      const log = createLogger({
        requestId: "r1",
        request: request("/items/1"),
        redact: (event) => {
          for (const value of Object.values(event)) {
            if (Array.isArray(value)) {
              throw new Error("cannot redact arrays");
            }
          }
          event["message"] = String(event["message"]).replace("jane@example.com", "[EMAIL]");
        },
      });
      log.set({ list: [1] });
      log.warn("Login from jane@example.com");
      expect(() => log.emit()).not.toThrow();
      expect(onlyEvent()).toMatchObject({
        level: "warn",
        message: "Login from [EMAIL]",
        logError: "redact failed: cannot redact arrays",
      });
    });

    it("drops message, path and route from the fallback when redact always throws", () => {
      const log = failingLogger(() => {
        throw new Error("redactor broken");
      });
      expect(() => log.emit({ status: 200 })).not.toThrow();
      const event = onlyEvent();
      expect(event).toMatchObject({
        level: "warn",
        requestId: "r1",
        status: 200,
        logError: "redact failed: redactor broken",
      });
      expect(event).not.toHaveProperty("message");
      expect(event).not.toHaveProperty("path");
      expect(event).not.toHaveProperty("route");
    });
  });
});
