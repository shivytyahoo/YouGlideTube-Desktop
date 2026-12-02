import { describe, expect, it } from "vitest";
import { VIDEO_FIT_CLASS, VIDEO_FIT_SCALE, VIDEO_FITS } from "./videoFit";

describe("videoFit modes", () => {
  it("gives every mode an object-fit class and a scale", () => {
    for (const fit of VIDEO_FITS) {
      expect(VIDEO_FIT_CLASS[fit]).toMatch(/^object-/);
      expect(VIDEO_FIT_SCALE[fit]).toBeGreaterThan(0);
    }
  });

  it("shows the whole video for Fit, with no magnification", () => {
    expect(VIDEO_FIT_CLASS.fit).toBe("object-contain");
    expect(VIDEO_FIT_SCALE.fit).toBe(1);
  });

  it("stretches the video to the frame for Fill, with no magnification", () => {
    expect(VIDEO_FIT_CLASS.fill).toBe("object-fill");
    expect(VIDEO_FIT_SCALE.fill).toBe(1);
  });

  it("magnifies the fit picture for Zoom so it crops even when the frame already matches the video's shape", () => {
    // Regression test for the 1.0.5 blind spot: Zoom used to rely on
    // object-cover alone, which renders identically to Fit for a 16:9 video
    // in the 16:9 frame (or full screen on a 16:9 display), so the option
    // looked broken. A scale above 1 guarantees a visible crop there.
    expect(VIDEO_FIT_SCALE.zoom).toBe(2);
    expect(VIDEO_FIT_SCALE.zoom).toBeGreaterThan(VIDEO_FIT_SCALE.fit);
  });

  it("zooms the fit picture rather than cropping twice", () => {
    // object-cover on top of the 2x magnification would crop a non-16:9
    // video twice; the fit surface keeps the zoom to a single crop.
    expect(VIDEO_FIT_CLASS.zoom).toBe("object-contain");
  });
});
