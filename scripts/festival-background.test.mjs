import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The festival motion lives in CSS, not in TypeScript, so the regression
// guard reads the shipped stylesheet. Vitest runs from the repo root, and
// its transform gives import.meta.url a non-file scheme, so no URL resolution.
const festivalCss = readFileSync("src/components/ui/FestivalBackgroundLayer.css", "utf8");

describe("festival background stylesheet", () => {
  it("fades generic rise/fall particles in and out at the journey ends, as on Android", () => {
    expect(festivalCss).toContain("@keyframes festival-journey-fade-sine");
    const fade = festivalCss.slice(festivalCss.indexOf("@keyframes festival-journey-fade-sine"));
    expect(fade).toContain("0% {\n    opacity: 0;");
    expect(fade).toContain("50% {\n    opacity: 1;");
    expect(fade).toContain("100% {\n    opacity: 0;");
    const rise = festivalCss.slice(festivalCss.indexOf(".festival-particle--rise {"));
    expect(rise).toContain("festival-journey-fade-sine");
    const fall = festivalCss.slice(festivalCss.indexOf(".festival-particle--fall {"));
    expect(fall).toContain("festival-journey-fade-sine");
  });

  it("keeps Diwali's own sharper edge fade instead of the generic sine fade", () => {
    const diya = festivalCss.slice(festivalCss.indexOf(".festival-particle--diya {"));
    expect(diya).toContain("festival-journey-fade linear infinite");
    expect(diya).not.toContain("festival-journey-fade-sine");
  });

  it("freezes rise and fall in a mid-screen pose", () => {
    const frozen = festivalCss.slice(festivalCss.indexOf(".festival-background--frozen .festival-particle--rise"));
    expect(frozen).toContain("animation: none;");
    expect(frozen).toContain("transform: translateY(50vh);");
  });
});
