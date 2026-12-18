import { describe, expect, it } from "vitest";

import { withCurrentOption } from "./Select";

describe("withCurrentOption", () => {
  const options = [
    { value: "Auto", label: "Auto" },
    { value: "1080p", label: "1080p" },
  ];

  it("leaves a listed value alone", () => {
    expect(withCurrentOption(options, "1080p")).toBe(options);
  });

  it("shows an out-of-list value as itself instead of the first label", () => {
    const shown = withCurrentOption(options, "4320p");
    expect(shown[0]).toEqual({ value: "4320p", label: "4320p" });
    expect(shown.find((option) => option.value === "4320p")?.label).not.toBe("Auto");
    expect(shown).toHaveLength(3);
  });
});
