import { afterEach, describe, expect, it, vi } from "vitest";

import { codecRank, effectiveFallbackCodec, isMseDecodable } from "./codecPreference";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("codecRank", () => {
  it("ranks the lightest codec first: AV1, then VP9, then H.264, then unknown", () => {
    expect(codecRank('video/mp4; codecs="av01.0.05M.08"')).toBe(0);
    expect(codecRank('video/webm; codecs="vp09.00.10.08"')).toBe(1);
    expect(codecRank('video/mp4; codecs="avc1.4d401f"')).toBe(2);
    expect(codecRank("video/quicktime")).toBe(3);
    expect(codecRank(null)).toBe(3);
  });
});

describe("isMseDecodable", () => {
  it("rules out only what MSE refuses, spelling out the vp9 shorthand first", () => {
    const asked: string[] = [];
    vi.stubGlobal("MediaSource", {
      isTypeSupported: (mime: string) => {
        asked.push(mime);
        return !mime.includes("av01");
      },
    });
    expect(isMseDecodable('video/mp4; codecs="av01.0.05M.08"')).toBe(false);
    expect(isMseDecodable('video/webm; codecs="vp9"')).toBe(true);
    expect(asked[1]).toContain("vp09.00.10.08");
  });

  it("rules nothing out without MSE to ask", () => {
    vi.stubGlobal("MediaSource", undefined);
    expect(isMseDecodable('video/mp4; codecs="av01.0.05M.08"')).toBe(true);
    expect(isMseDecodable(null)).toBe(true);
  });
});

describe("effectiveFallbackCodec", () => {
  it("uses the chosen fallback when it differs from the preferred codec", () => {
    expect(effectiveFallbackCodec("H.264", "AV1")).toBe("AV1");
  });

  it("never returns the preferred codec, walking lightest first on Auto", () => {
    expect(effectiveFallbackCodec("H.264", "H.264")).toBe("AV1");
    expect(effectiveFallbackCodec("VP9", "Auto")).toBe("AV1");
    expect(effectiveFallbackCodec("AV1", "Auto")).toBe("VP9");
    expect(effectiveFallbackCodec("Auto", "Auto")).toBe("AV1");
  });
});
