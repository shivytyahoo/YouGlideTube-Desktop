import { useEffect, useState } from "react";
import { getVideoDetails } from "./api/youtube";
import { usePlayerStore } from "../store/usePlayerStore";
import { useUiStore } from "../store/useUiStore";
import { downloadRecordToVideoDetails } from "./useDownloads";
import type { DownloadRecord } from "./api/downloads";
import type { VideoDetails } from "../types/video";

const pending = new Map<string, Promise<VideoDetails>>();

// The top-bar refresh remounts the watch page, which destroys this hook: a
// ref cannot tell a refresh-remount from a plain visit. This module-level
// nonce survives the remount, so a mount right after a refresh refetches
// the details instead of serving the page cache — while the player, which
// lives outside the remounted route, keeps playing.
let lastRefreshNonceSeen = 0;

function requestDetails(videoId: string) {
  const existing = pending.get(videoId);
  if (existing) return existing;
  const request = getVideoDetails(videoId).finally(() => {
    if (pending.get(videoId) === request) pending.delete(videoId);
  });
  pending.set(videoId, request);
  return request;
}

/** A saved video's details come from its library row, so the page and the player
 *  get the description and chapters without the network. */
export function useWatchVideoDetails(
  videoId: string | undefined,
  enabled: boolean,
  retryNonce: number,
  offlineRecord?: DownloadRecord,
) {
  const [result, setResult] = useState<VideoDetails | null>(null);

  useEffect(() => {
    if (videoId && offlineRecord) {
      const details = downloadRecordToVideoDetails(offlineRecord);
      setResult(details);
      usePlayerStore.getState().setWatchPageCache(videoId, { videoDetails: details });
      return;
    }
    const cache = usePlayerStore.getState().watchPageCache;
    const cached = cache && cache.videoId === videoId ? cache.videoDetails : null;
    // A refresh-remount refetches: the cached details stay on screen while
    // the fresh ones load, so nothing flashes. Read once here: the remount
    // destroys this hook, so a subscription would never see the change.
    const refreshNonce = useUiStore.getState().pageRefreshNonce;
    const isRefreshRemount = refreshNonce !== lastRefreshNonceSeen;
    lastRefreshNonceSeen = refreshNonce;
    setResult(cached ?? null);
    if (!videoId || !enabled || (cached && !isRefreshRemount)) return;
    let cancelled = false;
    void requestDetails(videoId).then((details) => {
      if (cancelled) return;
      setResult(details);
      usePlayerStore.getState().setWatchPageCache(videoId, { videoDetails: details });
    }).catch(() => {
      // Optional metadata cannot clear the queue or tear down working playback.
    });
    return () => { cancelled = true; };
  }, [videoId, enabled, retryNonce, offlineRecord]);

  return result?.id === videoId ? result : null;
}
