import { useCallback, useEffect, useRef, useState } from "react";
import { getMoreRelatedVideos, getRelatedVideos } from "./api/youtube";
import { appendRelated } from "./relatedLane";
import { usePlayerStore } from "../store/usePlayerStore";
import { useUiStore } from "../store/useUiStore";
import type { RelatedContentItem } from "../types/video";

// The top-bar refresh remounts the watch page, which destroys this hook: a
// ref cannot tell a refresh-remount from a plain visit. This module-level
// nonce survives the remount, so a mount right after a refresh refetches
// Up Next instead of serving the page cache.
let lastRefreshNonceSeen = 0;

export interface RelatedLane {
  items: RelatedContentItem[];
  loading: boolean;
  hasMore: boolean;
  loadingMore: boolean;
  loadMore: () => void;
}

/**
 * The watch page's related lane for `videoId`. It is fetched only once `fetchEnabled` (after
 * playback has started, so it never competes with the first media buffer); `shown` holds the
 * skeleton up until then. Pages beyond the first load on `loadMore`.
 */
export function useRelatedLane(videoId: string | undefined, shown: boolean, fetchEnabled: boolean, retryNonce: number): RelatedLane {
  const [items, setItems] = useState<RelatedContentItem[]>([]);
  const [continuation, setContinuation] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadingMoreRef = useRef(false);
  const videoRef = useRef(videoId);

  useEffect(() => {
    videoRef.current = videoId;
    const cache = usePlayerStore.getState().watchPageCache;
    const cached = cache?.videoId === videoId ? cache : null;
    setItems(cached?.relatedVideos ?? []);
    setContinuation(cached?.relatedContinuation ?? null);
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setLoading(shown && !cached?.relatedVideos?.length);
  }, [videoId, shown]);

  useEffect(() => {
    if (!videoId || !shown || !fetchEnabled) return;
    const cache = usePlayerStore.getState().watchPageCache;
    // A refresh-remount refetches: the cached lane stays on screen while
    // the fresh one loads, so nothing flashes. Read once here: the remount
    // destroys this hook, so a subscription would never see the change.
    const refreshNonce = useUiStore.getState().pageRefreshNonce;
    const isRefreshRemount = refreshNonce !== lastRefreshNonceSeen;
    lastRefreshNonceSeen = refreshNonce;
    if (cache?.videoId === videoId && cache.relatedVideos.length > 0 && !isRefreshRemount) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    getRelatedVideos(videoId)
      .then((page) => {
        if (cancelled) return;
        setItems(page.items);
        setContinuation(page.continuation ?? null);
        usePlayerStore.getState().setWatchPageCache(videoId, {
          relatedVideos: page.items,
          relatedContinuation: page.continuation ?? null,
        });
      })
      .catch((error) => {
        if (cancelled) return;
        console.warn("Failed to load related content", error);
        setItems([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [videoId, shown, fetchEnabled, retryNonce]);

  const loadMore = useCallback(() => {
    // The sentinel and the button can ask in the same tick; the ref makes
    // the append single-flight before the state update lands.
    if (!videoId || !continuation || loadingMoreRef.current) return;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    getMoreRelatedVideos(continuation)
      .then((page) => {
        if (videoRef.current !== videoId) return;
        setItems((previous) => {
          const next = appendRelated(previous, page.items);
          usePlayerStore.getState().setWatchPageCache(videoId, {
            relatedVideos: next,
            relatedContinuation: page.continuation ?? null,
          });
          return next;
        });
        setContinuation(page.continuation ?? null);
      })
      .catch((error) => console.warn("Failed to load more related content", error))
      .finally(() => {
        loadingMoreRef.current = false;
        if (videoRef.current === videoId) setLoadingMore(false);
      });
  }, [videoId, continuation]);

  return { items, loading, hasMore: Boolean(continuation), loadingMore, loadMore };
}
