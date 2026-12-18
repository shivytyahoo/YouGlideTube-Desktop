import { useCallback, useEffect, useRef, useState } from "react";
import { useSubscriptionStore } from "../store/useSubscriptionStore";
import { cleanChannelId, useFeedActionsStore } from "../store/useFeedActionsStore";
import { getShortsFeed, loadMoreShorts, resetShortsFeed } from "./api/shorts";
import { getChannelTab } from "./api/youtube";
import { itemsOfLayout } from "./channelPage";
import { shortSummaryToItem } from "./shortsQueue";
import type { ShortsQueueSource } from "./shortsQueueSource";
import { SETTINGS } from "./settings/schema";
import { loadFinishedShortIds } from "./useWatchedFilter";
import { useAppSettingsStore } from "../store/useAppSettingsStore";
import { useUiStore } from "../store/useUiStore";
import type { ShortItem, ShortsFeed } from "../types/shorts";
import type { ShortVideoSummary } from "../types/video";


async function currentSubIds(): Promise<string[]> {
  const store = useSubscriptionStore.getState();
  if (store.subscriptions.length === 0) {
    await store.loadSubscriptions();
  }
  return useSubscriptionStore.getState().subscriptions.map((s) => s.id);
}

const inFlightFeeds = new Map<string, Promise<ShortsFeed>>();
export function fetchFeedShorts(seedId?: string): Promise<ShortsFeed> {
  const key = seedId ?? "__home__";
  const existing = inFlightFeeds.get(key);
  if (existing) return existing;
  const request = currentSubIds()
    .then((subs) => getShortsFeed(subs, seedId))
    .finally(() => inFlightFeeds.delete(key));
  inFlightFeeds.set(key, request);
  return request;
}

function defaultSeedShort(seedId: string): ShortItem {
  return {
    id: seedId,
    title: "Short",
    channelName: "",
    channelId: null,
    thumbnailUrl: `https://i.ytimg.com/vi/${seedId}/oar2.jpg`,
    channelAvatarUrl: null,
    viewCountText: null,
    likeCountText: null,
    commentCountText: null,
    publishedText: null,
    sequenceParams: null,
  };
}

function initialItems(seedItem: ShortItem | null, initialQueue?: ShortItem[] | null): ShortItem[] {
  const queued = initialQueue?.filter((item) => item.id) ?? [];
  if (!seedItem) return queued;
  if (queued.some((item) => item.id === seedItem.id)) return queued;
  return [seedItem, ...queued];
}

function mergeInitialItems(items: ShortItem[], initial: ShortItem[]): ShortItem[] {
  if (initial.length === 0) return items;
  const seen = new Set(initial.map((item) => item.id));
  const fresh = items.filter((item) => !seen.has(item.id));
  return [...initial, ...fresh];
}

const NOTHING_FINISHED: ReadonlySet<string> = new Set();

// The top-bar refresh remounts the page, which destroys this hook: a ref
// cannot tell a refresh-remount from a plain visit. This module-level nonce
// survives the remount, so a mount right after a refresh clears the
// backend's prefetch buffer and seen-set before fetching — without that
// reset the backend serves the same reel again.
let lastRefreshNonceSeen = 0;

export function visibleFetchedShorts<T extends Pick<ShortItem, "id"> & { channelId?: string | null; isAiDisclosed?: boolean }>(
  items: T[],
  finished: ReadonlySet<string> = NOTHING_FINISHED,
): T[] {
  const {
    dismissedVideoIds,
    blockedChannelIds,
    suppressedChannelIds,
    watchedVideoIds,
  } = useFeedActionsStore.getState();
  const hideWatched = useAppSettingsStore.getState().values[SETTINGS.HIDE_WATCHED_SHORTS] !== "false";
  const hideAiDisclosed = useAppSettingsStore.getState().values[SETTINGS.AI_FILTER] === "true";
  const suppressedCutoff = Date.now() - 14 * 24 * 60 * 60 * 1000;

  return items.filter((short) => {
    if (hideAiDisclosed && short.isAiDisclosed) return false;
    if (dismissedVideoIds.has(short.id)) return false;
    if (hideWatched && (watchedVideoIds.has(short.id) || finished.has(short.id))) return false;
    const channelId = cleanChannelId(short.channelId);
    if (!channelId) return true;
    return (
      !blockedChannelIds.has(channelId) &&
      (suppressedChannelIds.get(channelId) ?? 0) < suppressedCutoff
    );
  });
}

/**
 * What happens when an opened queue runs out. A shelf or a channel tab continues into the feed seeded
 * from the Short that was opened, so a swipe never dead-ends. Saved Shorts is a deliberate collection,
 * and trailing recommendations onto it would misrepresent it.
 */
export type ShortsQueueEnd = "feed" | "stop";

