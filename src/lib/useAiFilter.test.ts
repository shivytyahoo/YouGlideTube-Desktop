import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS } from "./settings/schema";
import { invokeBackend } from "./api/errors";
import {
  AI_FILTER_FIRST_PAINT_TIMEOUT_MS,
  checkAiDisclosure,
  useAiFilteredItems,
  withoutAiDisclosed,
} from "./useAiFilter";
import { useAppSettingsStore } from "../store/useAppSettingsStore";

vi.mock("./api/errors", () => ({ invokeBackend: vi.fn() }));
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const video = (id: string) => ({ id, title: id });

describe("withoutAiDisclosed", () => {
  it("drops proven AI videos and keeps unknown and non-AI ones", () => {
    const items = [video("ai-video-1"), video("plain-video"), video("unknown-video")];
    expect(withoutAiDisclosed(items, new Set(["ai-video-1"])).map((item) => item.id)).toEqual([
      "plain-video",
      "unknown-video",
    ]);
  });

  it("keeps everything when nothing is proven", () => {
    const items = [video("a"), video("b")];
    expect(withoutAiDisclosed(items, new Set())).toBe(items);
  });
});

describe("checkAiDisclosure", () => {
  beforeEach(() => {
    vi.mocked(invokeBackend).mockReset();
  });

  it("asks the backend once per batch and returns its answers", async () => {
    vi.mocked(invokeBackend).mockResolvedValue([{ videoId: "ai-video-1", isAiDisclosed: true }]);
    await expect(checkAiDisclosure(["ai-video-1", "plain-video"])).resolves.toEqual([
      { videoId: "ai-video-1", isAiDisclosed: true },
    ]);
    expect(invokeBackend).toHaveBeenCalledWith("check_ai_disclosure", {
      videoIds: ["ai-video-1", "plain-video"],
    });
  });

  it("never calls the backend for an empty list", async () => {
    await expect(checkAiDisclosure([])).resolves.toEqual([]);
    expect(invokeBackend).not.toHaveBeenCalled();
  });
});

