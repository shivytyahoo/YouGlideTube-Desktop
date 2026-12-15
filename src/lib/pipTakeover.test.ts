// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  decideTakeoverSeek,
  extrapolatedPosition,
  positionIsBuffered,
  warmupSeekNeeded,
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

describe("warmupSeekNeeded", () => {
  it("stays quiet inside tolerance", () => {
    expect(warmupSeekNeeded(100, 100.4)).toBe(false);
  });

  it("asks for a seek once drift passes tolerance", () => {
    // A second of drift is already an audible repeat at the swap.
    expect(warmupSeekNeeded(100, 101)).toBe(true);
    expect(warmupSeekNeeded(100, 103)).toBe(true);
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
