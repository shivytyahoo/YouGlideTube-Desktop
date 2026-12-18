import { describe, expect, it } from "vitest";
import type { StreamVariant } from "../types/video";
import {
  allVideoRepresentations,
  autoRepresentationToSwitchTo,
  droppedLastAdaptationSet,
  droppedLastAudioAdaptationSet,
  isHdrRepresentation,
  nearestSupportedQuality,
  pickAutoVideoTrack,
  representationLabel,
  representationLabelWithCodec,
  type DashVideoTrack,
} from "./dashVideoTrack";

const track = (id: string, codec: string, heights: number[]): DashVideoTrack => ({
  id,
  codec: `video/mp4;codecs="${codec}"`,
  bitrateList: heights.map((height) => ({ id: `${id}-${height}`, height })),
});

const h264 = track("video-h264-mp4", "avc1.640028", [144, 720, 1080]);
const vp9 = track("video-vp9-webm", "vp09.00.10.08", [144, 720, 1080, 2160]);
const av1 = track("video-av1-mp4", "av01.0.12M.08", [144, 720, 1080, 2160]);
const av1Hdr = track("video-av1-hdr-mp4", "av01.0.17M.10", [144, 1080, 4320]);

describe("pickAutoVideoTrack", () => {
  it("goes for the set reaching the highest resolution, even with H.264 preferred", () => {
    expect(pickAutoVideoTrack([h264, vp9], "H.264")?.id).toBe(vp9.id);
  });

  it("takes the lightest set when nothing goes higher", () => {
    const vp91080 = track("video-vp9-webm", "vp09.00.10.08", [1080]);
    expect(pickAutoVideoTrack([h264, vp91080], "Auto")?.id).toBe(vp91080.id);
  });

  it("settles a tie by an explicit preferred codec, then the lightest", () => {
    // H.264 does not reach the top height here, so the lightest top set wins.
    expect(pickAutoVideoTrack([h264, av1, vp9], "H.264")?.id).toBe(av1.id);
    expect(pickAutoVideoTrack([h264, av1, vp9], "AV1")?.id).toBe(av1.id);
    expect(pickAutoVideoTrack([h264, av1, vp9], "VP9")?.id).toBe(vp9.id);
    expect(pickAutoVideoTrack([h264, av1, vp9], "Auto")?.id).toBe(av1.id);
  });

  it("keeps an explicit H.264 choice at a height it reaches", () => {
    const vp91080 = track("video-vp9-webm", "vp09.00.10.08", [1080]);
    expect(pickAutoVideoTrack([h264, vp91080], "H.264")?.id).toBe(h264.id);
  });

  it("leaves HDR out, even when it reaches higher", () => {
    expect(pickAutoVideoTrack([h264, vp9, av1Hdr], "Auto")?.id).toBe(vp9.id);
  });

  it("falls back to HDR when a video has nothing else", () => {
    expect(pickAutoVideoTrack([av1Hdr], "Auto")?.id).toBe(av1Hdr.id);
    expect(pickAutoVideoTrack([], "Auto")).toBeNull();
  });

  it("uses what's left when a machine can't decode a set", () => {
    expect(pickAutoVideoTrack([h264], "Auto")?.id).toBe(h264.id);
  });

  it("settles a tie by the fallback codec when the preferred codec is absent", () => {
    expect(pickAutoVideoTrack([av1, vp9], "H.264", "AV1")?.id).toBe(av1.id);
    expect(pickAutoVideoTrack([av1, vp9], "H.264", "VP9")?.id).toBe(vp9.id);
    expect(pickAutoVideoTrack([av1, vp9], "H.264")?.id).toBe(av1.id);
  });
});

describe("autoRepresentationToSwitchTo", () => {
  it("moves to the nearest height in the Auto set", () => {
    expect(autoRepresentationToSwitchTo(vp9, { id: "video-h264-mp4-720", height: 720 })).toBe("video-vp9-webm-720");
  });

  it("stays put when already in the Auto set", () => {
    expect(autoRepresentationToSwitchTo(vp9, { id: "video-vp9-webm-720", height: 720 })).toBeNull();
  });

  it("does nothing without a set or a current representation", () => {
    expect(autoRepresentationToSwitchTo(null, { id: "x", height: 720 })).toBeNull();
    expect(autoRepresentationToSwitchTo(vp9, null)).toBeNull();
  });
});

