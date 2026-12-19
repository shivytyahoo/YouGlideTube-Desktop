import { describe, expect, it } from "vitest";
import { dashProxyPrefix, dashRecoverySettings } from "./dashSetup";

describe("dashProxyPrefix", () => {
  it("reads the local proxy's prefix off a proxied manifest", () => {
    expect(dashProxyPrefix("http://127.0.0.1:5000/proxy?url=https%3A%2F%2Fx")).toBe("http://127.0.0.1:5000/proxy?url=");
    expect(dashProxyPrefix("blob:abc")).toBeNull();
  });
});

describe("dashRecoverySettings", () => {
  it("outlasts a proxy swap and retries a fast failure quickly", () => {
    expect(dashRecoverySettings.fragmentRequestTimeout).toBeGreaterThan(15_000);
    expect(dashRecoverySettings.retryIntervals.MediaSegment).toBeLessThan(1_000);
    expect(dashRecoverySettings.retryAttempts.MediaSegment).toBe(3);
    expect(dashRecoverySettings.cacheInitSegments).toBe(true);
  });
});
