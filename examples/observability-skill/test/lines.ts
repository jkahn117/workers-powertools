import { vi } from "vite-plus/test";

/** A written log line, parsed, with the console method that wrote it. */
export type Line = Record<string, unknown> & { consoleMethod: "log" | "warn" | "error" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * Captures the JSON lines written through console.log, warn and error until
 * the returned function is called. Lines that are not JSON objects are skipped.
 */
export function captureLines(): () => Array<Line> {
  const lines: Array<Line> = [];
  const spies = (["log", "warn", "error"] as const).map((method) =>
    vi.spyOn(console, method).mockImplementation((text: unknown) => {
      try {
        const parsed: unknown = JSON.parse(String(text));
        if (isRecord(parsed)) {
          lines.push({ ...parsed, consoleMethod: method });
        }
      } catch {
        // Not a JSON line.
      }
    }),
  );
  return () => {
    for (const spy of spies) {
      spy.mockRestore();
    }
    return lines;
  };
}
