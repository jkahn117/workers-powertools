function positiveSeconds(name: string, value: number): number {
  if (!(value > 0) || !Number.isFinite(value)) {
    throw new RangeError(`IdempotencyConfig: ${name} must be a positive number of seconds.`);
  }
  return value;
}

/**
 * Configuration for the idempotency utility.
 */
export class IdempotencyConfig {
  /** Dot-notation path to extract the idempotency key from the event. */
  readonly eventKeyPath: string;

  /** Seconds a COMPLETED record, and so its stored result, is kept. */
  readonly expiresAfterSeconds: number;

  /**
   * Seconds an IN_PROGRESS record blocks the key. If the invocation dies without completing or
   * failing cleanly, a retry may run after this. Set it above the longest time the function runs.
   */
  readonly inProgressExpiresAfterSeconds: number;

  /**
   * Whether a retry must carry the same payload as the first call. Off by default: the hash covers
   * the whole event, so delivery metadata in it, such as a queue message's `attempts`, would make
   * every redelivery fail with a mismatch.
   */
  readonly payloadValidationEnabled: boolean;

  constructor(options: {
    eventKeyPath: string;
    expiresAfterSeconds?: number;
    inProgressExpiresAfterSeconds?: number;
    payloadValidationEnabled?: boolean;
  }) {
    if (!options.eventKeyPath) {
      throw new TypeError("IdempotencyConfig: eventKeyPath must be a non-empty string.");
    }
    this.eventKeyPath = options.eventKeyPath;
    this.expiresAfterSeconds = positiveSeconds("expiresAfterSeconds", options.expiresAfterSeconds ?? 3600);
    this.inProgressExpiresAfterSeconds = positiveSeconds(
      "inProgressExpiresAfterSeconds",
      options.inProgressExpiresAfterSeconds ?? 60,
    );
    this.payloadValidationEnabled = options.payloadValidationEnabled ?? false;
  }
}
