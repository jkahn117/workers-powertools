/**
 * Keeps the code in skills/workers-observability true to this Worker.
 *
 * - A block marked `<!-- source: examples/observability-skill/<file> -->` must
 *   appear in that file, ignoring indentation.
 * - A block marked `<!-- event: <name> -->` must match the event the named
 *   scenario writes.
 * - Every TypeScript and JSON block carries one of the two markers.
 */
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createLogger } from "@workers-powertools/logger";
import { describe, expect, it } from "vite-plus/test";

import worker from "../src/powertools-worker.ts";
import { captureLines } from "./lines.ts";
import type { Line } from "./lines.ts";

const docs = import.meta.glob<string>("../../../skills/workers-observability/**/*.md", {
  query: "?raw",
  import: "default",
  eager: true,
});
const sources = import.meta.glob<string>(["../src/*.ts", "../cloudflare.config.ts"], {
  query: "?raw",
  import: "default",
  eager: true,
});

interface Block {
  doc: string;
  language: string;
  marker: string | undefined;
  code: string;
}

const BLOCK = /(?:<!-- (\w+: [^>]+) -->\n\n)?```(\w*)\n([\s\S]*?)\n```/g;

function blocks(): Array<Block> {
  return Object.entries(docs).flatMap(([doc, text]) =>
    [...text.matchAll(BLOCK)].map(([, marker, language = "", code = ""]) => ({ doc, language, marker, code })),
  );
}

/** Lines without their indentation, so a dedented excerpt still matches. */
function normalise(code: string): string {
  return code
    .split("\n")
    .map((line) => line.trim())
    .join("\n");
}

/** The events the `event:` markers name, each written by running real code. */
const scenarios: Record<string, () => Promise<Line | undefined>> = {
  async "good-error"() {
    const stop = captureLines();
    const ctx = createExecutionContext();
    const request = new Request<unknown, IncomingRequestCfProperties>("http://example.com/orders", {
      method: "POST",
      body: JSON.stringify({ token: "tok_timeout", total: 4200 }),
    });
    await worker.fetch(request, env, ctx);
    await waitOnExecutionContext(ctx);
    return stop()[0];
  },
  // The same failure recorded without why or fix, as the skill's bad example.
  async "bad-error"() {
    const stop = captureLines();
    const log = createLogger({ requestId: "r" });
    log.error("Payment failed", { error: new Error("Timed out after 5000 ms") });
    log.emit();
    return stop()[0];
  },
};

describe("skill code", () => {
  it("finds the skill's documents and code blocks", () => {
    expect(Object.keys(docs).length).toBeGreaterThanOrEqual(6);
    expect(blocks().filter((block) => block.marker).length).toBeGreaterThanOrEqual(9);
  });

  it("marks every TypeScript and JSON block", () => {
    const unmarked = blocks().filter((block) => ["typescript", "json"].includes(block.language) && !block.marker);
    expect(unmarked.map((block) => `${block.doc}: ${block.code.slice(0, 60)}`)).toEqual([]);
  });

  for (const block of blocks().filter((candidate) => candidate.marker?.startsWith("source: "))) {
    const path = block.marker?.slice("source: ".length) ?? "";
    it(`quotes ${path} verbatim in ${block.doc.split("/").pop()}`, () => {
      const key = `../${path.replace("examples/observability-skill/", "")}`;
      const source = sources[key];
      expect(source, `no file ${path}`).toBeDefined();
      expect(normalise(source ?? "")).toContain(normalise(block.code));
    });
  }

  for (const block of blocks().filter((candidate) => candidate.marker?.startsWith("event: "))) {
    const name = block.marker?.slice("event: ".length) ?? "";
    it(`shows the ${name} event as the code writes it`, async () => {
      const scenario = scenarios[name];
      expect(scenario, `no scenario ${name}`).toBeDefined();
      const expected: unknown = JSON.parse(block.code);
      expect(await scenario?.()).toMatchObject(expected as Record<string, unknown>);
    });
  }
});
