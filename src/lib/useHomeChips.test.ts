import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALL_CHIP,
  LIVE_CHIP,
  MIXES_CHIP,
  NEW_TO_YOU_CHIP,
  RECENT_CHIP,
  WATCHED_CHIP,
  chipToRestore,
  serverChipKey,
  useHomeChips,
  visibleChipKeys,
  visibleHomeMixes,
} from "./useHomeChips";
import { useUiStore } from "../store/useUiStore";

const api = vi.hoisted(() => ({
  getHomeChips: vi.fn(),
  getHomeChipFeed: vi.fn(),
  onHomeFeedChanged: vi.fn(),
}));

vi.mock("./api/homeFeed", () => ({
  ...api,
  NO_HOME_CHIPS: { hasMixes: false, hasWatched: false, empty: [], serverChips: [] },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const serverChips = [
  { label: "All", params: null },
  { label: "Music", params: "EgZtdXNpYw%3D%3D" },
  { label: "Gaming", params: null },
];

const chips = (overrides = {}) => ({ hasMixes: true, hasWatched: true, empty: [], serverChips: [], ...overrides });

describe("visibleChipKeys", () => {
  it("keeps Android's order", () => {
    expect(visibleChipKeys(chips(), ALL_CHIP)).toEqual([
      ALL_CHIP,
      NEW_TO_YOU_CHIP,
      RECENT_CHIP,
      MIXES_CHIP,
      LIVE_CHIP,
      WATCHED_CHIP,
    ]);
  });

  it("leaves out Mixes and Watched until they can be filled, and chips that came back empty", () => {
    const keys = visibleChipKeys(chips({ hasMixes: false, hasWatched: false, empty: [LIVE_CHIP] }), ALL_CHIP);
    expect(keys).toEqual([ALL_CHIP, NEW_TO_YOU_CHIP, RECENT_CHIP]);
  });

  it("never takes away the chosen chip", () => {
    expect(visibleChipKeys(chips({ empty: [LIVE_CHIP] }), LIVE_CHIP)).toContain(LIVE_CHIP);
    expect(visibleChipKeys(chips({ hasWatched: false }), WATCHED_CHIP)).toContain(WATCHED_CHIP);
  });

  it("puts the server chips after All, without a second All", () => {
    expect(visibleChipKeys(chips({ serverChips }), ALL_CHIP)).toEqual([
      ALL_CHIP,
      "server:Music",
      "server:Gaming",
      NEW_TO_YOU_CHIP,
      RECENT_CHIP,
      MIXES_CHIP,
      LIVE_CHIP,
      WATCHED_CHIP,
    ]);
  });

  it("signed in, offers only All and the server chips", () => {
    expect(visibleChipKeys(chips({ serverChips }), NEW_TO_YOU_CHIP, true)).toEqual([
      ALL_CHIP,
      "server:Music",
      "server:Gaming",
    ]);
    expect(chipToRestore(MIXES_CHIP, chips({ serverChips }), true)).toBe(ALL_CHIP);
    expect(chipToRestore(serverChipKey("Music"), chips({ serverChips }), true)).toBe(
      serverChipKey("Music"),
    );
  });

  it("never takes away the chosen server chip, even when it came back empty", () => {
    const key = serverChipKey("Music");
    expect(visibleChipKeys(chips({ serverChips, empty: [key] }), key)).toContain(key);
  });
});

describe("chipToRestore", () => {
  it("keeps a fixed chip", () => {
    expect(chipToRestore(RECENT_CHIP, chips())).toBe(RECENT_CHIP);
    expect(chipToRestore(MIXES_CHIP, chips())).toBe(MIXES_CHIP);
  });

  it("falls back to All when the chip left", () => {
    expect(chipToRestore(WATCHED_CHIP, chips({ hasWatched: false }))).toBe(ALL_CHIP);
    expect(chipToRestore(serverChipKey("Music"), chips())).toBe(ALL_CHIP);
    expect(chipToRestore(serverChipKey("Music"), chips({ serverChips }))).toBe(serverChipKey("Music"));
  });
});

describe("visibleHomeMixes", () => {
  const video = (id: string) => ({ id, title: id, channelName: "c" });
  const mix = (seed: string, count: number) => ({
    seed: video(seed),
    videos: Array.from({ length: count }, (_, i) => video(`${seed}${i}`)),
  });
  const hiding = (...ids: string[]) => (candidate: { id: string }) => ids.includes(candidate.id);

  it("takes hidden videos out of a mix", () => {
    const [kept] = visibleHomeMixes([mix("a", 6)], hiding("a0"));
    expect(kept?.videos.map((v) => v.id)).toEqual(["a1", "a2", "a3", "a4", "a5"]);
  });

  it("drops a mix whose seed is hidden, or that falls below five videos", () => {
    expect(visibleHomeMixes([mix("a", 6)], hiding("a"))).toEqual([]);
    expect(visibleHomeMixes([mix("a", 5)], hiding("a0"))).toEqual([]);
  });
});

describe("useHomeChips top-bar refresh", () => {
  let root: Root | null = null;
  let latest: ReturnType<typeof useHomeChips>;

  function Probe() {
    latest = useHomeChips(true);
    return null;
  }

  const render = async () => {
    root = createRoot(document.createElement("div"));
    await act(async () => {
      root?.render(createElement(Probe));
    });
    await act(async () => {
      await Promise.resolve();
    });
  };

  beforeEach(() => {
    api.getHomeChips.mockResolvedValue({
      hasMixes: true,
      hasWatched: true,
      empty: [],
      serverChips: [{ label: "Music", params: "EgZtdXNpYw%3D%3D" }],
    });
    api.getHomeChipFeed.mockResolvedValue({ cards: [], mixes: [], failed: false });
    api.onHomeFeedChanged.mockResolvedValue(() => {});
  });

  afterEach(async () => {
    await act(async () => {
      root?.unmount();
    });
    root = null;
    vi.clearAllMocks();
  });

  it("reloads the chosen chip from the server on a refresh-remount", async () => {
    await render();
    expect(latest.selected).toBe(ALL_CHIP);
    expect(api.getHomeChipFeed).not.toHaveBeenCalled();
    const musicKey = serverChipKey("Music");
    await act(async () => {
      latest.select(musicKey);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(api.getHomeChipFeed).toHaveBeenCalledWith(musicKey, false);
    await act(async () => {
      root?.unmount();
    });
    root = null;
    // The top-bar refresh remounts Home.
    useUiStore.setState((state) => ({ pageRefreshNonce: state.pageRefreshNonce + 1 }));
    await render();
    expect(latest.selected).toBe(musicKey);
    expect(api.getHomeChipFeed).toHaveBeenLastCalledWith(musicKey, true);
  });
});
