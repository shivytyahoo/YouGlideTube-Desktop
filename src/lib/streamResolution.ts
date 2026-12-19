import { getStreamInfo } from "./api/youtube";
import { isLocalMediaId } from "./localMediaId";
import type { StreamInfo } from "../types/video";

/**
 * One resolver for every playback surface — the watch page, the Shorts pager and
 * the prefetch fired when a video is opened.
 *
 * Two things make playback start sooner. Asking for a video that is already
 * being resolved joins that request instead of opening a second client ladder,
 * so a prefetch on click is free to the player that follows it. And a resolved
 * result stays reusable for a few minutes, so returning to a video the user just
 * left plays immediately.
 */

/** Resolved stream URLs and the backend proxy sessions backing them stay valid
 * for hours. A short window still keeps a reused answer from carrying links that
 * a network change has since made googlevideo refuse. */
const STREAM_INFO_TTL_MS = 4 * 60_000;

/**
 * A handoff may carry a resolve far older than the reuse TTL: the sending
 * window was playing those exact links a moment ago, so they are proven live.
 * Without this, minimizing after four minutes of watching re-walked the whole
 * client ladder in the pop-out before its first frame.
 */
export const HANDOFF_STREAM_MAX_AGE_MS = 2 * 60 * 60_000;

/** Nothing beyond the handful of videos around the current one is reopened. */
const MAX_CACHED_STREAMS = 12;

/** Prefetches are speculative, so they must never crowd out the resolve the user
 * is actually waiting on. */
const MAX_CONCURRENT_PREFETCH = 2;

type CacheEntry = { info: StreamInfo; resolvedAt: number };

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<StreamInfo>>();

/** A forced method resolves its own clients, so its answer is cached apart
 * from the Auto one — a cached Auto response must never stand in for a
 * forced resolve, nor the reverse. */
function cacheKey(videoId: string, method: string): string {
  return method === "auto" ? videoId : `${method}:${videoId}`;
}

const prefetchQueue: string[] = [];
let activePrefetches = 0;

/** Battery saver stops speculative resolves; the player's own resolve is untouched. */
let prefetchEnabled = true;

/** Battery saver calls this with false; re-enabling only resumes new prefetches. */
export function setStreamPrefetchEnabled(enabled: boolean): void {
  prefetchEnabled = enabled;
  if (!enabled) prefetchQueue.length = 0;
}

function readCache(videoId: string, method = "auto"): StreamInfo | null {
  const key = cacheKey(videoId, method);
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.resolvedAt >= STREAM_INFO_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return entry.info;
}

function writeCache(videoId: string, method: string, info: StreamInfo, resolvedAt = Date.now()) {
  cache.set(cacheKey(videoId, method), { info, resolvedAt });
  for (const [key, entry] of cache) {
    if (Date.now() - entry.resolvedAt >= STREAM_INFO_TTL_MS) cache.delete(key);
  }
  while (cache.size > MAX_CACHED_STREAMS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** The underlying request, shared by every caller asking for the same video
 * under the same method. */
function requestStreamInfo(videoId: string, method = "auto"): Promise<StreamInfo> {
  const key = cacheKey(videoId, method);
  const existing = inFlight.get(key);
  if (existing) return existing;

  const request = getStreamInfo(videoId, false, method).then((info) => {
    writeCache(videoId, method, info);
    return info;
  });
  const tracked = request.finally(() => {
    if (inFlight.get(key) === tracked) inFlight.delete(key);
  });
  inFlight.set(key, tracked);
  return tracked;
}

export interface ResolveStreamOptions {
  /** Reject after this long. The request itself keeps running, so a late answer
   * still lands in the cache and a retry gets it for free. */
  timeoutMs?: number;
  /** Walk a fresh client ladder instead of reusing a cached response. */
  refresh?: boolean;
  /** The forced playback method; Auto (the default) walks the full ladder. */
  method?: string;
}

export function resolveStreamInfo(
  videoId: string,
  { timeoutMs, refresh = false, method = "auto" }: ResolveStreamOptions = {},
): Promise<StreamInfo> {
  if (refresh) invalidateStreamInfo(videoId);

  const cached = refresh ? null : readCache(videoId, method);
  if (cached) return Promise.resolve(cached);

  const request = refresh
    ? getStreamInfo(videoId, true, method).then((info) => {
        writeCache(videoId, method, info);
        return info;
      })
    : requestStreamInfo(videoId, method);
  if (!timeoutMs) return request;

  return Promise.race([
    request,
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("stream resolve timed out")), timeoutMs),
    ),
  ]);
}

