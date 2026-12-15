import { IdempotencyInvalidEventError } from "./errors";

/**
 * Extract the idempotency key from an event using a dot-notation path, reading own properties only.
 * e.g., extractKeyFromEvent({ body: { orderId: "123" } }, "body.orderId") => "123"
 *
 * An object or array at the path is serialised with sorted keys, so compound keys stay distinct.
 */
export function extractKeyFromEvent(event: unknown, keyPath: string): string {
  let current: unknown = event;

  for (const part of keyPath.split(".")) {
    // Own data properties only: no inherited members, and no getters run.
    current =
      typeof current === "object" && current !== null
        ? Object.getOwnPropertyDescriptor(current, part)?.value
        : undefined;
  }

  if (current === undefined || current === null || current === "") {
    throw new IdempotencyInvalidEventError(
      `Cannot extract idempotency key: path "${keyPath}" is missing, null or empty in the event.`,
    );
  }

  return typeof current === "object" ? canonicalJson(current) : String(current);
}

/**
 * JSON with object keys sorted, so equal payloads built in a different order serialise alike.
 * Throws `IdempotencyInvalidEventError` for a BigInt or a circular reference.
 */
export function canonicalJson(value: unknown): string {
  try {
    return String(
      JSON.stringify(value, (_key, nested: unknown) =>
        typeof nested === "object" && nested !== null && !Array.isArray(nested)
          ? Object.fromEntries(Object.entries(nested).sort(([a], [b]) => (a < b ? -1 : 1)))
          : nested,
      ),
    );
  } catch (error) {
    throw new IdempotencyInvalidEventError(
      "Idempotency: the event cannot be serialised to JSON; it holds a BigInt or a circular reference.",
      { cause: error },
    );
  }
}

/**
 * Create a SHA-256 hash of a string value.
 * Uses the Web Crypto API available in the Workers runtime.
 */
export async function hashPayload(value: string): Promise<string> {
  const hashBuffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));

  return Array.from(new Uint8Array(hashBuffer), (b) => b.toString(16).padStart(2, "0")).join("");
}
