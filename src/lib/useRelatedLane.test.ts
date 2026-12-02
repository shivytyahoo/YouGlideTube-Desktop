// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayerStore } from "../store/usePlayerStore";
import { useUiStore } from "../store/useUiStore";
import { useRelatedLane } from "./useRelatedLane";
import { getRelatedVideos } from "./api/youtube";
import type { RelatedContentItem } from "../types/video";

vi.mock("./api/youtube", () => ({ getRelatedVideos: vi.fn(), getMoreRelatedVideos: vi.fn() }));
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

let root: Root;
let latest: ReturnType<typeof useRelatedLane>;

function Probe() {
  latest = useRelatedLane("video", true, true, 0);
  return null;
}

beforeEach(() => {
  vi.mocked(getRelatedVideos).mockReset();
  usePlayerStore.getState().clearWatchPageCache();
  root = createRoot(document.createElement("div"));
});

afterEach(async () => {
  await act(async () => root.unmount());
  usePlayerStore.getState().clearWatchPageCache();
});

describe("useRelatedLane top-bar refresh", () => {
  it("serves the cached Up Next without a fetch on a plain visit", async () => {
    usePlayerStore.getState().setWatchPageCache("video", { relatedVideos: [item("cached1")] });
    await act(async () => root.render(createElement(Probe)));
    expect(latest.items.map((entry) => entry.id)).toEqual(["cached1"]);
    expect(getRelatedVideos).not.toHaveBeenCalled();
  });

  it("refetches Up Next on a refresh-remount instead of serving the page cache", async () => {
    usePlayerStore.getState().setWatchPageCache("video", { relatedVideos: [item("cached1")] });
    vi.mocked(getRelatedVideos).mockResolvedValue({ items: [item("fresh1")], continuation: null });
    await act(async () => root.render(createElement(Probe)));
    expect(latest.items.map((entry) => entry.id)).toEqual(["cached1"]);
    expect(getRelatedVideos).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    // The top-bar refresh remounts the watch page.
    useUiStore.setState((state) => ({ pageRefreshNonce: state.pageRefreshNonce + 1 }));
    root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Probe)));
    await act(async () => {
      await Promise.resolve();
    });
    // The cached lane stays on screen while the fresh one loads.
    expect(getRelatedVideos).toHaveBeenCalledTimes(1);
    expect(latest.items.map((entry) => entry.id)).toEqual(["fresh1"]);
  });
});
