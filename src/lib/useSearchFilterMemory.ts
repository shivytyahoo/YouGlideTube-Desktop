import { useCallback, useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";
import {
  availableWith,
  DEFAULT_SEARCH_FILTER_STATE,
  type SearchFilterState,
} from "./searchFilterState";
import type { UseCombinedSearchReturn } from "./useCombinedSearch";
import { useShortsEnabled } from "./useShortsContent";
import { useMusicEnabled } from "./useMusicContent";
import { useSearchHistoryStore } from "../store/useSearchHistoryStore";

export function currentFilterState(search: UseCombinedSearchReturn): SearchFilterState {
  return { category: search.filterType, sortBy: search.sortBy, filters: search.filters };
}

/**
 * The filters a query opens with: the ones its navigation carried, else
 * the ones its history entry remembers, else the defaults. Never the
 * previous query's filters.
 */
export function restoredFilterState(
  carried: SearchFilterState | undefined,
  remembered: SearchFilterState | undefined,
): SearchFilterState {
  return carried ?? remembered ?? DEFAULT_SEARCH_FILTER_STATE;
}

/**
 * Ties the page's filters to the search history: each query opens with
 * its own remembered filters (or the defaults), and only an explicit
 * filter change is remembered on its entry. Restoring never writes, so
 * a refresh or a query change cannot overwrite another search's filters.
 * Returns the change handler for the filter controls.
 */
export function useSearchFilterMemory(search: UseCombinedSearchReturn, query: string) {
  const location = useLocation();
  const shortsEnabled = useShortsEnabled();
  const musicEnabled = useMusicEnabled();
  const rememberFilters = useSearchHistoryStore((state) => state.rememberFilters);
  const filtersOf = useSearchHistoryStore((state) => state.filtersOf);
  const { applyFilterState } = search;
  const latest = useRef(currentFilterState(search));
  latest.current = currentFilterState(search);
  const appliedForRef = useRef<string | null>(null);

  useEffect(() => {
    const appliedFor = `${location.key}:${query}`;
    if (appliedForRef.current === appliedFor) return;
    appliedForRef.current = appliedFor;
    const carried = (location.state as { searchFilters?: SearchFilterState } | null)?.searchFilters;
    applyFilterState(
      availableWith(restoredFilterState(carried, filtersOf(query)), shortsEnabled, musicEnabled),
    );
    // Once per navigation/query: a later change of the switches is handled below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key, query]);

  useEffect(() => {
    const available = availableWith(latest.current, shortsEnabled, musicEnabled);
    if (available !== latest.current) applyFilterState(available);
  }, [shortsEnabled, musicEnabled, applyFilterState]);

  return useCallback(
    (next: SearchFilterState) => {
      applyFilterState(next);
      rememberFilters(query, next);
    },
    [applyFilterState, rememberFilters, query],
  );
}
