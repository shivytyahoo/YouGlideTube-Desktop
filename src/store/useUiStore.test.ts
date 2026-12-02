// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "./useUiStore";

describe("requestPageRefresh", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("bumps the page refresh nonce", () => {
    vi.useFakeTimers();
    useUiStore.setState({ pageRefreshNonce: 0 });
    // Move past any refresh an earlier test triggered.
    vi.advanceTimersByTime(1000);
    useUiStore.getState().requestPageRefresh();
    expect(useUiStore.getState().pageRefreshNonce).toBe(1);
  });

  it("ignores a second refresh inside the double-tap guard window, then allows one after it", () => {
    vi.useFakeTimers();
    useUiStore.setState({ pageRefreshNonce: 0 });
    // Move past any refresh an earlier test triggered, including one made
    // on the fake clock (which starts near the real now, so 1000ms is not
    // enough to clear a bump made 1000ms into a previous fake run).
    vi.advanceTimersByTime(2000);
    const requestPageRefresh = useUiStore.getState().requestPageRefresh;
    requestPageRefresh();
    requestPageRefresh();
    expect(useUiStore.getState().pageRefreshNonce).toBe(1);
    vi.advanceTimersByTime(800);
    requestPageRefresh();
    expect(useUiStore.getState().pageRefreshNonce).toBe(2);
  });
});
