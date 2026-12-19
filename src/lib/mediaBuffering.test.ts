import { describe, expect, it } from "vitest";
import {
  MAX_REBUFFER_HOLD_MS,
  PLAYBACK_STALL_RECOVERY_MS,
  SEEK_STALL_GRACE_MS,
  SOURCE_SWITCH_TIMEOUT_MS,
  STARTUP_STALL_RECOVERY_MS,
  bufferedAheadSeconds,
  hasMediaPlaybackProgressed,
  hasSourceSwitchTimedOut,
  shouldEnterMediaBuffering,
  shouldRecoverFromStall,
  shouldReleaseRebufferHold,
  type MediaBufferingSnapshot,
} from "./mediaBuffering";

const starved: MediaBufferingSnapshot = {
  paused: false,
  ended: false,
  readyState: 2,
};

const decide = (overrides: Partial<MediaBufferingSnapshot> = {}) =>
  shouldEnterMediaBuffering({ ...starved, ...overrides });

describe("shouldEnterMediaBuffering", () => {
  it("shows the spinner while the next frame is not decodable", () => {
    expect(decide()).toBe(true);
    expect(decide({ readyState: 0 })).toBe(true);
    expect(decide({ readyState: 1 })).toBe(true);
  });

  it("ignores a hint fired while the element still has future data", () => {
    // The stale spinner this replaced: `stalled` on an idle fetch, or a
    // `waiting` delivered after playback recovered, latched the spinner on a
    // video that never stopped — so no `playing` event ever cleared it.
    expect(decide({ readyState: 3 })).toBe(false);
    expect(decide({ readyState: 4 })).toBe(false);
  });

  it("stays quiet while paused or after playback ends", () => {
    expect(decide({ paused: true })).toBe(false);
    expect(decide({ ended: true })).toBe(false);
  });
});

describe("hasMediaPlaybackProgressed", () => {
  it("reports recovery once the clock passes where the stall began", () => {
    expect(hasMediaPlaybackProgressed(10, 10.02)).toBe(true);
  });

  it("treats a clock that has not moved as still stalled", () => {
    expect(hasMediaPlaybackProgressed(10, 10)).toBe(false);
    expect(hasMediaPlaybackProgressed(10, 10.005)).toBe(false);
    expect(hasMediaPlaybackProgressed(10, 9.5)).toBe(false);
  });

  it("reports nothing when either clock is unusable", () => {
    // A non-finite bound would otherwise latch the spinner permanently.
    expect(hasMediaPlaybackProgressed(null, 10)).toBe(false);
    expect(hasMediaPlaybackProgressed(Number.NaN, 10)).toBe(false);
    expect(hasMediaPlaybackProgressed(10, Number.NaN)).toBe(false);
    expect(hasMediaPlaybackProgressed(10, Number.POSITIVE_INFINITY)).toBe(false);
  });
});

describe("hasSourceSwitchTimedOut", () => {
  it("gives a source that never answers 12 seconds", () => {
    expect(hasSourceSwitchTimedOut(0, SOURCE_SWITCH_TIMEOUT_MS - 1, 0)).toBe(false);
    expect(hasSourceSwitchTimedOut(0, SOURCE_SWITCH_TIMEOUT_MS, 0)).toBe(true);
  });

  it("keeps waiting on a source that has answered", () => {
    expect(hasSourceSwitchTimedOut(0, SOURCE_SWITCH_TIMEOUT_MS * 2, 1)).toBe(false);
    expect(hasSourceSwitchTimedOut(0, SOURCE_SWITCH_TIMEOUT_MS * 2, 4)).toBe(false);
  });
});

