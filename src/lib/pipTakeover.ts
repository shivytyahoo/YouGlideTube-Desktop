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
export const WARMUP_SEEK_TOLERANCE_SECONDS = 0.75;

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

/** Buffered media the pop-out must hold before the main window may stop. */
// 1.25 s, not 2.5: the pop-out warms up on a capped rung (see
// warmupQualityId) and keeps buffering after the swap, while the main
// window stopping frees the whole link for it. Demanding more only made
// high-resolution minimize sit waiting on big segments.
export const TAKEOVER_READY_BUFFER_SECONDS = 1.25;

/** How closely the silent pop-out must shadow the live position before the swap. */
export const TAKEOVER_READY_DRIFT_SECONDS = 0.75;

/** Buffered media required after a takeover seek before it becomes audible. */
export const TAKEOVER_SEEK_BUFFER_SECONDS = 1.25;

export interface BufferedMediaLike {
  buffered: {
    length: number;
    start: (index: number) => number;
    end: (index: number) => number;
  };
}

/** Snapshot a media element's buffered ranges for the pure decisions below. */
export function bufferedRangesFromMedia(media: BufferedMediaLike | null | undefined): BufferedRange[] {
  if (!media) return [];
  const ranges: BufferedRange[] = [];
  for (let index = 0; index < media.buffered.length; index += 1) {
    try {
      ranges.push({ start: media.buffered.start(index), end: media.buffered.end(index) });
    } catch {
      // A range can disappear between reading length and reading it.
    }
  }
  return ranges;
}

/** Seconds of media buffered contiguously ahead of a position. */
export function bufferedAheadSeconds(ranges: BufferedRange[], positionSeconds: number): number {
  if (!Number.isFinite(positionSeconds) || positionSeconds < 0) return 0;
  let ahead = 0;
  for (const range of ranges) {
    if (positionSeconds >= range.start - 0.25 && positionSeconds <= range.end) {
      ahead = Math.max(ahead, range.end - positionSeconds);
    }
  }
  return ahead;
}

export interface TakeoverReadyInput {
  playing: boolean;
  seeking: boolean;
  readyState: number;
  currentTimeSeconds: number;
  durationSeconds: number;
  buffered: BufferedRange[];
  /** Latest live position from the main window, when one has arrived. */
  targetSeconds?: number | null;
  /** Separate audio element state, when playback uses one. */
  audio?: {
    paused: boolean;
    seeking: boolean;
    readyState: number;
    currentTimeSeconds: number;
    buffered: BufferedRange[];
  } | null;
}

/**
 * First frame is not readiness. The old signal fired as soon as decoding
 * started, so the main window stopped while the pop-out held perhaps one
 * segment; the next segment arriving late was the visible PiP stutter.
 * Readiness now means the pop-out is playing, is shadowing the live
 * position closely (or can seek inside its own buffer), and already holds
 * several seconds of both picture and separate audio.
 */
export function popoutReadyForTakeover(input: TakeoverReadyInput): boolean {
  if (!input.playing || input.seeking || input.readyState < 3) return false;
  if (!Number.isFinite(input.currentTimeSeconds) || input.currentTimeSeconds < 0) return false;

  const remaining =
    Number.isFinite(input.durationSeconds) && input.durationSeconds > 0
      ? Math.max(0, input.durationSeconds - input.currentTimeSeconds)
      : TAKEOVER_READY_BUFFER_SECONDS;
  const requiredBuffer = Math.min(TAKEOVER_READY_BUFFER_SECONDS, remaining);
  if (bufferedAheadSeconds(input.buffered, input.currentTimeSeconds) < requiredBuffer) return false;

  if (input.audio) {
    if (input.audio.paused || input.audio.seeking || input.audio.readyState < 3) return false;
    if (Math.abs(input.audio.currentTimeSeconds - input.currentTimeSeconds) > 0.35) return false;
    if (
      bufferedAheadSeconds(input.audio.buffered, input.audio.currentTimeSeconds) <
      Math.min(1.5, remaining)
    ) {
      return false;
    }
  }

  if (input.targetSeconds === null || input.targetSeconds === undefined) return true;
  if (!Number.isFinite(input.targetSeconds)) return false;
  if (Math.abs(input.targetSeconds - input.currentTimeSeconds) <= TAKEOVER_READY_DRIFT_SECONDS) {
    return true;
  }
  return bufferedAheadSeconds(input.buffered, input.targetSeconds) >= 2;
}

