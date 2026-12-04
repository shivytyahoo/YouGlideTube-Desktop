import { beforeEach, describe, expect, it } from "vitest";
import { SETTINGS } from "./settings/schema";
import { visibleFetchedShorts } from "./useShortsFeed";
import { useAppSettingsStore } from "../store/useAppSettingsStore";
import { useFeedActionsStore } from "../store/useFeedActionsStore";
import type { ShortItem } from "../types/shorts";

const short = (id: string) => ({ id, channelId: null }) as unknown as ShortItem;
const setHideWatched = (value: string) =>
  useAppSettingsStore.setState((state) => ({
    values: { ...state.values, [SETTINGS.HIDE_WATCHED_SHORTS]: value },
  }));

describe("visibleFetchedShorts", () => {
  beforeEach(() => {
    useFeedActionsStore.setState({ watchedVideoIds: new Set(["marked"]), dismissedVideoIds: new Set(["dismissed"]) });
  });

  it("leaves out watched and finished Shorts while the switch is on", () => {
    setHideWatched("true");
    const items = [short("marked"), short("finished"), short("fresh")];
    expect(visibleFetchedShorts(items, new Set(["finished"])).map((item) => item.id)).toEqual(["fresh"]);
  });

  it("keeps them with the switch off, but never what the viewer dismissed", () => {
    setHideWatched("false");
    const items = [short("marked"), short("finished"), short("dismissed")];
    expect(visibleFetchedShorts(items, new Set(["finished"])).map((item) => item.id)).toEqual(["marked", "finished"]);
  });

  it("leaves out AI-disclosed Shorts while the AI Filter is on", () => {
    useAppSettingsStore.setState((state) => ({
      values: { ...state.values, [SETTINGS.AI_FILTER]: "true" },
    }));
    const items = [
      { ...short("ai-short"), isAiDisclosed: true },
      { ...short("plain-short"), isAiDisclosed: false },
      short("unchecked"),
    ];
    expect(visibleFetchedShorts(items).map((item) => item.id)).toEqual(["plain-short", "unchecked"]);
  });

  it("keeps AI-disclosed Shorts while the AI Filter is off", () => {
    useAppSettingsStore.setState((state) => ({
      values: { ...state.values, [SETTINGS.AI_FILTER]: "false" },
    }));
    const items = [{ ...short("ai-short"), isAiDisclosed: true }, short("plain-short")];
    expect(visibleFetchedShorts(items).map((item) => item.id)).toEqual(["ai-short", "plain-short"]);
  });

  it("keeps auto-dubbed Shorts while the AI Filter is on: auto-dubbed is not AI", () => {
    useAppSettingsStore.setState((state) => ({
      values: { ...state.values, [SETTINGS.AI_FILTER]: "true" },
    }));
    const items = [
      { ...short("dubbed-short"), isAiDisclosed: false, isAutoDubbedDisclosed: true },
      { ...short("ai-short"), isAiDisclosed: true, isAutoDubbedDisclosed: false },
    ];
    expect(visibleFetchedShorts(items).map((item) => item.id)).toEqual(["dubbed-short"]);
  });
});
