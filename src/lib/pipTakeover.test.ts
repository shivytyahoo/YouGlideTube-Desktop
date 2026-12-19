// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  bufferedAheadSeconds,
  decideTakeoverSeek,
  decideWarmupSeek,
  extrapolatedPosition,
  handbackCorrectionTarget,
  popoutReadyForTakeover,
  positionIsBuffered,
  warmupQualityId,
} from "./pipTakeover";

describe("positionIsBuffered", () => {
  it("matches a position inside a buffered range", () => {
    expect(positionIsBuffered([{ start: 10, end: 40 }], 25)).toBe(true);
  });

  it("rejects a position outside every range", () => {
    expect(positionIsBuffered([{ start: 10, end: 40 }], 50)).toBe(false);
  });

  it("tolerates a target just past the buffered end", () => {
    expect(positionIsBuffered([{ start: 10, end: 40 }], 40.5)).toBe(true);
    expect(positionIsBuffered([{ start: 10, end: 40 }], 45)).toBe(false);
  });
});

describe("decideTakeoverSeek", () => {
  it("does not seek when the pop-out is already playing at the target", () => {
    expect(
      decideTakeoverSeek({
        targetSeconds: 100.2,
        currentTimeSeconds: 100,
        playing: true,
        buffered: [{ start: 90, end: 140 }],
      }),
    ).toEqual({ seek: false, reason: "already-there" });
  });

  it("seeks instead of repeating a second of audio at the swap", () => {
    expect(
      decideTakeoverSeek({
        targetSeconds: 101,
        currentTimeSeconds: 100,
        playing: true,
        buffered: [{ start: 90, end: 140 }],
      }),
    ).toEqual({ seek: true, reason: "buffered" });
  });

  it("seeks when the target is buffered but further away", () => {
    expect(
      decideTakeoverSeek({
        targetSeconds: 120,
        currentTimeSeconds: 100,
        playing: true,
        buffered: [{ start: 90, end: 140 }],
      }),
    ).toEqual({ seek: true, reason: "buffered" });
  });

  it("still seeks exactly when the target is not buffered", () => {
    expect(
      decideTakeoverSeek({
        targetSeconds: 200,
        currentTimeSeconds: 100,
        playing: true,
        buffered: [{ start: 90, end: 140 }],
      }),
    ).toEqual({ seek: true, reason: "exact" });
  });

  it("seeks when the pop-out is not playing", () => {
    expect(
      decideTakeoverSeek({
        targetSeconds: 101,
        currentTimeSeconds: 100,
        playing: false,
        buffered: [{ start: 90, end: 140 }],
      }),
    ).toEqual({ seek: true, reason: "not-playing" });
  });
});

describe("extrapolatedPosition", () => {
  it("advances a playing position by the sample age and rate", () => {
    expect(
      extrapolatedPosition({
        positionSeconds: 100,
        sampledAtMs: 10_000,
        nowMs: 10_250,
        playbackRate: 2,
        playing: true,
      }),
    ).toBe(100.5);
  });

  it("never extrapolates a paused or long-stale position", () => {
    expect(
      extrapolatedPosition({
        positionSeconds: 100,
        sampledAtMs: 10_000,
        nowMs: 20_000,
        playbackRate: 1,
        playing: false,
      }),
    ).toBe(100);
    expect(
      extrapolatedPosition({
        positionSeconds: 100,
        sampledAtMs: 10_000,
        nowMs: 20_000,
        playbackRate: 1,
        playing: true,
      }),
    ).toBe(100.5);
  });
});

