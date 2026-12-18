import { useEffect, useMemo, useState } from "react";
import { useAppSettingsStore } from "../store/useAppSettingsStore";
import { shortItemToSummary } from "./shortsQueue";
import { fetchFeedShorts, visibleFetchedShorts } from "./useShortsFeed";
import { loadFinishedShortIds } from "./useWatchedFilter";
import { useAiFilterEnabled } from "./useAiFilter";
import { useUiStore } from "../store/useUiStore";
import type { ShortVideoSummary } from "../types/video";

const SHELF_SIZE = 15;
const CACHE_MS = 5 * 60 * 1000;

let cached: { at: number; request: Promise<ShortVideoSummary[]> } | null = null;

/** Coming back to Home reuses the shelf for a while rather than asking for a new feed each time. */
function loadShelf(): Promise<ShortVideoSummary[]> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.request;
  const request = fetchFeedShorts().then((feed) => feed.items.map(shortItemToSummary));
  const entry = { at: Date.now(), request };
  cached = entry;
  request.catch(() => {
    if (cached === entry) cached = null;
  });
  return request;
}

// The top-bar refresh remounts the page; this module-level nonce survives
// it, so a refresh-remount drops the shelf cache like the page's own
// refresh button does.
let lastRefreshNonceSeen = 0;

/** The Shorts on Home. It only adds to the page, so a failed load shows nothing. */

export function useHomeShortsShelf(enabled: boolean, refreshNonce = 0): ShortVideoSummary[] {
  const [shorts, setShorts] = useState<ShortVideoSummary[]>([]);
  // Every switch reads as on until settings load, which would fetch a shelf that was turned off.
  const settingsLoaded = useAppSettingsStore((s) => s.loaded);
  const wanted = enabled && settingsLoaded;

  useEffect(() => {
    const pageRefreshNonce = useUiStore.getState().pageRefreshNonce;
    if (pageRefreshNonce !== lastRefreshNonceSeen) {
      lastRefreshNonceSeen = pageRefreshNonce;
      cached = null;
    }
    if (!wanted) {
      setShorts([]);
      return;
    }
    let cancelled = false;
    void Promise.all([loadShelf(), loadFinishedShortIds()])
      .then(([loaded, finished]) => {
        if (!cancelled) setShorts(visibleFetchedShorts(loaded, finished));
      })
      .catch((error) => console.warn("Failed to load the Home Shorts shelf", error));
    return () => {
      cancelled = true;
    };
  }, [wanted, refreshNonce]);

  const aiFilterEnabled = useAiFilterEnabled();
  // A Short the reel itself disclosed as AI leaves the shelf while the
  // AI Filter is on; unknown Shorts stay, as everywhere else.
  return useMemo(
    () =>
      (aiFilterEnabled ? shorts.filter((short) => !short.isAiDisclosed) : shorts).slice(
        0,
        SHELF_SIZE,
      ),
    [shorts, aiFilterEnabled],
  );
}

export const forgetHomeShortsShelf = () => {
  cached = null;
};
