// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { restoredFilterState, useSearchFilterMemory } from "./useSearchFilterMemory";
import { DEFAULT_SEARCH_FILTER_STATE, type SearchFilterState } from "./searchFilterState";
import { useSearchHistoryStore } from "../store/useSearchHistoryStore";
import type { UseCombinedSearchReturn } from "./useCombinedSearch";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const videos: SearchFilterState = {
  category: "videos",
  sortBy: "views",
  filters: { uploadDate: "week", duration: "any", features: [], watchState: "any" },
};

describe("restoredFilterState", () => {
  it("prefers carried, then remembered, then defaults", () => {
    expect(restoredFilterState(videos, DEFAULT_SEARCH_FILTER_STATE)).toBe(videos);
    expect(restoredFilterState(undefined, videos)).toBe(videos);
    expect(restoredFilterState(undefined, undefined)).toBe(DEFAULT_SEARCH_FILTER_STATE);
  });
});

describe("useSearchFilterMemory", () => {
  it("restores each query's own filters and never writes on restore", async () => {
    useSearchHistoryStore.setState({
      entries: [
        { query: "cats", at: 2, scope: "video", filters: videos },
        { query: "dogs", at: 1, scope: "video" },
      ],
    });
    const applied: SearchFilterState[] = [];
    const search = {
      filterType: "all",
      sortBy: "relevance",
      filters: DEFAULT_SEARCH_FILTER_STATE.filters,
      applyFilterState: (state: SearchFilterState) => applied.push(state),
    } as unknown as UseCombinedSearchReturn;
    let change: ((next: SearchFilterState) => void) | null = null;
    function Probe({ query }: { query: string }) {
      change = useSearchFilterMemory(search, query);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    const render = (query: string) =>
      act(async () =>
        root.render(createElement(MemoryRouter, null, createElement(Probe, { query }))),
      );
    await render("cats");
    expect(applied[applied.length - 1]).toEqual(videos);
    // A new query with no remembered filters opens on defaults, not cats'.
    await render("dogs");
    expect(applied[applied.length - 1]).toEqual(DEFAULT_SEARCH_FILTER_STATE);
    // Restoring wrote nothing to either entry.
    expect(useSearchHistoryStore.getState().filtersOf("cats")).toEqual(videos);
    expect(useSearchHistoryStore.getState().filtersOf("dogs")).toBeUndefined();
    // An explicit change is remembered on the current query only.
    await act(async () => change?.(videos));
    expect(useSearchHistoryStore.getState().filtersOf("dogs")).toEqual(videos);
    await act(async () => root.unmount());
  });
});