export function useShortsFeed(
  seedId?: string,
  initialSeedItem?: ShortItem | null,
  initialQueue?: ShortItem[] | null,
  queueEnd?: ShortsQueueEnd,
  queueSource?: ShortsQueueSource | null,
) {
  const [items, setItems] = useState<ShortItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);

  const continuationRef = useRef<string | null>(null);
  const inFlightRef = useRef(false);
  const seenIdsRef = useRef<Set<string>>(new Set());
  // The seen set only dedupes fresh pages; cap it so a long session cannot
  // grow it without bound (oldest ids leave first).
  const noteSeen = useCallback((ids: Iterable<string>) => {
    const seen = seenIdsRef.current;
    for (const id of ids) seen.add(id);
    while (seen.size > 300) {
      const oldest = seen.values().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }, []);
  const waitingToHandOverRef = useRef(false);
  /** The channel tab still to page through before the queue hands over to the feed. */
  const channelRef = useRef<{ channelId: string; pageToken: string | null } | null>(null);

  useEffect(() => {
    let cancelled = false;
    const seedFallback = initialSeedItem ?? (seedId ? defaultSeedShort(seedId) : null);
    const queuedItems = initialItems(seedFallback, initialQueue);
    setLoading(true);
    setError(null);
    seenIdsRef.current = new Set();
    noteSeen(queuedItems.map((item) => item.id));
    setItems(queuedItems);
    waitingToHandOverRef.current = false;
    channelRef.current =
      queueSource?.kind === "channel" && queueSource.pageToken
        ? { channelId: queueSource.channelId, pageToken: queueSource.pageToken }
        : null;
    if (queueEnd && queuedItems.length > 0) {
      continuationRef.current = null;
      waitingToHandOverRef.current = queueEnd === "feed";
      setLoading(false);
      return () => {
        cancelled = true;
      };
    }
    // A refresh-remount starts the reel fresh: clear the backend's
    // prefetch buffer and seen-set first, then fetch. Read once here:
    // the remount destroys this hook, so a subscription would never see
    // the change.
    const refreshNonce = useUiStore.getState().pageRefreshNonce;
    const isRefreshRemount = refreshNonce !== lastRefreshNonceSeen;
    lastRefreshNonceSeen = refreshNonce;
    const start = isRefreshRemount
      ? resetShortsFeed().catch(() => undefined)
      : Promise.resolve();
    void start.then(() => {
      if (cancelled) return;
      return Promise.all([fetchFeedShorts(seedId), loadFinishedShortIds()]);
    }).then((result) => {
      if (!result || cancelled) return;
      const [feed, finished] = result;
      const mergedItems = mergeInitialItems(visibleFetchedShorts(feed.items, finished), queuedItems);
      noteSeen(mergedItems.map((s) => s.id));
      setItems(mergedItems);
      continuationRef.current = feed.continuation;
    }).catch((e) => {
      console.error("[shorts] feed error:", e);
      if (!cancelled) {
        if (queuedItems.length > 0) {
          noteSeen(queuedItems.map((item) => item.id));
          setItems(queuedItems);
        }
        setError(String(e));
      }
    }).finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [seedId, initialSeedItem, initialQueue, queueEnd, queueSource, refreshNonce, noteSeen]);

  const loadMore = useCallback(async () => {
    if (queueEnd === "stop") return;
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    setLoadingMore(true);
    try {
      // A channel queue pages its own tab first; only once the tab is dry
      // does the swipe hand over to the algorithmic feed.
      const channel = channelRef.current;
      if (channel?.pageToken) {
        const [page, finished] = await Promise.all([
          getChannelTab(channel.channelId, null, channel.pageToken),
          loadFinishedShortIds(),
        ]);
        channelRef.current = page.nextPageToken
          ? { channelId: channel.channelId, pageToken: page.nextPageToken }
          : null;
        if (!channelRef.current) waitingToHandOverRef.current = true;
        const fresh = visibleFetchedShorts(
          itemsOfLayout<ShortVideoSummary>(page.items, "shorts").map(shortSummaryToItem),
          finished,
        ).filter((s) => !seenIdsRef.current.has(s.id));
        if (fresh.length) {
          noteSeen(fresh.map((s) => s.id));
          setItems((prev) => [...prev, ...fresh]);
        }
        return;
      }
      const [feed, finished] = await Promise.all([
        waitingToHandOverRef.current
          ? fetchFeedShorts(seedId)
          : currentSubIds().then((subs) => loadMoreShorts(subs, continuationRef.current)),
        loadFinishedShortIds(),
      ]);
      waitingToHandOverRef.current = false;
      continuationRef.current = feed.continuation;
      const fresh = visibleFetchedShorts(feed.items, finished).filter((s) => !seenIdsRef.current.has(s.id));
      if (fresh.length) {
        noteSeen(fresh.map((s) => s.id));
        setItems((prev) => [...prev, ...fresh]);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      inFlightRef.current = false;
      setLoadingMore(false);
    }
  }, [queueEnd, seedId, noteSeen]);

  /** Puts the opened Short's own chain right after it. Saved Shorts keeps its list as it is. */
  const moreLikeThis = useCallback(
    async (short: ShortItem) => {
      if (queueEnd === "stop") return;
      try {
        const [feed, finished] = await Promise.all([fetchFeedShorts(short.id), loadFinishedShortIds()]);
        const fresh = visibleFetchedShorts(feed.items, finished).filter((item) => !seenIdsRef.current.has(item.id));
        if (fresh.length === 0) return;
        noteSeen(fresh.map((item) => item.id));
        setItems((previous) => {
          const at = previous.findIndex((item) => item.id === short.id);
          return at < 0 ? [...previous, ...fresh] : [...previous.slice(0, at + 1), ...fresh, ...previous.slice(at + 1)];
        });
      } catch (e) {
        console.warn("[shorts] more like this failed", e);
      }
    },
    [queueEnd, noteSeen],
  );

  const trimHead = useCallback((count: number) => {
    if (count <= 0) return;
    setItems((prev) => prev.slice(count));
  }, []);

  /** Reloads the queue from the top, as an error retry does. */
  const retry = useCallback(() => {
    setRefreshNonce((value) => value + 1);
  }, []);

  return { items, loading, loadingMore, error, loadMore, moreLikeThis, trimHead, retry };
}
