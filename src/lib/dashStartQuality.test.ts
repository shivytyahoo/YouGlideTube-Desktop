import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  autoMaxBitrateKbps,
  manifestVideoTracks,
  pickDashStart,
} from "./dashStartQuality";
import type { DashVideoTrack } from "./dashVideoTrack";
import type { StreamVariant } from "../types/video";

const track = (id: string, codec: string, rungs: Array<[string, number, number]>): DashVideoTrack => ({
  id,
  mimeType: "video/mp4",
  codec: `video/mp4;codecs="${codec}"`,
  bitrateList: rungs.map(([repId, height, bandwidth]) => ({ id: repId, height, bandwidth })),
});

const h264 = track("video-h264-mp4", "avc1.640028", [
  ["h360", 360, 450_000],
  ["h480", 480, 850_000],
  ["h1080", 1080, 3_500_000],
]);
const vp9 = track("video-vp9-mp4", "vp09.00.40.08", [
  ["v1080", 1080, 2_500_000],
  ["v2160", 2160, 12_000_000],
]);

const chosen = (id: string) => ({ id }) as StreamVariant;
const start = (id: string | null, speedKbps: number | null, tracks = [h264, vp9], preferredCodec = "H.264") =>
  pickDashStart({ selected: id ? chosen(id) : null, tracks, preferredCodec, speedKbps });

describe("pickDashStart with a chosen quality", () => {
  it("starts at the exact rung when no speed is known yet", () => {
    expect(start("h1080", null)).toEqual({ bitrateKbps: 3500, setId: "video-h264-mp4" });
  });

  it("starts in the rung's own set when it isn't the first one", () => {
    expect(start("v1080", null)).toEqual({ bitrateKbps: 2500, setId: "video-vp9-mp4" });
  });

  it("starts on the chosen rung even on a slow link: a manual lock never steps down", () => {
    expect(start("h1080", 1000)).toEqual({ bitrateKbps: 3500, setId: "video-h264-mp4" });
    expect(start("v2160", 500)).toEqual({ bitrateKbps: 12000, setId: "video-vp9-mp4" });
  });

  it("rounds up, because dash.js takes the highest rung at or below the number", () => {
    const fractional = track("video-h264-mp4", "avc1.640028", [["x", 720, 1_800_001]]);
    expect(start("x", null, [fractional]).bitrateKbps).toBe(1801);
  });

  it("leaves it to the later switch when the rung isn't in the manifest", () => {
    expect(start("missing", null)).toEqual({ bitrateKbps: null, setId: null });
  });

  it("leaves it to the later switch when the rung has no bitrate", () => {
    const unknown = track("video-h264-mp4", "avc1.640028", [["x", 720, 0]]);
    expect(start("x", null, [unknown])).toEqual({ bitrateKbps: null, setId: null });
  });
});

describe("pickDashStart on Auto", () => {
  it("starts at the 1 Mbps seed until a speed is known, in the set it will climb", () => {
    expect(start(null, null)).toEqual({ bitrateKbps: 1000, setId: "video-vp9-mp4" });
  });

  it("clamps the seed to 3 Mbps, so a stale-high estimate cannot open at the top rung", () => {
    expect(start(null, 503_244).bitrateKbps).toBe(3000);
    expect(start(null, 20_000).bitrateKbps).toBe(3000);
    expect(start(null, 50).bitrateKbps).toBe(100);
  });

  it("takes the preferred codec when sets tie", () => {
    const av1 = track("video-av1-mp4", "av01.0.12M.08", [["a2160", 2160, 10_000_000]]);
    expect(start(null, null, [h264, vp9, av1], "AV1").setId).toBe("video-av1-mp4");
  });

  it("starts in what's left when a set can't be decoded here", () => {
    expect(start(null, null, [h264], "AV1").setId).toBe("video-h264-mp4");
  });

  it("names no set when the manifest offers none", () => {
    expect(start(null, null, [])).toEqual({ bitrateKbps: 1000, setId: null });
  });
});

describe("manifestVideoTracks", () => {
  const manifest = {
    Period: [{
      AdaptationSet: [
        { id: "audio-en", contentType: "audio", mimeType: "audio/mp4", Representation: [{ id: "a", bandwidth: 128_000 }] },
        {
          id: "video-vp9-webm",
          contentType: "video",
          mimeType: "video/webm",
          Representation: [{ id: 248, bandwidth: 2_500_000, width: 1920, height: 1080, codecs: "vp09.00.40.08" }],
        },
      ],
    }],
  };

  it("keeps only video sets, with string ids and the codec dash.js reports", () => {
    expect(manifestVideoTracks(manifest)).toEqual([{
      id: "video-vp9-webm",
      mimeType: "video/webm",
      codec: 'video/webm;codecs="vp09.00.40.08"',
      bitrateList: [{ id: "248", bandwidth: 2_500_000, width: 1920, height: 1080, codecs: "vp09.00.40.08", mimeType: "video/webm" }],
    }]);
  });

  it("gives nothing for a manifest it can't read", () => {
    expect(manifestVideoTracks(null)).toEqual([]);
    expect(manifestVideoTracks({})).toEqual([]);
    expect(manifestVideoTracks({ Period: [{}] })).toEqual([]);
  });
});

