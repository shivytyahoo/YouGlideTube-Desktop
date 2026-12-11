import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS } from "./settings/schema";
import { invokeBackend } from "./api/errors";
import type { SubscriptionPost } from "./api/youtube";
import {
  attachedVideoId,
  useAiFilteredPosts,
  withoutAiAttachedVideos,
} from "./useAiPostFilter";
import type { AiDisclosureStatus } from "./useAiFilter";
import { useAppSettingsStore } from "../store/useAppSettingsStore";

vi.mock("./api/errors", () => ({ invokeBackend: vi.fn() }));
(globalThis as unknown as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const video = (id: string) => ({ id, title: id, channelName: "Channel" });

const post = (
  id: string,
  attachment?: SubscriptionPost["post"]["attachment"],
): SubscriptionPost => ({
  post: { type: "post", id, authorName: "Channel", attachment: attachment ?? null },
  channelId: "UC0000000000000000000001",
  publishedAt: 1,
});

describe("attachedVideoId", () => {
  it("returns the shared video's id", () => {
    expect(attachedVideoId(post("p1", { kind: "video", video: video("ai-video-1") }))).toBe(
      "ai-video-1",
    );
  });

  it("returns null for text, image, poll and quiz posts", () => {
    expect(attachedVideoId(post("p1"))).toBeNull();
    expect(attachedVideoId(post("p1", { kind: "images", urls: ["https://a/1"] }))).toBeNull();
    expect(
      attachedVideoId(post("p1", { kind: "poll", choices: [{ text: "Yes" }] })),
    ).toBeNull();
    expect(
      attachedVideoId(
        post("p1", { kind: "quiz", choices: [{ text: "Yes", isCorrect: true }] }),
      ),
    ).toBeNull();
  });
});

describe("withoutAiAttachedVideos", () => {
  it("drops only posts sharing a proven AI video", () => {
    const items = [
      post("p-ai", { kind: "video", video: video("ai-video-1") }),
      post("p-plain", { kind: "video", video: video("plain-video") }),
      post("p-text"),
      post("p-image", { kind: "images", urls: ["https://a/1"] }),
    ];
    expect(
      withoutAiAttachedVideos(items, new Set(["ai-video-1"])).map((item) => item.post.id),
    ).toEqual(["p-plain", "p-text", "p-image"]);
  });

  it("keeps everything when nothing is proven", () => {
    const items = [post("p1", { kind: "video", video: video("a") }), post("p2")];
    expect(withoutAiAttachedVideos(items, new Set())).toBe(items);
  });
});

describe("useAiFilteredPosts", () => {
  let root: Root;
  let latest: { posts: SubscriptionPost[]; pending: boolean } = { posts: [], pending: false };
  function Harness({ items, ready }: { items: SubscriptionPost[]; ready: boolean }) {
    latest = useAiFilteredPosts(items, ready);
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

  const waitForCheck = () =>
    act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });

  it("removes a post once its shared video's check comes back positive", async () => {
    setAiFilter("true");
    vi.mocked(invokeBackend).mockResolvedValue([{ videoId: "ai-video-1", isAiDisclosed: true }]);
    const items = [
      post("p-ai", { kind: "video", video: video("ai-video-1") }),
      post("p-text"),
    ];
    await act(async () => {
      root.render(createElement(Harness, { items, ready: true }));
    });
    await waitForCheck();
    expect(invokeBackend).toHaveBeenCalledWith("check_ai_disclosure", {
      videoIds: ["ai-video-1"],
    });
    expect(latest.pending).toBe(false);
    expect(latest.posts.map((item) => item.post.id)).toEqual(["p-text"]);
  });

  it("holds posts behind the first check, then paints them filtered", async () => {
    setAiFilter("true");
    let resolveCheck: (statuses: AiDisclosureStatus[]) => void = () => {};
    vi.mocked(invokeBackend).mockImplementation(
      () =>
        new Promise<AiDisclosureStatus[]>((resolve) => {
          resolveCheck = resolve;
        }),
    );
    const items = [
      post("p-ai", { kind: "video", video: video("ai-video-1") }),
      post("p-text"),
    ];
    await act(async () => {
      root.render(createElement(Harness, { items, ready: true }));
    });
    expect(latest.pending).toBe(true);
    expect(latest.posts).toEqual([]);
    await act(async () => {
      resolveCheck([{ videoId: "ai-video-1", isAiDisclosed: true }]);
    });
    await waitForCheck();
    expect(latest.pending).toBe(false);
    expect(latest.posts.map((item) => item.post.id)).toEqual(["p-text"]);
  });

  it("checks only shared video ids, never post ids", async () => {
    setAiFilter("true");
    vi.mocked(invokeBackend).mockResolvedValue([]);
    const items = [post("p-text"), post("p-image", { kind: "images", urls: ["https://a/1"] })];
    await act(async () => {
      root.render(createElement(Harness, { items, ready: true }));
    });
    await waitForCheck();
    expect(invokeBackend).not.toHaveBeenCalled();
    expect(latest.pending).toBe(false);
    expect(latest.posts).toBe(items);
  });

  it("never checks while the filter is off", async () => {
    setAiFilter("false");
    await act(async () => {
      root.render(
        createElement(Harness, {
          items: [post("p-ai", { kind: "video", video: video("ai-video-1") })],
          ready: true,
        }),
      );
    });
    await waitForCheck();
    expect(invokeBackend).not.toHaveBeenCalled();
    expect(latest.pending).toBe(false);
    expect(latest.posts.map((item) => item.post.id)).toEqual(["p-ai"]);
  });
});
