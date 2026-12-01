import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FestivalBackgroundLayer } from "./FestivalBackgroundLayer";
import { SETTINGS } from "../../lib/settings/schema";
import { useAppSettingsStore } from "../../store/useAppSettingsStore";

vi.mock("../../lib/api/db", () => ({
  getSetting: vi.fn().mockResolvedValue(undefined),
  setSetting: vi.fn().mockResolvedValue(undefined),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const stubMatchMedia = (reducedMotion: boolean) => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: reducedMotion && query === "(prefers-reduced-motion: reduce)",
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
};

const renderLayer = (backgroundId: string, animated?: boolean) => {
  act(() => {
    root.render(
      createElement(FestivalBackgroundLayer, animated === undefined ? { backgroundId } : { backgroundId, animated }),
    );
  });
};

const layer = (): HTMLElement | null => host.querySelector('[data-testid="festival-background"]');

describe("FestivalBackgroundLayer", () => {
  beforeEach(() => {
    stubMatchMedia(false);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    useAppSettingsStore.setState((state) => ({
      values: { ...state.values, [SETTINGS.BATTERY_SAVER]: "false" },
    }));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("renders six diyas for Diwali", () => {
    renderLayer("diwali");

    const layerEl = layer();
    expect(layerEl).not.toBeNull();
    const diyas = layerEl!.querySelectorAll('[data-shape="diya"]');
    expect(diyas).toHaveLength(6);
    expect(layerEl!.className).not.toContain("festival-background--frozen");
    // Each diya carries the spec's rise leg: 11 s, staggered by its seed.
    const delays = new Set(
      [...diyas].map((diya) => (diya as HTMLElement).style.animationDelay),
    );
    expect(delays.size).toBeGreaterThan(1);
    expect((diyas[0] as HTMLElement).style.animationDuration).toBe("11000ms");
    // Android's dedicated layer: each lamp its own width, flickering flames
    // with a glow, and eight embers rising faster between them.
    const widths = [...diyas].map((diya) => diya.querySelector("svg")?.getAttribute("width"));
    expect(widths).toEqual(["34", "28", "40", "30", "36", "26"]);
    expect(layerEl!.querySelectorAll(".festival-diya-flame")).toHaveLength(6);
    expect(layerEl!.querySelectorAll('[data-shape="ember"]')).toHaveLength(8);
  });

  it("renders dots and fireworks for Holi", () => {
    renderLayer("holi");

    const layerEl = layer();
    expect(layerEl!.querySelectorAll('[data-shape="dot"]')).toHaveLength(26);
    expect(layerEl!.querySelectorAll('[data-shape="firework"]')).toHaveLength(3);
  });

  it("renders nothing for none or an unknown id", () => {
    renderLayer("none");
    expect(layer()).toBeNull();

    renderLayer("not-a-festival");
    expect(layer()).toBeNull();
  });

  it("freezes in a mid-motion pose when a full-screen surface covers it", () => {
    renderLayer("diwali", false);

    expect(layer()?.className).toContain("festival-background--frozen");
    expect(layer()?.querySelectorAll('[data-shape="diya"]')).toHaveLength(6);
  });

  it("renders nothing under battery saver", () => {
    useAppSettingsStore.setState((state) => ({
      values: { ...state.values, [SETTINGS.BATTERY_SAVER]: "true" },
    }));
    renderLayer("diwali");

    expect(layer()).toBeNull();
  });

  it("freezes when the OS prefers reduced motion", () => {
    stubMatchMedia(true);
    renderLayer("diwali");

    expect(layer()?.className).toContain("festival-background--frozen");
  });
});