describe("measured speed (Lite capped meter)", () => {
  const MB = 1024 * 1024;
  const segment = (bytesLoaded: number, elapsedMs: number, overrides: Record<string, unknown> = {}) => ({
    mediaType: "video",
    request: {
      type: "MediaSegment",
      bytesLoaded,
      startDate: new Date(1000),
      endDate: new Date(1000 + elapsedMs),
    },
    ...overrides,
  });

  // The meter's sample window is module state; each test gets a fresh one.
  let meter: typeof import("./dashStartQuality");
  beforeEach(async () => {
    vi.restoreAllMocks();
    window.localStorage.clear();
    vi.resetModules();
    meter = await import("./dashStartQuality");
  });

  it("has no reading and a 1 Mbps seed on a fresh install", () => {
    expect(meter.readMeasuredSpeedKbps()).toBeNull();
    expect(meter.readSeedKbps()).toBe(1000);
  });

  it("reads bytes over time as kilobits per second", () => {
    meter.recordVideoSegmentSpeed(segment(MB, 1000));
    expect(meter.readMeasuredSpeedKbps()).toBeCloseTo(8388.6, 0);
  });

  it("caps a burst sample at 1.5x the median sustained throughput", () => {
    // Three sustained ~8.4 Mbps samples, then one 67 Mbps burst: the median
    // cannot move, so the estimate stays at 1.5x sustained.
    meter.recordVideoSegmentSpeed(segment(MB, 1000));
    meter.recordVideoSegmentSpeed(segment(MB, 1000));
    meter.recordVideoSegmentSpeed(segment(MB, 1000));
    meter.recordVideoSegmentSpeed(segment(8 * MB, 1000));
    expect(meter.readMeasuredSpeedKbps()).toBeCloseTo(8388.6 * 1.5, 0);
  });

  it("never reports above the 60 Mbps ceiling", () => {
    for (let i = 0; i < 4; i += 1) meter.recordVideoSegmentSpeed(segment(16 * MB, 1000));
    expect(meter.readMeasuredSpeedKbps()).toBe(60_000);
  });

  it("seeds the next start from the stored estimate, clamped to 3 Mbps", () => {
    window.localStorage.setItem("dash_measured_speed_kbps", "503244");
    expect(meter.readMeasuredSpeedKbps()).toBe(60_000);
    expect(meter.readSeedKbps()).toBe(3000);
    window.localStorage.setItem("dash_measured_speed_kbps", "50");
    expect(meter.readSeedKbps()).toBe(100);
  });

  it.each([
    ["audio", segment(MB, 1000, { mediaType: "audio" })],
    ["an init segment", segment(MB, 1000, { request: { type: "InitializationSegment", bytesLoaded: MB, startDate: new Date(1), endDate: new Date(2) } })],
    ["a segment under 128 KB, mostly latency", segment(64 * 1024, 1000)],
    ["a segment under 30 ms, measuring cache", segment(MB, 10)],
    ["a failed download", segment(MB, 1000, { error: new Error("nope") })],
    ["no timing", segment(MB, 1000, { request: { type: "MediaSegment", bytesLoaded: MB } })],
    ["no event", undefined],
  ])("ignores %s", (_name, event) => {
    meter.recordVideoSegmentSpeed(event);
    expect(meter.readMeasuredSpeedKbps()).toBeNull();
  });

  it("ignores a stored value that makes no sense", () => {
    window.localStorage.setItem("dash_measured_speed_kbps", "fast");
    expect(meter.readMeasuredSpeedKbps()).toBeNull();
    expect(meter.readSeedKbps()).toBe(1000);
  });

  it("survives storage that throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    expect(meter.readMeasuredSpeedKbps()).toBeNull();
    expect(() => meter.recordVideoSegmentSpeed(segment(MB, 1000))).not.toThrow();
  });
});

describe("autoMaxBitrateKbps", () => {
  it("caps Auto at 70% of the capped estimate", () => {
    expect(autoMaxBitrateKbps(10_000)).toBe(7_000);
    expect(autoMaxBitrateKbps(60_000)).toBe(42_000);
  });

  it("clamps a poisoned estimate to the 60 Mbps ceiling first", () => {
    expect(autoMaxBitrateKbps(503_244)).toBe(42_000);
  });

  it("falls back to 70% of the 1 Mbps seed until a measurement exists", () => {
    expect(autoMaxBitrateKbps(null)).toBe(700);
    expect(autoMaxBitrateKbps(undefined)).toBe(700);
    expect(autoMaxBitrateKbps(0)).toBe(700);
    expect(autoMaxBitrateKbps(Number.NaN)).toBe(700);
  });
});
