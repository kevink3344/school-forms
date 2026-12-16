import { describe, it, expect, beforeEach } from "vitest";
import { isGoogleQuotaError, throttleGoogleWrite, withGoogleWriteRetry } from "./docs.js";
import { env } from "../config/env.js";

// Google's per-user WRITE quota is per minute. A bulk "Generate All" run fires
// generations back-to-back and each one makes several write calls, so a large
// group trips "Quota group for write operations per minute per user exceeded".
// These pin the two layers that handle it: the throttle between writes and the
// retry on a quota answer.
describe("isGoogleQuotaError", () => {
  it("recognises the per-minute write quota message", () => {
    expect(
      isGoogleQuotaError(
        new Error("Quota group for write operations per minute per user exceeded")
      )
    ).toBe(true);
  });

  it("recognises HTTP 429 and rateLimitExceeded reasons", () => {
    expect(isGoogleQuotaError({ code: 429, message: "Too Many Requests" })).toBe(true);
    expect(
      isGoogleQuotaError({
        response: { status: 403, data: { error: { errors: [{ reason: "rateLimitExceeded" }] } } },
      })
    ).toBe(true);
  });

  it("does not treat an ordinary failure as a quota error", () => {
    expect(isGoogleQuotaError(new Error("Invalid requests[3].insertText"))).toBe(false);
    expect(isGoogleQuotaError({ code: 404, message: "File not found" })).toBe(false);
    expect(isGoogleQuotaError(null)).toBe(false);
  });
});

describe("withGoogleWriteRetry", () => {
  const saved = { throttle: env.google.writeThrottleMs, retries: env.google.writeRetries };

  beforeEach(() => {
    env.google.writeThrottleMs = 0;
    env.google.writeRetries = 2;
  });

  it("returns the result without retrying a success", async () => {
    let calls = 0;
    const out = await withGoogleWriteRetry("test", async () => {
      calls++;
      return "ok";
    });
    expect(out).toBe("ok");
    expect(calls).toBe(1);
    env.google.writeThrottleMs = saved.throttle;
    env.google.writeRetries = saved.retries;
  });

  it("retries a quota error and succeeds when the next attempt works", async () => {
    let calls = 0;
    const out = await withGoogleWriteRetry("test", async () => {
      calls++;
      if (calls === 1) throw new Error("Quota group for write operations per minute per user exceeded");
      return "recovered";
    });
    expect(out).toBe("recovered");
    expect(calls).toBe(2);
    env.google.writeThrottleMs = saved.throttle;
    env.google.writeRetries = saved.retries;
  });

  it("does not retry a non-quota error", async () => {
    let calls = 0;
    await expect(
      withGoogleWriteRetry("test", async () => {
        calls++;
        throw new Error("File not found");
      })
    ).rejects.toThrow("File not found");
    expect(calls).toBe(1);
    env.google.writeThrottleMs = saved.throttle;
    env.google.writeRetries = saved.retries;
  });
});

describe("throttleGoogleWrite", () => {
  it("spaces consecutive writes by at least the configured gap", async () => {
    const saved = env.google.writeThrottleMs;
    env.google.writeThrottleMs = 60;
    const at: number[] = [];
    await throttleGoogleWrite();
    at.push(Date.now());
    await throttleGoogleWrite();
    at.push(Date.now());
    expect(at[1] - at[0]).toBeGreaterThanOrEqual(50);
    env.google.writeThrottleMs = saved;
  });
});