describe("useAiFilteredItems", () => {
  let root: Root;
  let latest: { items: { id: string }[]; pending: boolean } = { items: [], pending: false };
  function Harness({ items, ready }: { items: { id: string }[]; ready: boolean }) {
    latest = useAiFilteredItems(items, ready);
    return null;
  }

  const setAiFilter = (value: string) =>
    useAppSettingsStore.setState((state) => ({
      values: { ...state.values, [SETTINGS.AI_FILTER]: value },
    }));

  beforeEach(() => {
    vi.mocked(invokeBackend).mockReset();
    root = createRoot(document.createElement("div"));
  });
  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
  });

  const waitForCheck = () => act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 600));
  });

  const renderHarness = (items: { id: string }[], ready = true) =>
    act(async () => {
      root.render(createElement(Harness, { items, ready }));
    });

  it("holds a never-shown list until its check answers, then paints it filtered", async () => {
    setAiFilter("true");
    let resolveCheck!: (statuses: { videoId: string; isAiDisclosed: boolean }[]) => void;
    vi.mocked(invokeBackend).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve;
        }),
    );
    const items = [video("ai-video-1"), video("plain-video")];
    await renderHarness(items);
    expect(invokeBackend).toHaveBeenCalledTimes(1);
    expect(invokeBackend).toHaveBeenCalledWith("check_ai_disclosure", {
      videoIds: ["ai-video-1", "plain-video"],
    });
    expect(latest.pending).toBe(true);
    expect(latest.items).toEqual([]);
    await act(async () => {
      resolveCheck([{ videoId: "ai-video-1", isAiDisclosed: true }]);
    });
    await waitForCheck();
    expect(latest.pending).toBe(false);
    expect(latest.items.map((item) => item.id)).toEqual(["plain-video"]);
  });

  it("paints a list at once when its check answers from cache before the timeout", async () => {
    setAiFilter("true");
    vi.mocked(invokeBackend).mockResolvedValue([{ videoId: "ai-video-1", isAiDisclosed: true }]);
    await renderHarness([video("ai-video-1"), video("plain-video")]);
    await waitForCheck();
    expect(invokeBackend).toHaveBeenCalledTimes(1);
    expect(latest.pending).toBe(false);
    expect(latest.items.map((item) => item.id)).toEqual(["plain-video"]);
  });

  it("renders unproven videos after the first-paint timeout and removes a late positive live", async () => {
    setAiFilter("true");
    vi.useFakeTimers();
    let resolveCheck!: (statuses: { videoId: string; isAiDisclosed: boolean }[]) => void;
    vi.mocked(invokeBackend).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve;
        }),
    );
    const items = [video("ai-video-1"), video("plain-video")];
    await renderHarness(items);
    expect(latest.pending).toBe(true);
    expect(latest.items).toEqual([]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(AI_FILTER_FIRST_PAINT_TIMEOUT_MS + 200);
    });
    expect(latest.pending).toBe(false);
    expect(latest.items.map((item) => item.id)).toEqual(["ai-video-1", "plain-video"]);
    await act(async () => {
      resolveCheck([{ videoId: "ai-video-1", isAiDisclosed: true }]);
      await Promise.resolve();
    });
    expect(latest.items.map((item) => item.id)).toEqual(["plain-video"]);
  });

  it("renders everything when the check fails", async () => {
    setAiFilter("true");
    vi.mocked(invokeBackend).mockRejectedValue(new Error("backend down"));
    await renderHarness([video("ai-video-1"), video("plain-video")]);
    await waitForCheck();
    expect(latest.pending).toBe(false);
    expect(latest.items.map((item) => item.id)).toEqual(["ai-video-1", "plain-video"]);
  });

  it("never holds a list that only appends to one already shown", async () => {
    setAiFilter("true");
    vi.mocked(invokeBackend).mockResolvedValue([{ videoId: "plain-video", isAiDisclosed: false }]);
    await renderHarness([video("plain-video")]);
    await waitForCheck();
    expect(latest.pending).toBe(false);
    expect(latest.items.map((item) => item.id)).toEqual(["plain-video"]);
    let resolveCheck!: (statuses: { videoId: string; isAiDisclosed: boolean }[]) => void;
    vi.mocked(invokeBackend).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve;
        }),
    );
    const appended = [video("plain-video"), video("ai-video-2")];
    await renderHarness(appended);
    expect(latest.pending).toBe(false);
    expect(latest.items.map((item) => item.id)).toEqual(["plain-video", "ai-video-2"]);
    // The background check for the appended video starts after its short
    // delay; only then is there a check to answer.
    await waitForCheck();
    expect(invokeBackend).toHaveBeenCalledTimes(2);
    expect(invokeBackend).toHaveBeenNthCalledWith(2, "check_ai_disclosure", {
      videoIds: ["ai-video-2"],
    });
    await act(async () => {
      resolveCheck([{ videoId: "ai-video-2", isAiDisclosed: true }]);
    });
    await waitForCheck();
    expect(latest.items.map((item) => item.id)).toEqual(["plain-video"]);
  });

  it("holds a wholly new list again after the first one settled", async () => {
    setAiFilter("true");
    vi.mocked(invokeBackend).mockResolvedValue([{ videoId: "plain-video", isAiDisclosed: false }]);
    await renderHarness([video("plain-video")]);
    await waitForCheck();
    expect(latest.pending).toBe(false);
    let resolveCheck!: (statuses: { videoId: string; isAiDisclosed: boolean }[]) => void;
    vi.mocked(invokeBackend).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCheck = resolve;
        }),
    );
    await renderHarness([video("ai-video-3"), video("plain-video-2")]);
    expect(latest.pending).toBe(true);
    expect(latest.items).toEqual([]);
    await act(async () => {
      resolveCheck([{ videoId: "ai-video-3", isAiDisclosed: true }]);
    });
    await waitForCheck();
    expect(latest.pending).toBe(false);
    expect(latest.items.map((item) => item.id)).toEqual(["plain-video-2"]);
  });

  it("never checks while the feed is still loading its first page", async () => {
    setAiFilter("true");
    await renderHarness([video("ai-video-1")], false);
    await waitForCheck();
    expect(invokeBackend).not.toHaveBeenCalled();
    expect(latest.pending).toBe(false);
    expect(latest.items.map((item) => item.id)).toEqual(["ai-video-1"]);
  });

  it("never checks while the filter is off", async () => {
    setAiFilter("false");
    await renderHarness([video("ai-video-1")]);
    await waitForCheck();
    expect(invokeBackend).not.toHaveBeenCalled();
    expect(latest.pending).toBe(false);
    expect(latest.items.map((item) => item.id)).toEqual(["ai-video-1"]);
  });
});
