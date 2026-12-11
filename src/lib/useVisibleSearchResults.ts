import { useMemo } from 'react';
import { pairCreator, withWatchState, withoutAiDisclosed, withoutHidden, withoutShorts } from './searchResults';
import { VIDEO_FILTER_CATEGORIES } from './searchFilterState';
import { useAiDisclosedIds } from './useAiFilter';
import { useShortsEnabled } from './useShortsContent';
import { useWatchedVideoIds } from './useWatchedFilter';
import { useFeedActionsStore } from '../store/useFeedActionsStore';
import { useMusicHiddenFilter } from '../store/useMusicActionsStore';
import type { UseCombinedSearchReturn } from './useCombinedSearch';

/**
 * The results this profile may see: without dismissed videos, blocked channels, AI music, hidden
 * songs, and Shorts when they're off, narrowed by the watched filter, with the matched creator paired up.
 */
export function useVisibleSearchResults(search: UseCombinedSearchReturn) {
  const dismissedVideoIds = useFeedActionsStore((s) => s.dismissedVideoIds);
  const blockedChannelIds = useFeedActionsStore((s) => s.blockedChannelIds);
  const shortsEnabled = useShortsEnabled();
  const watchFilterApplies = VIDEO_FILTER_CATEGORIES.has(search.filterType);
  const watchState = watchFilterApplies ? search.filters.watchState : 'any';
  const watchedIds = useWatchedVideoIds(watchState !== 'any');
  const isHiddenSong = useMusicHiddenFilter();
  const videoIds = useMemo(() => {
    const ids = new Set<string>();
    const add = (id?: string | null) => {
      if (id) ids.add(id);
    };
    for (const video of search.results.videos) add(video.id);
    for (const video of search.results.live) add(video.id);
    for (const short of search.results.shorts) add(short.id);
    for (const shelf of search.results.shelves) for (const video of shelf.videos) add(video.id);
    if (search.results.topResult?.kind === "video") add(search.results.topResult.item.id);
    return [...ids];
  }, [search.results]);
  // The first-paint hold stays off here: SearchResults shows its "no
  // results" state for an empty list, so withholding while the check runs
  // would flash that instead. The background check still removes proven AI
  // videos live. `aiPending` is exposed for the search page to gate on once
  // it can keep its skeletons up while a check is outstanding.
  const { disclosed: aiDisclosed, pending: aiPending } = useAiDisclosedIds(
    videoIds,
    !search.isLoading,
    { gateFirstPaint: false },
  );

  return useMemo(() => {
    const visible = withoutHidden(search.results, { videoIds: dismissedVideoIds, channelIds: blockedChannelIds });
    const allowed = shortsEnabled ? visible : withoutShorts(visible);
    const aiFiltered = withoutAiDisclosed(allowed, aiDisclosed);
    const { creator, results } = pairCreator(withWatchState(aiFiltered, watchState, watchedIds));
    return {
      creator,
      results: { ...results, songs: results.songs.filter((song) => !isHiddenSong(song)) },
      aiPending,
    };
  }, [search.results, dismissedVideoIds, blockedChannelIds, shortsEnabled, watchState, watchedIds, isHiddenSong, aiDisclosed, aiPending]);
}

export type VisibleSearchResults = ReturnType<typeof useVisibleSearchResults>;