function drainPrefetchQueue() {
  while (prefetchEnabled && activePrefetches < MAX_CONCURRENT_PREFETCH && prefetchQueue.length > 0) {
    const videoId = prefetchQueue.shift();
    if (!videoId || readCache(videoId) || inFlight.has(videoId)) continue;
    activePrefetches += 1;
    void requestStreamInfo(videoId)
      .catch(() => {
        // A speculative resolve that fails costs nothing — the surface that
        // actually needs the video will resolve it again and report the error.
      })
      .finally(() => {
        activePrefetches -= 1;
        drainPrefetchQueue();
      });
  }
}

/**
 * Starts resolving [videoId] ahead of the surface that will play it.
 *
 * Safe to call on every open: an id already cached or already in flight is
 * dropped, and the player's own resolve joins whatever this started rather than
 * paying for a second one.
 */
export function prefetchStreamInfo(videoId: string | null | undefined) {
  if (!prefetchEnabled) return;
  if (isLocalMediaId(videoId)) return;
  if (!videoId) return;
  if (readCache(videoId) || inFlight.has(videoId)) return;
  if (prefetchQueue.includes(videoId)) return;
  // Only the most recent intent is worth warming — an abandoned one would
  // compete for bandwidth with the video actually being opened.
  prefetchQueue.unshift(videoId);
  if (prefetchQueue.length > MAX_CONCURRENT_PREFETCH * 2) prefetchQueue.length = MAX_CONCURRENT_PREFETCH * 2;
  drainPrefetchQueue();
}

/** The cached resolve for [videoId], with the age needed to hand it to another
 * window without resetting its TTL. */
export function readStreamInfoEntry(
  videoId: string,
  maxAgeMs: number = STREAM_INFO_TTL_MS,
): CacheEntry | null {
  // A forced playback method caches under "<method>:<id>"; reading only the
  // bare Auto key made every forced-method handoff carry no stream, so the
  // pop-out re-walked the whole client ladder before its first frame.
  let newest: CacheEntry | null = null;
  for (const [key, entry] of cache) {
    if (key !== videoId && !key.endsWith(`:${videoId}`)) continue;
    if (Date.now() - entry.resolvedAt >= maxAgeMs) continue;
    if (!newest || entry.resolvedAt > newest.resolvedAt) newest = entry;
  }
  return newest;
}

/**
 * Adopts a resolve performed by another window. The pop-out player runs in its
 * own JS context with a cold cache, and re-resolving would walk the whole client
 * ladder again for a stream the main window already holds. The original
 * `resolvedAt` travels with it so an inherited entry expires on schedule instead
 * of being revived.
 */
export function primeStreamInfo(
  videoId: string,
  info: StreamInfo,
  resolvedAt: number,
  maxAgeMs: number = STREAM_INFO_TTL_MS,
) {
  if (!Number.isFinite(resolvedAt)) return;
  if (Date.now() - resolvedAt >= maxAgeMs) return;
  // An inherited resolve older than the reuse TTL was still playing in the
  // sending window, so it earns a fresh short window here instead of being
  // purged on arrival; a refusal still falls through to a fresh resolve.
  const effectiveResolvedAt = Math.max(resolvedAt, Date.now() - STREAM_INFO_TTL_MS + 60_000);
  writeCache(videoId, "auto", info, effectiveResolvedAt);
  // The receiving window may run a forced playback method and look the
  // stream up under that method's key; prime those too, or the handoff
  // stream is invisible to exactly the users who forced a method.
  for (const method of ["visionos", "ios_producer", "android_vr", "kids", "sabr", "tv"]) {
    writeCache(videoId, method, info, effectiveResolvedAt);
  }
}

/** Drops every cached resolve for [videoId], under every method: a fresh
 * ladder walk must not be answered by an entry another method left behind. */
export function invalidateStreamInfo(videoId: string) {
  for (const key of [...cache.keys()]) {
    if (key === videoId || key.endsWith(`:${videoId}`)) cache.delete(key);
  }
  for (const key of [...inFlight.keys()]) {
    if (key === videoId || key.endsWith(`:${videoId}`)) inFlight.delete(key);
  }
  for (let index = prefetchQueue.length - 1; index >= 0; index -= 1) {
    if (prefetchQueue[index] === videoId) prefetchQueue.splice(index, 1);
  }
}

export function clearStreamInfoCache() {
  cache.clear();
  inFlight.clear();
  prefetchQueue.length = 0;
}