describe("popoutReadyForTakeover", () => {
  const ready = {
    playing: true,
    seeking: false,
    readyState: 4,
    currentTimeSeconds: 100,
    durationSeconds: 600,
    buffered: [{ start: 90, end: 112 }],
    targetSeconds: 100.4,
  };

  it("requires buffered media, not merely a first frame", () => {
    expect(popoutReadyForTakeover(ready)).toBe(true);
    expect(popoutReadyForTakeover({ ...ready, buffered: [{ start: 90, end: 101 }] })).toBe(false);
    expect(popoutReadyForTakeover({ ...ready, readyState: 2 })).toBe(false);
    expect(popoutReadyForTakeover({ ...ready, seeking: true })).toBe(false);
  });

  it("requires the silent pop-out to shadow the live position", () => {
    expect(popoutReadyForTakeover({ ...ready, targetSeconds: 103 })).toBe(true);
    expect(
      popoutReadyForTakeover({
        ...ready,
        buffered: [{ start: 90, end: 106 }],
        targetSeconds: 110,
      }),
    ).toBe(false);
  });

  it("requires separate audio to be running and buffered too", () => {
    const audio = {
      paused: false,
      seeking: false,
      readyState: 4,
      currentTimeSeconds: 100.1,
      buffered: [{ start: 90, end: 110 }],
    };
    expect(popoutReadyForTakeover({ ...ready, audio })).toBe(true);
    expect(popoutReadyForTakeover({ ...ready, audio: { ...audio, paused: true } })).toBe(false);
    expect(
      popoutReadyForTakeover({
        ...ready,
        audio: { ...audio, buffered: [{ start: 90, end: 101 }] },
      }),
    ).toBe(false);
  });

  it("does not demand five seconds past the end of the video", () => {
    expect(
      popoutReadyForTakeover({
        ...ready,
        currentTimeSeconds: 598,
        buffered: [{ start: 590, end: 600 }],
        targetSeconds: 598.2,
      }),
    ).toBe(true);
  });
});

describe("decideWarmupSeek", () => {
  it("seeks inside the buffer but does not repeatedly flush it for small drift", () => {
    expect(
      decideWarmupSeek({
        currentTimeSeconds: 100,
        targetSeconds: 102,
        buffered: [{ start: 90, end: 110 }],
      }),
    ).toBe("buffered");
    expect(
      decideWarmupSeek({
        currentTimeSeconds: 100,
        targetSeconds: 102,
        buffered: [{ start: 90, end: 101 }],
      }),
    ).toBe("wait");
    expect(
      decideWarmupSeek({
        currentTimeSeconds: 100,
        targetSeconds: 108,
        buffered: [{ start: 90, end: 101 }],
      }),
    ).toBe("exact");
  });

  it("measures contiguous buffered-ahead time", () => {
    expect(bufferedAheadSeconds([{ start: 90, end: 112 }], 100)).toBe(12);
    expect(bufferedAheadSeconds([{ start: 90, end: 99 }], 100)).toBe(0);
  });
});

describe("handbackCorrectionTarget", () => {
  it("leaves a player already at the live position alone", () => {
    expect(
      handbackCorrectionTarget({ livePositionSeconds: 100.5, currentTimeSeconds: 100, durationSeconds: 600 }),
    ).toBeNull();
  });

  it("corrects a restarted player that would replay seconds", () => {
    expect(
      handbackCorrectionTarget({ livePositionSeconds: 104, currentTimeSeconds: 100, durationSeconds: 600 }),
    ).toBe(104);
  });

  it("corrects a player ahead of a stalled pop-out instead of skipping content", () => {
    expect(
      handbackCorrectionTarget({ livePositionSeconds: 100, currentTimeSeconds: 103, durationSeconds: 600 }),
    ).toBe(100);
  });

  it("clamps to the duration and rejects non-finite positions", () => {
    expect(
      handbackCorrectionTarget({ livePositionSeconds: 700, currentTimeSeconds: 100, durationSeconds: 600 }),
    ).toBe(600);
    expect(
      handbackCorrectionTarget({ livePositionSeconds: Number.NaN, currentTimeSeconds: 100, durationSeconds: 600 }),
    ).toBeNull();
  });
});

describe("warmupQualityId", () => {
  const variants = [
    { id: "136", height: 720, bitrate: 2_500_000 },
    { id: "313", height: 2160, bitrate: 17_800_000 },
    { id: "571", height: 4320, bitrate: 40_000_000 },
  ];
  it("warms a heavy chosen quality up on Auto while silent", () => {
    expect(warmupQualityId({ chosenQualityId: "313", variants, silentUntilTakeover: true, playing: true })).toBe("auto");
    expect(warmupQualityId({ chosenQualityId: "571", variants, silentUntilTakeover: true, playing: true })).toBe("auto");
  });
  it("keeps a light pick, Auto, and a paused handoff exactly as chosen", () => {
    expect(warmupQualityId({ chosenQualityId: "136", variants, silentUntilTakeover: true, playing: true })).toBe("136");
    expect(warmupQualityId({ chosenQualityId: "auto", variants, silentUntilTakeover: true, playing: true })).toBe("auto");
    expect(warmupQualityId({ chosenQualityId: "313", variants, silentUntilTakeover: false, playing: false })).toBe("313");
    expect(warmupQualityId({ chosenQualityId: null, variants, silentUntilTakeover: true, playing: true })).toBeNull();
  });
});
