import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { getExploreDestination, getExploreGrid, getExplorePage } from './api/youtube';
import { useBoolPref, usePreference } from './usePreference';
import { videosWithShorts } from './useShortsContent';
import { useUiStore } from '../store/useUiStore';
import { SETTINGS } from './settings/schema';
import { normalizeBackendError } from './api/errors';
import type { StringKey } from './i18n/index';
import type {
  ExploreDestinationId,
  ExplorePage,
  ExploreShelf,
  ExploreTab,
  ExploreTarget,
  VideoSummary,
} from '../types/video';

/** The destination a link to Explore asks for (`/explore?d=gaming`), if it is one. */
export function exploreDestinationFrom(value: string | null): ExploreDestinationId | undefined {
  return EXPLORE_DESTINATIONS.find((destination) => destination.id === value)?.id;
}

export const EXPLORE_DESTINATIONS: { id: ExploreDestinationId; labelKey: StringKey }[] = [
  { id: 'live', labelKey: 'explore_category_live' },
  { id: 'gaming', labelKey: 'explore_category_gaming' },
  { id: 'music', labelKey: 'explore_category_music' },
  { id: 'news', labelKey: 'explore_category_news' },
  { id: 'sports', labelKey: 'explore_category_sports' },
  { id: 'learning', labelKey: 'explore_category_learning' },
  { id: 'fashion', labelKey: 'explore_category_fashion' },
];

const CACHE_TTL_MS = 10 * 60 * 1000;

/** Explore's shelves, each without its Shorts and none left empty when Shorts are hidden. */
export function shelvesWithShorts(shelves: ExploreShelf[], shortsEnabled: boolean): ExploreShelf[] {
  if (shortsEnabled) return shelves;
  return shelves
    .map((shelf) => ({ ...shelf, videos: videosWithShorts(shelf.videos, false) }))
    .filter((shelf) => shelf.videos.length > 0);
}

/** What a failed Explore load says: being limited is nothing a refresh can fix, so it reads apart. */
export function exploreErrorKey(error: unknown): StringKey {
  return normalizeBackendError(error).kind === 'rateLimited' ? 'explore_rate_limited' : 'explore_load_error';
}

/** A shelf opened in full: its grid so far, and the token for more. */
export interface ExploreSeeAll {
  title: string;
  target: ExploreTarget;
  videos: VideoSummary[];
  continuation: string | null;
  loading: boolean;
  /** The last grid load failed; the videos shown stay, and Retry asks again. */
  error: boolean;
}

/** Append a grid page without repeating a video already shown. */
export function appendExploreVideos(current: VideoSummary[], next: VideoSummary[]): VideoSummary[] {
  const seen = new Set(current.map((video) => video.id));
  return [...current, ...next.filter((video) => !seen.has(video.id))];
}

const pageCache = new Map<string, { page: ExplorePage; at: number }>();

// The last destination/tab/See-all, so a refresh-remount or a sidebar
// re-tap (which links to plain /explore) lands where the viewer was
// instead of resetting to Live. The URL params are the source of truth
// while mounted; this only fills them in when they are absent.
let rememberedDestination: ExploreDestinationId = 'live';
let rememberedTabTitle: string | null = null;
let rememberedSeeAll: { key: string; seeAll: ExploreSeeAll } | null = null;

// The top-bar refresh remounts the page, which destroys this hook: a ref
// cannot tell a refresh-remount from a plain visit. This module-level nonce
// survives the remount, so a mount right after a refresh drops the
// ten-minute page cache and fetches again.
let lastRefreshNonceSeen = 0;

/**
 * Explore's destinations, as the Android app shows them: a destination's shelves, its category
 * tabs (News has several), and a shelf's full grid behind "See all", paged on demand.
 * Destination and tab live in the URL (`?d=`, `?t=`), so refresh, Back and
 * links to a destination all land on the same Explore.
 */
