// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
  decideTakeoverSeek,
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
    expect(warmupSeekNeeded(100, 101.5)).toBe(false);
  });

  it("asks for a seek once drift passes tolerance", () => {
    expect(warmupSeekNeeded(100, 103)).toBe(true);
  });
});

describe("decideTakeoverSeek", () => {
  it("does not seek when the pop-out is already playing at the target", () => {
    expect(
      decideTakeoverSeek({
        targetSeconds: 101,
        currentTimeSeconds: 100,
        playing: true,
        buffered: [{ start: 90, end: 140 }],
      }),
    ).toEqual({ seek: false, reason: "already-there" });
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
