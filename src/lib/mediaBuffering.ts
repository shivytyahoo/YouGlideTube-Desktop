/**
 * Buffering-spinner policy for the Watch player.
 *
 * `waiting` and `stalled` are hints about the fetch, not statements about
 * playback. `stalled` fires whenever no bytes have arrived for a few seconds,
 * which a comfortably buffered element does routinely, and a queued `waiting`
 * can still be delivered after the element has already resumed. Acting on
 * either one directly paints a spinner over a video that is playing normally,
 * and it stays there: the `playing` event that would clear it never fires,
 * because playback never actually stopped.
 *
 * The element's own `readyState` is the only signal that says whether the next
 * frame is decodable, so it decides whether playback is starved; the event only
 * decides when to look.
 *
 * Seeking is deliberately *not* treated as a reason to stay quiet. Seeking into
 * a range that has not been downloaded is exactly when the spinner has to
 * appear, and it is the slowest case on a cold connection. Buffering state left
 * over from before the seek is cleared by the `seeking` handler instead.
 */

/** `HTMLMediaElement.HAVE_FUTURE_DATA` — the next frame is decodable. */
const HAVE_FUTURE_DATA = 3;

/** Ignore sub-frame clock jitter when deciding that playback has recovered. */
const MIN_PROGRESS_SECONDS = 0.01;

export type MediaBufferingSnapshot = {
  paused: boolean;
  ended: boolean;
  readyState: number;
};

/** Whether a `waiting`/`stalled` hint describes real playback starvation. */
export function shouldEnterMediaBuffering({
  paused,
  ended,
  readyState,
}: MediaBufferingSnapshot): boolean {
  if (paused || ended) return false;
  return readyState < HAVE_FUTURE_DATA;
}

/**
 * Whether the clock has moved past where it stood when buffering began. The
 * element is decoding again even if no `playing` event was ever delivered.
 */
export function hasMediaPlaybackProgressed(
  bufferingStartedAt: number | null,
  currentTime: number,
): boolean {
  if (bufferingStartedAt === null) return false;
  if (!Number.isFinite(bufferingStartedAt) || !Number.isFinite(currentTime)) return false;
  return currentTime - bufferingStartedAt > MIN_PROGRESS_SECONDS;
}

/** `HTMLMediaElement.HAVE_METADATA` — the new source has answered. */
const HAVE_METADATA = 1;

/** How long a source swap may wait for the new source to answer. */
export const SOURCE_SWITCH_TIMEOUT_MS = 12_000;

/**
 * Whether a source swap has hung. A swap pauses the element until the new
 * source's metadata arrives, and a paused element never counts as buffering, so
 * the stall watchdog cannot see a source that never answers.
 */
export function hasSourceSwitchTimedOut(startedAt: number, now: number, readyState: number): boolean {
  return readyState < HAVE_METADATA && now - startedAt >= SOURCE_SWITCH_TIMEOUT_MS;
}

/** Mid-playback starvation that has lasted this long is a dead source, not a dip. */
export const PLAYBACK_STALL_RECOVERY_MS = 8_000;
/** Startup still gets a longer leash: manifest, init and first segments are sequential. */
export const STARTUP_STALL_RECOVERY_MS = 25_000;
/** A seek's own waiting is given this long before it counts as starvation. */
export const SEEK_STALL_GRACE_MS = 3_000;

export interface StallWatchdogSnapshot {
  /** Playback has produced a frame on this source. */
  started: boolean;
  /** How long the element has been waiting with nothing decodable ahead. */
  waitingMs: number | null;
  /** How long ago the viewer last seeked. */
  sinceSeekMs: number;
  bufferedAheadSeconds: number;
  readyState: number;
  /** The viewer wants playback; a deliberate pause is never a stall. */
  desiredPlaying: boolean;
  ended: boolean;
  /** A source swap already owns the element and has its own timeout. */
  sourceSwitching: boolean;
  /** How long since segment bytes last arrived; a slow 8K segment is not dead. */
  lastFragmentProgressMs?: number | null;
}

/**
 * Whether the stall watchdog should hand the video to recovery. The proxy
 * heals a dead host inside the segment request first; this is the backstop
 * for a source that still sits starved, so it acts in seconds rather than
 * leaving a frozen frame, without firing on a seek, a pause or a swap.
 */
export function shouldRecoverFromStall(snapshot: StallWatchdogSnapshot): boolean {
  if (!snapshot.desiredPlaying || snapshot.ended || snapshot.sourceSwitching) return false;
  if (snapshot.waitingMs === null || snapshot.sinceSeekMs < SEEK_STALL_GRACE_MS) return false;
  if (snapshot.bufferedAheadSeconds >= 0.5 || snapshot.readyState >= HAVE_FUTURE_DATA) return false;
  if (
    snapshot.lastFragmentProgressMs !== null &&
    snapshot.lastFragmentProgressMs !== undefined &&
    snapshot.lastFragmentProgressMs <= 5_000
  ) {
    return false;
  }
  const threshold = snapshot.started ? PLAYBACK_STALL_RECOVERY_MS : STARTUP_STALL_RECOVERY_MS;
  return snapshot.waitingMs > threshold;
}

/** Seconds of media buffered ahead of `currentTime` in the range holding it. */
export function bufferedAheadSeconds(
  ranges: { length: number; start: (index: number) => number; end: (index: number) => number },
  currentTime: number,
): number {
  for (let index = 0; index < ranges.length; index += 1) {
    if (ranges.start(index) <= currentTime && currentTime <= ranges.end(index) + 0.25) {
      return Math.max(0, ranges.end(index) - currentTime);
    }
  }
  return 0;
}

/**
 * Longest a rebuffer hold may keep a starved element paused. Past this the
 * hold releases and lets the element try: a connection that cannot rebuild
 * the cushion in this long is a recovery problem, not a cushion problem,
 * and the stall watchdog owns it from there.
 */
export const MAX_REBUFFER_HOLD_MS = 15_000;

/**
 * Whether a rebuffer hold releases: the cushion the settings asked for has
 * rebuilt, or everything left is already buffered (a short tail can never
 * reach the cushion), or the hold has run its maximum.
 */
export function shouldReleaseRebufferHold(input: {
  bufferedAhead: number;
  rebufferSeconds: number;
  heldMs: number;
  remainingSeconds: number | null;
}): boolean {
  if (input.bufferedAhead >= input.rebufferSeconds) return true;
  if (
    input.remainingSeconds !== null &&
    Number.isFinite(input.remainingSeconds) &&
    input.remainingSeconds <= input.bufferedAhead + 0.5
  ) {
    return true;
  }
  return input.heldMs >= MAX_REBUFFER_HOLD_MS;
}
