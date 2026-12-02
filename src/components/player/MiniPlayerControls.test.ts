// @vitest-environment jsdom
import { createElement, act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const { MiniPlayerControls } = await import("./MiniPlayerControls");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const host = document.createElement("div");
let root: Root;

const render = () =>
  act(() =>
    root.render(
      createElement(MiniPlayerControls, {
        containerRef: createRef<HTMLDivElement>(),
        isPlaying: true,
        duration: 300,
        seekIntervalSeconds: 10,
        shouldShowControls: true,
        togglePlay: () => {},
        seekTo: () => {},
        showSkipControls: true,
        showNextPrevControls: true,
      }),
    ),
  );

beforeEach(() => {
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

describe("mini player controls scrim", () => {
  it("sits only behind the control bar instead of dimming the video", () => {
    render();
    const scrim = host.querySelector('[class*="bg-gradient-to-t"]');
    expect(scrim).not.toBeNull();
    const classes = scrim!.className.split(/\s+/);
    expect(classes).toContain("inset-x-0");
    expect(classes).toContain("bottom-0");
    expect(classes).not.toContain("inset-0");
  });
});
