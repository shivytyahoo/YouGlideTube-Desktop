import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WatchLayout } from "./WatchLayout";
import { SETTINGS } from "../../lib/settings/schema";
import { useAppSettingsStore } from "../../store/useAppSettingsStore";
import { usePlayerStore } from "../../store/usePlayerStore";

vi.mock("../../lib/api/db", () => ({
  getSetting: vi.fn().mockResolvedValue(undefined),
  setSetting: vi.fn().mockResolvedValue(undefined),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

const stubMatchMedia = () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
};

const slots = {
  player: createElement("div", { "data-testid": "player" }),
  metadata: createElement("div", { "data-testid": "metadata" }),
  description: createElement("div", { "data-testid": "description" }),
  comments: createElement("div", { "data-testid": "comments" }),
  sidebar: createElement("div", { "data-testid": "sidebar" }),
};

const renderLayout = () => {
  act(() => {
    root.render(createElement(WatchLayout, slots));
  });
};

const layer = (): HTMLElement | null => host.querySelector('[data-testid="festival-background"]');

describe("WatchLayout festival background", () => {
  beforeEach(() => {
    stubMatchMedia();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    useAppSettingsStore.setState((state) => ({
      values: {
        ...state.values,
        [SETTINGS.BATTERY_SAVER]: "false",
        [SETTINGS.ANIMATED_BACKGROUNDS]: "true",
        [SETTINGS.ANIMATED_BACKGROUND]: "christmas",
      },
    }));
    usePlayerStore.setState({
      isTheaterMode: false,
      isVideoFullscreen: false,
      videoPlayerMode: "watch",
    });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("renders the festival layer over the opaque watch page, animated", () => {
    renderLayout();

    // Android's player page is opaque, so it draws its own layer; the
    // desktop watch page does the same instead of relying on the frozen
    // root layer behind it.
    const layerEl = layer();
    expect(layerEl).not.toBeNull();
    expect(layerEl!.className).not.toContain("festival-background--frozen");
    expect(layerEl!.querySelectorAll('[data-shape="snowflake"]')).toHaveLength(24);
  });

  it("freezes the layer while the video is fullscreen", () => {
    usePlayerStore.setState({ isVideoFullscreen: true });
    renderLayout();

    expect(layer()?.className).toContain("festival-background--frozen");
  });

  it("freezes the layer while the video is in PiP", () => {
    usePlayerStore.setState({ videoPlayerMode: "pip" });
    renderLayout();

    expect(layer()?.className).toContain("festival-background--frozen");
  });

  it("renders no layer when animated backgrounds are off", () => {
    useAppSettingsStore.setState((state) => ({
      values: { ...state.values, [SETTINGS.ANIMATED_BACKGROUNDS]: "false" },
    }));
    renderLayout();

    expect(layer()).toBeNull();
  });
});
