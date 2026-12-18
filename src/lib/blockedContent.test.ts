import { beforeEach, describe, expect, it, vi } from "vitest";

const values = vi.hoisted(() => ({ current: "" }));

vi.mock("../store/useAppSettingsStore", () => ({
  getSettingValue: () => values.current,
  setSettingValue: async (_key: string, value: string) => {
    values.current = value;
    return true;
  },
}));

const { hasRevealPin, setRevealPin, verifyRevealPin } = await import("./blockedContent");

describe("the blocked-content reveal PIN", () => {
  beforeEach(() => {
    values.current = "";
  });

  it("sets a first PIN without a current one, and verifies it", async () => {
    expect(hasRevealPin()).toBe(false);
    await expect(setRevealPin("1234")).resolves.toBe(true);
    expect(hasRevealPin()).toBe(true);
    await expect(verifyRevealPin("1234")).resolves.toBe(true);
    await expect(verifyRevealPin("9999")).resolves.toBe(false);
  });

  it("refuses to change or clear the PIN without the current one", async () => {
    await setRevealPin("1234");
    const stored = values.current;

    await expect(setRevealPin("5678")).resolves.toBe(false);
    await expect(setRevealPin("5678", "9999")).resolves.toBe(false);
    await expect(setRevealPin("")).resolves.toBe(false);
    await expect(setRevealPin("", "9999")).resolves.toBe(false);
    expect(values.current).toBe(stored);

    await expect(setRevealPin("5678", "1234")).resolves.toBe(true);
    await expect(verifyRevealPin("5678")).resolves.toBe(true);
    await expect(setRevealPin("", "5678")).resolves.toBe(true);
    expect(hasRevealPin()).toBe(false);
  });
});
