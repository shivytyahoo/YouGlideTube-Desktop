// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHomeFeed } from "./useHomeFeed";
import { openHomeFeed, refreshHomeFeed, setHomeFeedVisible } from "./api/homeFeed";
import { useUiStore } from "../store/useUiStore";

vi.mock("./api/homeFeed", () => ({
  EMPTY_HOME_SNAPSHOT: {
    generation: 0,
    cards: [],
    origins: {},
    loading: false,
    loadingMore: false,
    hasMore: false,
    loadMoreFailed: false,
    error: null,
  },
  onHomeFeedChanged: vi.fn().mockResolvedValue(() => {}),
  openHomeFeed: vi.fn().mockResolvedValue({
    generation: 1,
    cards: [],
    origins: {},
    loading: false,
    loadingMore: false,
    hasMore: false,
    loadMoreFailed: false,
    error: null,
  }),
  refreshHomeFeed: vi.fn().mockResolvedValue({
    generation: 2,
    cards: [],
    origins: {},
    loading: false,
    loadingMore: false,
    hasMore: false,
    loadMoreFailed: false,
    error: null,
  }),
  reportHomeViewport: vi.fn(),
  retryHomeLoadMore: vi.fn(),
  setHomeFeedVisible: vi.fn().mockResolvedValue(undefined),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("useHomeFeed top-bar refresh", () => {
  let host: HTMLDivElement;
  let root: Root;

  function Probe() {
    useHomeFeed(true);
    return null;
  }

  const render = async () => {
    await act(async () => root.render(createElement(Probe)));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
  });

  it("opens the cached feed on a plain visit", async () => {
    await render();
    expect(openHomeFeed).toHaveBeenCalledTimes(1);
    expect(refreshHomeFeed).not.toHaveBeenCalled();
    expect(setHomeFeedVisible).toHaveBeenCalledWith(true);
  });

  it("refetches when the top-bar refresh remounts the page", async () => {
    await render();
    expect(openHomeFeed).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());

    await act(async () => {
      useUiStore.setState((state) => ({ pageRefreshNonce: state.pageRefreshNonce + 1 }));
    });
    const host2 = document.createElement("div");
    document.body.append(host2);
    const root2 = createRoot(host2);
    await act(async () => root2.render(createElement(Probe)));
    expect(refreshHomeFeed).toHaveBeenCalledTimes(1);
    expect(openHomeFeed).toHaveBeenCalledTimes(1);
    await act(async () => root2.unmount());
    host2.remove();
  });
});
