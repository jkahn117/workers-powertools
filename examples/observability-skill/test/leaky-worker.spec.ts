import { expect, it } from "vite-plus/test";

import worker from "../src/leaky-worker.ts";
import { captureLines } from "./lines.ts";

it("leaky-worker: module-scope state writes another request's ID", async () => {
  // Request A's body stays open until B has finished, so A is suspended in
  // `await request.text()` while B runs, as overlapping requests are in one isolate.
  let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      bodyController = controller;
    },
  });
  const stop = captureLines();
  const first = worker.fetch(
    new Request("http://example.com/", { method: "POST", headers: { "x-request-id": "a" }, body }),
  );
  await worker.fetch(
    new Request("http://example.com/", { method: "POST", headers: { "x-request-id": "b" }, body: "x" }),
  );
  bodyController?.close();
  await first;
  const lines = stop();

  // Both lines say "b": request A logged request B's ID.
  expect(lines.map((line) => line.requestId)).toEqual(["b", "b"]);
});