describe("allVideoRepresentations", () => {
  it("lists every set, with each set's codec", () => {
    const all = allVideoRepresentations([h264, av1Hdr]);
    expect(all).toHaveLength(6);
    expect(all.find((item) => item.id === "video-av1-hdr-mp4-4320")).toMatchObject({
      height: 4320,
      codecs: av1Hdr.codec,
    });
  });
});

describe("labels", () => {
  const qualities = [
    { id: "137", qualityLabel: "1080p60", mimeType: 'video/mp4; codecs="avc1.640028"' },
  ] as StreamVariant[];

  it("uses YouTube's name rather than the raw height of a wide film", () => {
    expect(representationLabel({ id: "137", height: 960 }, qualities)).toBe("1080p60");
    expect(representationLabel({ id: "other", height: 960 }, qualities)).toBe("960p");
  });

  it("adds the codec only where asked", () => {
    expect(representationLabelWithCodec({ id: "137", height: 960 }, qualities, "x")).toBe("1080p60 (H.264)");
    expect(representationLabelWithCodec({ id: "other" }, [], "720p")).toBe("720p");
  });
});

describe("droppedLastAdaptationSet", () => {
  it("is a failure only when no set of that type is left", () => {
    expect(droppedLastAdaptationSet({ remainingAdaptationSets: [{}] })).toBe(false);
    expect(droppedLastAdaptationSet({ remainingAdaptationSets: [] })).toBe(true);
    expect(droppedLastAdaptationSet({})).toBe(true);
  });
});

describe("nearestSupportedQuality", () => {
  const row = (id: string, height: number, label = `${height}p`) => ({ id, height, qualityLabel: label }) as StreamVariant;
  const supported = [row("702", 4320, "4320p HDR"), row("701", 2160, "2160p HDR"), row("315", 2160), row("299", 1080)];

  it("stays at the chosen height instead of jumping to the top of the list", () => {
    expect(nearestSupportedQuality(row("337", 2160, "2160p HDR"), supported)?.height).toBe(2160);
  });

  it("doesn't turn a normal row into HDR", () => {
    expect(nearestSupportedQuality(row("x", 2160), supported)?.id).toBe("315");
  });

  it("has nothing to do without a chosen row", () => {
    expect(nearestSupportedQuality(undefined, supported)).toBeUndefined();
  });
});

describe("droppedLastAudioAdaptationSet", () => {
  it("is a failure when the last audio set drops but video sets remain", () => {
    expect(droppedLastAudioAdaptationSet({
      adaptationSet: { contentType: "audio", mimeType: "audio/webm" },
      remainingAdaptationSets: [{ contentType: "video", mimeType: "video/mp4" }],
    })).toBe(true);
  });

  it("is not a failure while another audio set remains", () => {
    expect(droppedLastAudioAdaptationSet({
      adaptationSet: { mimeType: "audio/webm" },
      remainingAdaptationSets: [{ mimeType: "audio/mp4" }, { mimeType: "video/mp4" }],
    })).toBe(false);
  });

  it("ignores a dropped video set", () => {
    expect(droppedLastAudioAdaptationSet({
      adaptationSet: { contentType: "video" },
      remainingAdaptationSets: [{ contentType: "audio" }],
    })).toBe(false);
  });
});

describe("isHdrRepresentation", () => {
  const qualities = [
    { id: "315", qualityLabel: "2160p", isHdr: false },
    { id: "337", qualityLabel: "2160p HDR", isHdr: true },
  ] as StreamVariant[];

  it("reads HDR from the playing representation's row", () => {
    expect(isHdrRepresentation({ id: "337", height: 2160 }, qualities)).toBe(true);
    expect(isHdrRepresentation({ id: "315", height: 2160 }, qualities)).toBe(false);
  });

  it("falls back to the label for an unlisted representation", () => {
    expect(isHdrRepresentation({ id: "999", height: 1080 }, qualities)).toBe(false);
    expect(isHdrRepresentation(null, qualities)).toBe(false);
    expect(isHdrRepresentation(undefined, qualities)).toBe(false);
  });
});