export function useExplore() {
  const [searchParams, setSearchParams] = useSearchParams();
  const destination = exploreDestinationFrom(searchParams.get('d')) ?? rememberedDestination;
  const tabTitle = searchParams.get('t') ?? rememberedTabTitle;
  const [tab, setTab] = useState<ExploreTab | null>(null);
  const [page, setPage] = useState<ExplorePage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<StringKey | null>(null);
  const [region, setRegionPref] = usePreference(SETTINGS.TRENDING_REGION, 'US');
  const [showRegionPicker] = useBoolPref(SETTINGS.SHOW_REGION_PICKER_IN_EXPLORE, true);
  const key = `${destination}:${tabTitle ?? ''}:${region}`;
  const [seeAll, setSeeAll] = useState<ExploreSeeAll | null>(() =>
    rememberedSeeAll && rememberedSeeAll.key === key
      ? { ...rememberedSeeAll.seeAll, loading: false, error: false }
      : null,
  );
  const [nonce, setNonce] = useState(0);
  const requestRef = useRef(0);
  const seeAllRef = useRef(seeAll);
  seeAllRef.current = seeAll;
  const gridRequestRef = useRef(0);

  // Keep the URL carrying the destination/tab, so refresh, Back and
  // shared links land on the same Explore the viewer is looking at.
  useEffect(() => {
    rememberedDestination = destination;
    rememberedTabTitle = tabTitle;
    if (!searchParams.get('d') && destination !== 'live') {
      setSearchParams(
        (params) => {
          params.set('d', destination);
          if (tabTitle) params.set('t', tabTitle);
          return params;
        },
        { replace: true },
      );
    }
  }, [destination, tabTitle, searchParams, setSearchParams]);

  useEffect(() => {
    rememberedSeeAll = seeAll ? { key, seeAll } : null;
  }, [seeAll, key]);

  // Resolve the tab named in the URL against the page's tabs; a stale
  // title (another destination's tab) falls back to the destination page.
  useEffect(() => {
    if (!tabTitle) {
      if (tab) setTab(null);
      return;
    }
    if (tab?.title === tabTitle) return;
    const found = page?.tabs.find((candidate) => candidate.title === tabTitle);
    if (found) setTab(found);
    else if (page && !loading) {
      rememberedTabTitle = null;
      setSearchParams(
        (params) => {
          params.delete('t');
          return params;
        },
        { replace: true },
      );
    }
  }, [tabTitle, tab, page, loading, setSearchParams]);

  const loadGrid = useCallback(
    (target: ExploreTarget, continuation: string | null) => {
      const request = ++gridRequestRef.current;
      setSeeAll((current) => (current ? { ...current, loading: true, error: false } : current));
      getExploreGrid(continuation ? null : target, continuation, region)
        .then((grid) => {
          if (request !== gridRequestRef.current) return;
          setSeeAll((current) =>
            current && current.target === target
              ? {
                  ...current,
                  videos: continuation
                    ? appendExploreVideos(current.videos, grid.videos)
                    : appendExploreVideos([], grid.videos),
                  continuation: grid.continuation ?? null,
                  loading: false,
                  error: false,
                }
              : current,
          );
        })
        .catch((err) => {
          if (request !== gridRequestRef.current) return;
          console.warn('Failed to load an Explore grid', err);
          setSeeAll((current) =>
            current && current.target === target
              ? { ...current, loading: false, error: true }
              : current,
          );
        });
    },
    [region],
  );

  const cacheKey = `${destination}:${tab?.target.params ?? ''}:${region}`;
  useEffect(() => {
    // A refresh-remount fetches again like the page's own refresh button; a
    // plain visit serves the ten-minute cache. Read once here: the remount
    // destroys this hook, so a subscription would never see the change.
    const refreshNonce = useUiStore.getState().pageRefreshNonce;
    const isRefreshRemount = refreshNonce !== lastRefreshNonceSeen;
    lastRefreshNonceSeen = refreshNonce;
    if (isRefreshRemount) {
      pageCache.delete(cacheKey);
      // A See-all restored across the remount reloads too.
      const restored = seeAllRef.current;
      if (restored) loadGrid(restored.target, null);
    }
    const cached = pageCache.get(cacheKey);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) {
      setPage(cached.page);
      setError(cached.page.shelves.length === 0 ? 'explore_empty_category' : null);
      setLoading(false);
      return;
    }
    const request = ++requestRef.current;
    setLoading(true);
    setError(null);
    (tab ? getExplorePage(tab.target, region) : getExploreDestination(destination, region))
      .then((next) => {
        if (request !== requestRef.current) return;
        pageCache.set(cacheKey, { page: next, at: Date.now() });
        setPage(next);
        setError(next.shelves.length === 0 ? 'explore_empty_category' : null);
      })
      .catch((err) => {
        if (request !== requestRef.current) return;
        console.warn('Failed to load Explore', err);
        setPage(null);
        setError(exploreErrorKey(err));
      })
      .finally(() => {
        if (request === requestRef.current) setLoading(false);
      });
  }, [cacheKey, destination, tab, region, nonce, loadGrid]);

  const openSeeAll = useCallback(
    (shelf: ExploreShelf) => {
      if (!shelf.more) return;
      setSeeAll({
        title: shelf.title,
        target: shelf.more,
        videos: shelf.videos,
        continuation: null,
        loading: true,
        error: false,
      });
      loadGrid(shelf.more, null);
    },
    [loadGrid],
  );

  const loadMoreSeeAll = useCallback(() => {
    if (seeAll && seeAll.continuation && !seeAll.loading && !seeAll.error) {
      loadGrid(seeAll.target, seeAll.continuation);
    }
  }, [seeAll, loadGrid]);

  /** Retry the grid load that failed, from the same place it failed. */
  const retrySeeAll = useCallback(() => {
    const current = seeAllRef.current;
    if (current && !current.loading) loadGrid(current.target, current.continuation);
  }, [loadGrid]);

  const selectDestination = useCallback(
    (id: ExploreDestinationId) => {
      rememberedDestination = id;
      rememberedTabTitle = null;
      setTab(null);
      setSeeAll(null);
      setSearchParams(
        (params) => {
          params.set('d', id);
          params.delete('t');
          return params;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const selectTab = useCallback(
    (next: ExploreTab) => {
      setSeeAll(null);
      const clearing = next.selected || tabTitle === next.title;
      rememberedTabTitle = clearing ? null : next.title;
      if (clearing) setTab(null);
      setSearchParams(
        (params) => {
          if (clearing) params.delete('t');
          else params.set('t', next.title);
          return params;
        },
        { replace: true },
      );
    },
    [setSearchParams, tabTitle],
  );

  // A new region is a new Explore: the open See-all's continuation belongs
  // to the old region, so it closes instead of paging it.
  const setRegion = useCallback(
    (next: string) => {
      setSeeAll(null);
      setRegionPref(next);
    },
    [setRegionPref],
  );

  const refresh = useCallback(() => {
    pageCache.delete(cacheKey);
    setNonce((value) => value + 1);
    const current = seeAllRef.current;
    if (current) loadGrid(current.target, null);
  }, [cacheKey, loadGrid]);

  return {
    destination,
    selectDestination,
    activeTabTitle: tab?.title ?? page?.tabs.find((t) => t.selected)?.title ?? null,
    selectTab,
    region,
    setRegion,
    showRegionPicker,
    page,
    loading,
    error,
    seeAll,
    openSeeAll,
    closeSeeAll: () => setSeeAll(null),
    loadMoreSeeAll,
    retrySeeAll,
    refresh,
  };
}
