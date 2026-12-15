import { afterEach, describe, expect, it, vi } from "vitest";
import { createLogger } from "../../src/index";
import { BUILTIN_REDACT_PATTERNS, createRedactor } from "../../src/redact";

afterEach(() => vi.restoreAllMocks());

function capture(): Record<string, unknown>[] {
  const lines: Record<string, unknown>[] = [];
  const push = (line: string): void => {
    lines.push(JSON.parse(line) as Record<string, unknown>);
  };
  vi.spyOn(console, "log").mockImplementation(push);
  vi.spyOn(console, "warn").mockImplementation(push);
  vi.spyOn(console, "error").mockImplementation(push);
  return lines;
}

describe("@workers-powertools/logger/redact", () => {
  it("redacts strings at any depth on the final event", () => {
    const lines = capture();
    const log = createLogger({ requestId: "r", redact: createRedactor() });
    log.set({
      user: { email: "jane@example.com", ips: ["203.0.113.9"] },
      card: "4111 1111 1111 1111",
      token:
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    });
    log.warn("Login from jane@example.com");
    log.emit();
    expect(lines[0]).toMatchObject({
      message: "Login from [REDACTED_EMAIL]",
      user: { email: "[REDACTED_EMAIL]", ips: ["[REDACTED_IP]"] },
      card: "[REDACTED_CARD]",
      token: "[REDACTED_JWT]",
    });
  });

  it("does not rewrite caller-owned objects", () => {
    capture();
    const emails = ["jane@example.com"];
    const log = createLogger({ requestId: "r", redact: createRedactor() });
    log.set({ emails });
    log.emit();
    expect(emails).toEqual(["jane@example.com"]);
  });

  it("leaves correlation fields alone", () => {
    const lines = capture();
    createLogger({ requestId: "1234-5678-9012-3456", redact: createRedactor() }).emit();
    expect(lines[0]!["requestId"]).toBe("1234-5678-9012-3456");
  });

  it("accepts a subset of patterns", () => {
    const lines = capture();
    const log = createLogger({
      requestId: "r",
      redact: createRedactor([BUILTIN_REDACT_PATTERNS.email]),
    });
    log.set({ email: "jane@example.com", ip: "203.0.113.9" });
    log.emit();
    expect(lines[0]).toMatchObject({ email: "[REDACTED_EMAIL]", ip: "203.0.113.9" });
  });

  it("keeps an own __proto__ key inside an array, as the unredacted event does", () => {
    const lines = capture();
    const items = (): unknown[] =>
      JSON.parse(`[{"__proto__":{"email":"jane@example.com"},"ok":1}]`) as unknown[];
    createLogger({ requestId: "r" }).emit({ items: items() });
    createLogger({ requestId: "r", redact: createRedactor() }).emit({ items: items() });
    const [plain, redacted] = lines.map(
      (line) => (line["items"] as Record<string, unknown>[])[0]!,
    );
    expect(Object.keys(plain!)).toEqual(["__proto__", "ok"]);
    expect(Object.keys(redacted!)).toEqual(["__proto__", "ok"]);
    expect(redacted!["__proto__"]).toEqual({ email: "[REDACTED_EMAIL]" });
    expect(Object.getPrototypeOf(redacted)).toBe(Object.prototype);
  });
});
