/**
 * The pop-out player is a separate webview, so its media element can never be
 * the main window's — but the swap between them can still be gapless when the
 * pop-out is already playing the same video. These pure helpers decide when a
 * seek is actually needed, so the swap never flushes a healthy buffer for the
 * sake of a position the pop-out has already reached.
 */

/** Drift the pop-out tolerates without seeking: under this the ear cannot tell. */
export const TAKEOVER_SEEK_TOLERANCE_SECONDS = 2;

/** How far past a buffered range's end a target still counts as buffered. */
export const BUFFERED_RANGE_TOLERANCE_SECONDS = 1;

export interface BufferedRange {
  start: number;
  end: number;
}

export function positionIsBuffered(
  ranges: BufferedRange[],
  positionSeconds: number,
  toleranceSeconds: number = BUFFERED_RANGE_TOLERANCE_SECONDS,
): boolean {
  if (!Number.isFinite(positionSeconds) || positionSeconds < 0) return false;
  return ranges.some(
    (range) =>
      positionSeconds >= range.start - toleranceSeconds &&
      positionSeconds <= range.end + toleranceSeconds,
  );
}

/** True when the pop-out has drifted far enough from the live position to be worth a silent re-seek while it warms up. */
export function warmupSeekNeeded(
  currentTimeSeconds: number,
  targetSeconds: number,
  toleranceSeconds: number = TAKEOVER_SEEK_TOLERANCE_SECONDS,
): boolean {
  if (!Number.isFinite(currentTimeSeconds) || !Number.isFinite(targetSeconds)) return false;
  return Math.abs(targetSeconds - currentTimeSeconds) > toleranceSeconds;
}

export type TakeoverSeekReason = "already-there" | "buffered" | "exact" | "not-playing";

export interface TakeoverSeekDecision {
  /** False only when the pop-out is already playing at (essentially) the target: seeking then would flush its buffer for nothing. */
  seek: boolean;
  reason: TakeoverSeekReason;
}

/**
 * Decides the one seek that happens at the swap. A pop-out that is already
 * playing within tolerance keeps playing — unmuting it is the whole handoff.
 * Anything further away seeks: cheaply when the target is already buffered,
 * and exactly (accepting a possible rebuffer) when it is not, because
 * returning to the wrong position would be worse than a brief stall.
 */
export function decideTakeoverSeek(input: {
  targetSeconds: number;
  currentTimeSeconds: number;
  playing: boolean;
  buffered: BufferedRange[];
}): TakeoverSeekDecision {
  const { targetSeconds, currentTimeSeconds, playing, buffered } = input;
  if (!playing || !Number.isFinite(currentTimeSeconds) || !Number.isFinite(targetSeconds)) {
    return { seek: true, reason: "not-playing" };
  }
  if (Math.abs(targetSeconds - currentTimeSeconds) <= TAKEOVER_SEEK_TOLERANCE_SECONDS) {
    return { seek: false, reason: "already-there" };
  }
  if (positionIsBuffered(buffered, targetSeconds)) {
    return { seek: true, reason: "buffered" };
  }
  return { seek: true, reason: "exact" };
}
