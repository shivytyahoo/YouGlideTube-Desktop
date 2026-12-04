import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HdrBadge } from "./HdrBadge";
import type { StreamVariant } from "../../types/video";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

function stubHdrDisplay(capable: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(dynamic-range: high)" ? capable : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

function variant(overrides: Partial<StreamVariant> = {}): StreamVariant {
  return {
    id: "137",
    localUrl: "",
    qualityLabel: "1080p",
    fps: 30,
    isHdr: false,
    isDefault: true,
    isPlayable: true,
    hasAudio: false,
    isVideoOnly: true,
    deliveryMethod: "adaptive",
    ...overrides,
  };
}

function renderBadge(props: {
  variant?: StreamVariant | null;
  playing?: boolean;
  enabled?: boolean;
}) {
  act(() => {
    root.render(
      createElement(HdrBadge, {
        variant: props.variant ?? null,
        playing: props.playing ?? true,
        enabled: props.enabled,
        className: "left-3 top-3",
      }),
    );
  });
}

describe("HdrBadge", () => {
  beforeEach(() => {
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  it("shows HDR on an HDR-capable display while an HDR stream plays", () => {
    stubHdrDisplay(true);
    renderBadge({ variant: variant({ isHdr: true }) });
    expect(host.textContent).toContain("HDR");
    expect(host.textContent).not.toContain("60fps");
  });

  it("adds 60fps when the HDR stream runs at 60fps", () => {
    stubHdrDisplay(true);
    renderBadge({ variant: variant({ isHdr: true, fps: 60 }) });
    expect(host.textContent).toContain("HDR • 60fps");
  });

  it("treats 59fps as 60fps", () => {
    stubHdrDisplay(true);
    renderBadge({ variant: variant({ isHdr: true, fps: 59 }) });
    expect(host.textContent).toContain("60fps");
  });

  it("hides on an SDR display even for an HDR stream", () => {
    stubHdrDisplay(false);
    renderBadge({ variant: variant({ isHdr: true, fps: 60 }) });
    expect(host.textContent).toBe("");
  });

  it("hides for an SDR stream on an HDR-capable display", () => {
    stubHdrDisplay(true);
    renderBadge({ variant: variant({ isHdr: false, fps: 60 }) });
    expect(host.textContent).toBe("");
  });

  it("hides while paused, even for HDR", () => {
    stubHdrDisplay(true);
    renderBadge({ variant: variant({ isHdr: true, fps: 60 }), playing: false });
    expect(host.textContent).toBe("");
  });

  it("hides when there is no stream variant", () => {
    stubHdrDisplay(true);
    renderBadge({ variant: null });
    expect(host.textContent).toBe("");
  });

  it("disappears a few seconds after an HDR video starts", () => {
    vi.useFakeTimers();
    try {
      stubHdrDisplay(true);
      renderBadge({ variant: variant({ isHdr: true }) });
      expect(host.textContent).toContain("HDR");
      act(() => {
        vi.advanceTimersByTime(4000);
      });
      expect(host.textContent).toContain("HDR");
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(host.textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows again briefly when the stream changes to another HDR variant", () => {
    vi.useFakeTimers();
    try {
      stubHdrDisplay(true);
      renderBadge({ variant: variant({ id: "137", isHdr: true }) });
      act(() => {
        vi.advanceTimersByTime(4000);
      });
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(host.textContent).toBe("");
      act(() => {
        root.render(
          createElement(HdrBadge, {
            variant: variant({ id: "136", isHdr: true }),
            playing: true,
            className: "left-3 top-3",
          }),
        );
      });
      expect(host.textContent).toContain("HDR");
    } finally {
      vi.useRealTimers();
    }
  });

  it("never shows when the badge is disabled", () => {
    stubHdrDisplay(true);
    renderBadge({ variant: variant({ isHdr: true }), enabled: false });
    expect(host.textContent).toBe("");
  });
});