describe("shouldRecoverFromStall", () => {
  const starved = {
    started: true,
    waitingMs: PLAYBACK_STALL_RECOVERY_MS + 1,
    sinceSeekMs: SEEK_STALL_GRACE_MS,
    bufferedAheadSeconds: 0,
    readyState: 2,
    desiredPlaying: true,
    ended: false,
    sourceSwitching: false,
  };

  it("recovers a playing video starved past the threshold", () => {
    expect(shouldRecoverFromStall(starved)).toBe(true);
    expect(shouldRecoverFromStall({ ...starved, waitingMs: PLAYBACK_STALL_RECOVERY_MS })).toBe(false);
  });

  it("gives startup a longer leash than mid-playback", () => {
    expect(shouldRecoverFromStall({ ...starved, started: false })).toBe(false);
    expect(
      shouldRecoverFromStall({ ...starved, started: false, waitingMs: STARTUP_STALL_RECOVERY_MS + 1 }),
    ).toBe(true);
  });

  it("never fires on a pause, a seek, a swap, or media still ahead", () => {
    expect(shouldRecoverFromStall({ ...starved, desiredPlaying: false })).toBe(false);
    expect(shouldRecoverFromStall({ ...starved, sinceSeekMs: SEEK_STALL_GRACE_MS - 1 })).toBe(false);
    expect(shouldRecoverFromStall({ ...starved, sourceSwitching: true })).toBe(false);
    expect(shouldRecoverFromStall({ ...starved, bufferedAheadSeconds: 2 })).toBe(false);
    expect(shouldRecoverFromStall({ ...starved, readyState: 3 })).toBe(false);
    expect(shouldRecoverFromStall({ ...starved, waitingMs: null })).toBe(false);
    expect(shouldRecoverFromStall({ ...starved, ended: true })).toBe(false);
    expect(shouldRecoverFromStall({ ...starved, lastFragmentProgressMs: 1_000 })).toBe(false);
    expect(shouldRecoverFromStall({ ...starved, lastFragmentProgressMs: 6_000 })).toBe(true);
  });
});

describe("bufferedAheadSeconds", () => {
  const ranges = {
    length: 2,
    start: (index: number) => [0, 60][index] ?? 0,
    end: (index: number) => [30, 90][index] ?? 0,
  };

  it("measures the range holding the playhead", () => {
    expect(bufferedAheadSeconds(ranges, 10)).toBe(20);
    expect(bufferedAheadSeconds(ranges, 75)).toBe(15);
  });

  it("reports nothing in a gap or past the end", () => {
    expect(bufferedAheadSeconds(ranges, 45)).toBe(0);
    expect(bufferedAheadSeconds(ranges, 95)).toBe(0);
  });
});

describe("shouldReleaseRebufferHold", () => {
  const held = { bufferedAhead: 0, rebufferSeconds: 5, heldMs: 0, remainingSeconds: 600 };

  it("holds until the cushion rebuilds", () => {
    expect(shouldReleaseRebufferHold({ ...held, bufferedAhead: 4.9 })).toBe(false);
    expect(shouldReleaseRebufferHold({ ...held, bufferedAhead: 5 })).toBe(true);
    expect(shouldReleaseRebufferHold({ ...held, bufferedAhead: 12 })).toBe(true);
  });

  it("releases when everything left is buffered, cushion or not", () => {
    expect(shouldReleaseRebufferHold({ ...held, bufferedAhead: 3, remainingSeconds: 3.2 })).toBe(true);
    expect(shouldReleaseRebufferHold({ ...held, bufferedAhead: 3, remainingSeconds: 30 })).toBe(false);
  });

  it("releases at the maximum hold so a dead connection reaches recovery", () => {
    expect(shouldReleaseRebufferHold({ ...held, heldMs: MAX_REBUFFER_HOLD_MS - 1 })).toBe(false);
    expect(shouldReleaseRebufferHold({ ...held, heldMs: MAX_REBUFFER_HOLD_MS })).toBe(true);
  });

  it("does not treat a live (non-finite) remainder as fully buffered", () => {
    expect(
      shouldReleaseRebufferHold({ ...held, bufferedAhead: 1, remainingSeconds: Number.POSITIVE_INFINITY }),
    ).toBe(false);
    expect(shouldReleaseRebufferHold({ ...held, bufferedAhead: 1, remainingSeconds: null })).toBe(false);
  });
});
