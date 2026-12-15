/**
 * The pop-out player is a separate webview, so its media element can never be
 * the main window's — but the swap between them can still be gapless when the
 * pop-out is already playing the same video. These pure helpers decide when a
 * seek is actually needed, so the swap never flushes a healthy buffer for the
 * sake of a position the pop-out has already reached.
 */

/**
 * Drift the pop-out tolerates without seeking. Kept well under a second: the
 * old two-second tolerance let the swap repeat up to two seconds of audio,
 * which the ear hears as the sound jumping back and then chasing sync.
 */
export const TAKEOVER_SEEK_TOLERANCE_SECONDS = 0.35;

/** Drift worth correcting with a silent re-seek while the pop-out warms up. */
export const WARMUP_SEEK_TOLERANCE_SECONDS = 0.5;

/** How far past a buffered range's end a target still counts as buffered. */
export const BUFFERED_RANGE_TOLERANCE_SECONDS = 1;

/**
 * Longest a stored position is extrapolated forward. `currentTime` is written
 * by `timeupdate` a few times a second, so a short extrapolation removes that
 * staleness; a longer one would invent progress through a stall.
 */
export const POSITION_EXTRAPOLATION_CAP_SECONDS = 0.5;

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
  toleranceSeconds: number = WARMUP_SEEK_TOLERANCE_SECONDS,
): boolean {
  if (!Number.isFinite(currentTimeSeconds) || !Number.isFinite(targetSeconds)) return false;
  return Math.abs(targetSeconds - currentTimeSeconds) > toleranceSeconds;
}

/**
 * Where playback actually is now, given a position sampled at `sampledAtMs`.
 * Both windows share one machine clock, so the sender's timestamp is usable
 * on receipt.
 */
export function extrapolatedPosition(input: {
  positionSeconds: number;
  sampledAtMs: number;
  nowMs: number;
  playbackRate: number;
  playing: boolean;
}): number {
  const { positionSeconds, sampledAtMs, nowMs, playbackRate, playing } = input;
  if (!Number.isFinite(positionSeconds) || positionSeconds < 0) return 0;
  if (!playing || !Number.isFinite(sampledAtMs) || sampledAtMs <= 0) return positionSeconds;
  const rate = Number.isFinite(playbackRate) && playbackRate > 0 ? playbackRate : 1;
  const elapsedSeconds = Math.min(
    POSITION_EXTRAPOLATION_CAP_SECONDS,
    Math.max(0, (nowMs - sampledAtMs) / 1000),
  );
  return positionSeconds + elapsedSeconds * rate;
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
 * Anything further away seeks while still silent: cheaply when the target is
 * already buffered, and exactly (accepting a possible rebuffer) when it is
 * not, because returning to the wrong position would be worse than a brief
 * stall.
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