export type WarmupSeekDecision = "none" | "buffered" | "exact" | "wait";

/**
 * Warm-up seeks used to fire on any drift over half a second, repeatedly
 * flushing the buffer the pop-out was trying to build. Seek freely inside
 * buffered media; outside it, only a large drift is worth paying a silent
 * rebuffer for, and small drift is left for the takeover decision.
 */
export function decideWarmupSeek(input: {
  currentTimeSeconds: number;
  targetSeconds: number;
  buffered: BufferedRange[];
}): WarmupSeekDecision {
  const drift = Math.abs(input.targetSeconds - input.currentTimeSeconds);
  if (!Number.isFinite(drift) || drift <= WARMUP_SEEK_TOLERANCE_SECONDS) return "none";
  if (bufferedAheadSeconds(input.buffered, input.targetSeconds) >= 2) return "buffered";
  if (drift > 5) return "exact";
  return "wait";
}

/** Drift between the pop-out's live position and this window's restarted player worth a silent correction seek. */
export const HANDBACK_CORRECTION_DRIFT_SECONDS = 0.75;

/**
 * Where the returning player should silently seek before it becomes audible,
 * or null to leave it. The pop-out kept playing while this window restarted,
 * so the restarted player is behind its live position and would replay those
 * seconds; a pop-out that stalled leaves it ahead, skipping content. Either
 * way the correction happens while still silent, with the pop-out covering
 * any rebuffer — restricting it to already-buffered media (the old rule)
 * replayed the drift exactly when the restart had been slow.
 */
export function handbackCorrectionTarget(input: {
  livePositionSeconds: number;
  currentTimeSeconds: number;
  durationSeconds: number;
}): number | null {
  const { livePositionSeconds, currentTimeSeconds, durationSeconds } = input;
  if (!Number.isFinite(livePositionSeconds) || !Number.isFinite(currentTimeSeconds)) return null;
  if (Math.abs(livePositionSeconds - currentTimeSeconds) <= HANDBACK_CORRECTION_DRIFT_SECONDS) {
    return null;
  }
  const target = Math.max(0, livePositionSeconds);
  return Number.isFinite(durationSeconds) && durationSeconds > 0
    ? Math.min(target, durationSeconds)
    : target;
}

/**
 * The quality the pop-out warms up on. A chosen 1440p/2160p/4320p rung means
 * its first segment alone is many megabytes, fetched cold while the main
 * window fetches the same stream — that wait is why minimize felt instant at
 * 720p and slow above it. Warming up on Auto (whose start rung is capped)
 * puts picture and sound up at once; the takeover payload then restores the
 * chosen quality, which force-switches and climbs straight back onto it.
 * Only a silent warm-up may do this: a paused handoff has no takeover event
 * to restore the pick, so it keeps the chosen quality from the start.
 */
export function warmupQualityId(input: {
  chosenQualityId: string | null | undefined;
  variants: Array<{ id: string; height?: number | null; bitrate?: number | null }>;
  silentUntilTakeover: boolean;
  playing: boolean;
}): string | null {
  const chosen = input.chosenQualityId ?? null;
  if (!chosen || chosen === "auto" || !input.silentUntilTakeover || !input.playing) return chosen;
  const variant = input.variants.find((entry) => entry.id === chosen);
  if (!variant) return chosen;
  const heavy = (variant.height ?? 0) > 1080 || (variant.bitrate ?? 0) > 12_000_000;
  return heavy ? "auto" : chosen;
}
