// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelatedVideos } from "./RelatedVideos";
import type { RelatedContentItem } from "../../types/video";

vi.mock("../video/VideoCard", () => ({
  VideoCard: ({ video }: { video: { id: string } }) => createElement("div", null, video.id),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const item = (id: string): RelatedContentItem => ({
  id,
  itemType: "video",
  title: id,
  channelName: "Channel",
  channelId: "channel",
  thumbnailUrl: null,
  durationSeconds: 60,
  publishedText: null,
  viewCountText: null,
  videoId: id,
  playlistId: null,
  isMix: false,
});

let observerCallback: IntersectionObserverCallback | null = null;
class FakeIntersectionObserver {
  constructor(callback: IntersectionObserverCallback) {
    observerCallback = callback;
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  observerCallback = null;
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = async (items: RelatedContentItem[], onLoadMore: () => void, loadingMore = false) => {
  await act(async () =>
    root.render(
      createElement(RelatedVideos, {
        items,
        loading: false,
        hasMore: true,
        loadingMore,
        onLoadMore,
        onSelect: () => {},
      }),
    ),
  );
};

const sentinelIntersects = async () => {
  await act(async () => {
    observerCallback?.(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      null as unknown as IntersectionObserver,
    );
  });
};

describe("RelatedVideos endless append", () => {
  it("loads more when the sentinel nears, once per list length", async () => {
    const onLoadMore = vi.fn();
    await render([item("a"), item("b")], onLoadMore);
    await sentinelIntersects();
    await sentinelIntersects();
    expect(onLoadMore).toHaveBeenCalledTimes(1);
  });

  it("loads again after the list grows, keeping earlier cards in place", async () => {
    const onLoadMore = vi.fn();
    await render([item("a"), item("b")], onLoadMore);
    await sentinelIntersects();
    await render([item("a"), item("b"), item("c")], onLoadMore);
    expect(container.textContent).toContain("a");
    expect(container.textContent).toContain("c");
    await sentinelIntersects();
    expect(onLoadMore).toHaveBeenCalledTimes(2);
  });

  it("does not auto-load while a page is already loading", async () => {
    const onLoadMore = vi.fn();
    await render([item("a")], onLoadMore, true);
    await sentinelIntersects();
    expect(onLoadMore).not.toHaveBeenCalled();
  });
});
