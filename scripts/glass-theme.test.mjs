import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The glass numbers live in CSS, not in TypeScript, so the regression guard
// reads the shipped stylesheet. Vitest runs from the repo root, and its
// transform gives import.meta.url a non-file scheme, so no URL resolution.
const appCss = readFileSync("src/App.css", "utf8");

describe("glass theme stylesheet", () => {
  it("keeps the shell transparent so the native backdrop shows through", () => {
    expect(appCss).toContain("html.glass-theme body");
    const shell = appCss.slice(appCss.indexOf("html.glass-theme body"));
    expect(shell).toContain("background-color: transparent");
    expect(appCss).toContain("html.glass-theme .app-root");
    expect(appCss).toContain("html.glass-theme .app-shell");
  });

  it("frosts glass surfaces with the Android navigation pill's recipe", () => {
    const start = appCss.indexOf("html.glass-theme .glass,");
    const lightAt = appCss.indexOf("html[data-theme-variant=", start);
    const recipe = appCss.slice(start, lightAt);
    // The pill's tint: surfaceVariant 0.22 over the background, the tint at 0.40.
    expect(recipe).toContain("color-mix(in srgb, var(--color-surface-variant) 22%");
    expect(recipe).toContain("40%");
    // Blur only: the pill has no saturation boost and no drop shadow.
    expect(recipe).toContain("backdrop-filter: blur(16px);");
    expect(recipe).toContain("box-shadow: none;");
    expect(recipe).not.toContain("saturate");
    expect(recipe).not.toContain("72%");
    const light = appCss.slice(lightAt, appCss.indexOf("/* Battery saver", lightAt));
    expect(light).toContain("45%");
    expect(light).toContain("60%");
  });
});
