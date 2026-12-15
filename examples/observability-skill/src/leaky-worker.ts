/**
 * The bug the wide-event pattern avoids, kept here so a test can show it.
 * Do not copy this Worker.
 */

// Wrong: request state at module scope. One isolate serves overlapping
// requests, so while this request awaits, another one overwrites it.
let requestId: string | null = null;

export default {
  async fetch(request): Promise<Response> {
    requestId = request.headers.get("x-request-id");
    const body = await request.text();
    console.log(JSON.stringify({ requestId, bytes: body.length }));
    return new Response("ok");
  },
} satisfies ExportedHandler<Env>;
