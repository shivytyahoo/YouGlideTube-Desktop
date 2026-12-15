import { describe, expect, it } from "vitest";
import { cappedDashBackBufferSeconds, cappedDashBufferSeconds } from "./dashBufferBudget";

describe("DASH buffer byte budget", () => {
  it("keeps ordinary rungs at the configured seconds", () => {
    expect(cappedDashBufferSeconds(50, 2_800_000)).toBe(50);
    expect(cappedDashBackBufferSeconds(30, 2_800_000)).toBe(30);
  });

  it("caps a 64.5 Mbps rung by bytes instead of holding hundreds of megabytes", () => {
    expect(cappedDashBufferSeconds(50, 64_541_000)).toBeCloseTo(24.96, 1);
    expect(cappedDashBufferSeconds(120, 64_541_000)).toBeCloseTo(24.96, 1);
    expect(cappedDashBackBufferSeconds(30, 64_541_000)).toBeCloseTo(8.32, 1);
  });

  it("never drops below a usable floor or invents a cap without a bitrate", () => {
    expect(cappedDashBufferSeconds(50, 500_000_000)).toBe(8);
    expect(cappedDashBackBufferSeconds(30, 500_000_000)).toBe(5);
    expect(cappedDashBufferSeconds(50, null)).toBe(50);
    expect(cappedDashBufferSeconds(50, 0)).toBe(50);
  });
});
