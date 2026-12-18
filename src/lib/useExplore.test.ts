import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { BackendApiError } from "./api/errors";
import { MemoryRouter } from "react-router-dom";
import { appendExploreVideos, exploreErrorKey, shelvesWithShorts, useExplore } from "./useExplore";
import { useUiStore } from "../store/useUiStore";
import type { ExploreShelf } from "../types/video";

const api = vi.hoisted(() => ({
  getExploreDestination: vi.fn(),
  getExploreGrid: vi.fn(),
  getExplorePage: vi.fn(),
}));

vi.mock("./api/youtube", () => api);

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("exploreErrorKey", () => {
  it("names YouTube's limit apart from any other failure", () => {
    expect(exploreErrorKey(new BackendApiError("limited", "rateLimited", null))).toBe("explore_rate_limited");
    expect(exploreErrorKey({ message: "limited", kind: "rateLimited" })).toBe("explore_rate_limited");
    expect(exploreErrorKey(new BackendApiError("down", "network", null))).toBe("explore_load_error");
  });
});

describe("shelvesWithShorts", () => {
  const video = (id: string, isShort: boolean) => ({ id, title: id, channelName: "", isShort });
  const shelf = (title: string, videos: ExploreShelf["videos"]): ExploreShelf => ({ title, videos });

  it("takes Shorts out and drops a shelf left empty", () => {
    const shelves = [shelf("Mixed", [video("a", true), video("b", false)]), shelf("Reels", [video("c", true)])];
    expect(shelvesWithShorts(shelves, false)).toEqual([shelf("Mixed", [video("b", false)])]);
    expect(shelvesWithShorts(shelves, true)).toBe(shelves);
  });
});

describe("useExplore top-bar refresh", () => {
  it("serves the ten-minute cache on a plain remount but refetches on a refresh-remount", async () => {
    api.getExploreDestination.mockResolvedValue({ tabs: [], shelves: [] });

    function Probe() {
      useExplore();
      return null;
    }
    const flush = async () => {
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await Promise.resolve();
      });
    };
    let root: Root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(createElement(MemoryRouter, null, createElement(Probe)));
    });
    await flush();
    expect(api.getExploreDestination).toHaveBeenCalledTimes(1);
    await act(async () => {
      root.unmount();
    });
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(createElement(MemoryRouter, null, createElement(Probe)));
    });
    await flush();
    expect(api.getExploreDestination).toHaveBeenCalledTimes(1);
    await act(async () => {
      root.unmount();
    });
    // The top-bar refresh remounts Explore.
    useUiStore.setState((state) => ({ pageRefreshNonce: state.pageRefreshNonce + 1 }));
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root.render(createElement(MemoryRouter, null, createElement(Probe)));
    });
    await flush();
    expect(api.getExploreDestination).toHaveBeenCalledTimes(2);
    await act(async () => {
      root.unmount();
    });
  });
});

describe("appendExploreVideos", () => {
  it("appends a page without repeating videos already shown", () => {
    const video = (id: string) => ({ id, title: id, channelName: "" });
    expect(appendExploreVideos([video("a"), video("b")], [video("b"), video("c")]).map((v) => v.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });
});
