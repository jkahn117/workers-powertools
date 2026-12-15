import { describe, it, expect } from "vite-plus/test";
import { IdempotencyConfig } from "../../src/config";

describe("IdempotencyConfig", () => {
  it("stores the eventKeyPath", () => {
    const config = new IdempotencyConfig({ eventKeyPath: "orderId" });
    expect(config.eventKeyPath).toBe("orderId");
  });

  it("defaults expiresAfterSeconds to 3600", () => {
    const config = new IdempotencyConfig({ eventKeyPath: "id" });
    expect(config.expiresAfterSeconds).toBe(3600);
  });

  it("accepts a custom expiresAfterSeconds", () => {
    const config = new IdempotencyConfig({ eventKeyPath: "id", expiresAfterSeconds: 7200 });
    expect(config.expiresAfterSeconds).toBe(7200);
  });

  it("defaults inProgressExpiresAfterSeconds to 60", () => {
    const config = new IdempotencyConfig({ eventKeyPath: "id" });
    expect(config.inProgressExpiresAfterSeconds).toBe(60);
  });

  it("accepts a custom inProgressExpiresAfterSeconds", () => {
    const config = new IdempotencyConfig({ eventKeyPath: "id", inProgressExpiresAfterSeconds: 300 });
    expect(config.inProgressExpiresAfterSeconds).toBe(300);
  });

  it("defaults payloadValidationEnabled to true", () => {
    const config = new IdempotencyConfig({ eventKeyPath: "id" });
    expect(config.payloadValidationEnabled).toBe(true);
  });

  it("payloadValidationEnabled can be set to false", () => {
    const config = new IdempotencyConfig({ eventKeyPath: "id", payloadValidationEnabled: false });
    expect(config.payloadValidationEnabled).toBe(false);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])("rejects %s as a lifetime", (seconds) => {
    expect(() => new IdempotencyConfig({ eventKeyPath: "id", expiresAfterSeconds: seconds })).toThrow(RangeError);
    expect(() => new IdempotencyConfig({ eventKeyPath: "id", inProgressExpiresAfterSeconds: seconds })).toThrow(
      RangeError,
    );
  });

  it("rejects an empty eventKeyPath", () => {
    expect(() => new IdempotencyConfig({ eventKeyPath: "" })).toThrow(TypeError);
  });
});
