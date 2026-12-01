import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AmbientCircles } from "./AmbientCircles";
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

const renderCircles = (animated?: boolean) => {
  act(() => {
    root.render(createElement(AmbientCircles, animated === undefined ? {} : { animated }));
  });
};

const layer = (): HTMLElement | null => host.querySelector('[data-testid="ambient-circles"]');

describe("AmbientCircles", () => {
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

  it("renders six drifting circles", () => {
    renderCircles();

    const layerEl = layer();
    expect(layerEl).not.toBeNull();
    const circles = layerEl!.querySelectorAll(".ambient-circle");
    expect(circles).toHaveLength(6);
    expect(layerEl!.className).not.toContain("ambient-circles--frozen");
    // Each circle carries its own leg: amplitude and duration differ per circle.
    const durations = new Set(
      [...circles].map(
        (circle) => (circle as HTMLElement).style.getPropertyValue("--drift-duration"),
      ),
    );
    expect(durations.size).toBeGreaterThan(1);
  });

  it("freezes in a mid-drift pose when a full-screen surface covers it", () => {
    renderCircles(false);

    expect(layer()?.className).toContain("ambient-circles--frozen");
    expect(layer()?.querySelectorAll(".ambient-circle")).toHaveLength(6);
  });

  it("renders nothing under battery saver", () => {
    useAppSettingsStore.setState((state) => ({
      values: { ...state.values, [SETTINGS.BATTERY_SAVER]: "true" },
    }));
    renderCircles();

    expect(layer()).toBeNull();
  });

  it("freezes when the OS prefers reduced motion", () => {
    stubMatchMedia(true);
    renderCircles();

    expect(layer()?.className).toContain("ambient-circles--frozen");
  });
});
