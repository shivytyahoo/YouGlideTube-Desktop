import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS } from "./settings/schema";
import { invokeBackend } from "./api/errors";
import { checkAiDisclosure, useAiFilteredItems, withoutAiDisclosed } from "./useAiFilter";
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
  let latest: { id: string }[] = [];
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
    await act(async () => root.unmount());
  });

  const waitForCheck = () => act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 600));
  });

  it("removes a video once its background check comes back positive", async () => {
    setAiFilter("true");
    vi.mocked(invokeBackend).mockResolvedValue([{ videoId: "ai-video-1", isAiDisclosed: true }]);
    const items = [video("ai-video-1"), video("plain-video")];
    await act(async () => {
      root.render(createElement(Harness, { items, ready: true }));
    });
    await waitForCheck();
    expect(invokeBackend).toHaveBeenCalledTimes(1);
    expect(latest.map((item) => item.id)).toEqual(["plain-video"]);
  });

  it("never checks while the feed is still loading its first page", async () => {
    setAiFilter("true");
    await act(async () => {
      root.render(createElement(Harness, { items: [video("ai-video-1")], ready: false }));
    });
    await waitForCheck();
    expect(invokeBackend).not.toHaveBeenCalled();
    expect(latest.map((item) => item.id)).toEqual(["ai-video-1"]);
  });

  it("never checks while the filter is off", async () => {
    setAiFilter("false");
    await act(async () => {
      root.render(createElement(Harness, { items: [video("ai-video-1")], ready: true }));
    });
    await waitForCheck();
    expect(invokeBackend).not.toHaveBeenCalled();
    expect(latest.map((item) => item.id)).toEqual(["ai-video-1"]);
  });
});
