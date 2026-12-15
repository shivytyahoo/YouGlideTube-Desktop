import { describe, expect, it } from "vitest";
import {
  VIDEO_FIT_CLASS,
  VIDEO_FITS,
  isVideoFit,
  videoFitGeometry,
} from "./videoFit";

const FRAME_16_9 = { width: 1920, height: 1080 };

function expectNoDistortion(
  geometry: ReturnType<typeof videoFitGeometry>,
  videoWidth: number,
  videoHeight: number,
) {
  expect(geometry.renderedWidth / geometry.renderedHeight).toBeCloseTo(
    videoWidth / videoHeight,
    10,
  );
  expect(geometry.renderedWidth).toBeCloseTo(videoWidth * geometry.scale, 8);
  expect(geometry.renderedHeight).toBeCloseTo(videoHeight * geometry.scale, 8);
}

describe("videoFit modes", () => {
  it("gives every mode an object-fit class", () => {
    for (const fit of VIDEO_FITS) {
      expect(VIDEO_FIT_CLASS[fit]).toMatch(/^object-/);
    }
  });

  it("shows the whole video for Fit, centred on black bars", () => {
    const geometry = videoFitGeometry("fit", FRAME_16_9.width, FRAME_16_9.height, 1440, 1080);
    expect(VIDEO_FIT_CLASS.fit).toBe("object-contain");
    expect(geometry.objectFit).toBe("contain");
    expect(geometry.scale).toBe(1);
    expect(geometry.transformScale).toBe(1);
    expect(geometry.renderedWidth).toBe(1440);
    expect(geometry.renderedHeight).toBe(1080);
    expect(geometry.offsetX).toBe(240);
    expect(geometry.offsetY).toBe(0);
    expect(geometry.cropX).toBe(0);
    expect(geometry.cropY).toBe(0);
  });

  it("fills by centred minimum crop instead of stretching", () => {
    const geometry = videoFitGeometry("fill", FRAME_16_9.width, FRAME_16_9.height, 1440, 1080);
    expect(VIDEO_FIT_CLASS.fill).toBe("object-cover");
    expect(geometry.objectFit).toBe("cover");
    expect(geometry.scale).toBeCloseTo(4 / 3);
    expect(geometry.transformScale).toBe(1);
    expect(geometry.renderedWidth).toBe(1920);
    expect(geometry.renderedHeight).toBe(1440);
    expect(geometry.offsetX).toBe(0);
    expect(geometry.offsetY).toBe(-180);
    expect(geometry.cropX).toBe(0);
    expect(geometry.cropY).toBe(360);
    expectNoDistortion(geometry, 1440, 1080);
  });

  it("makes Fill identical to Fit when the frame already matches the video", () => {
    const fill = videoFitGeometry("fill", FRAME_16_9.width, FRAME_16_9.height, 1280, 720);
    const fit = videoFitGeometry("fit", FRAME_16_9.width, FRAME_16_9.height, 1280, 720);
    expect({ ...fill, objectFit: fit.objectFit }).toEqual(fit);
    expect(fill.cropX).toBe(0);
    expect(fill.cropY).toBe(0);
  });

  it("zooms a matching 16:9 picture to exactly 2x Fit", () => {
    const geometry = videoFitGeometry("zoom", FRAME_16_9.width, FRAME_16_9.height, 1920, 1080);
    expect(VIDEO_FIT_CLASS.zoom).toBe("object-cover");
    expect(geometry.scale).toBe(2);
    expect(geometry.transformScale).toBe(2);
    expect(geometry.renderedWidth).toBe(3840);
    expect(geometry.renderedHeight).toBe(2160);
    expect(geometry.offsetX).toBe(-960);
    expect(geometry.offsetY).toBe(-540);
    expectNoDistortion(geometry, 1920, 1080);
  });

  it("zooms a 4:3 video to 2x Fit without applying Fill's crop twice", () => {
    const geometry = videoFitGeometry("zoom", FRAME_16_9.width, FRAME_16_9.height, 1440, 1080);
    expect(geometry.scale).toBe(2);
    // Cover already supplies 4/3 of the magnification; only 1.5x remains.
    expect(geometry.transformScale).toBeCloseTo(1.5);
    expect(geometry.renderedWidth).toBe(2880);
    expect(geometry.renderedHeight).toBe(2160);
    expect(geometry.offsetX).toBe(-480);
    expect(geometry.offsetY).toBe(-540);
    expectNoDistortion(geometry, 1440, 1080);
  });

  it("stops Zoom at Fill for a vertical video in a wide frame", () => {
    const fill = videoFitGeometry("fill", FRAME_16_9.width, FRAME_16_9.height, 1080, 1920);
    const zoom = videoFitGeometry("zoom", FRAME_16_9.width, FRAME_16_9.height, 1080, 1920);
    expect(zoom).toEqual(fill);
    expect(zoom.transformScale).toBe(1);
    expect(zoom.renderedWidth).toBe(1920);
    expect(zoom.renderedHeight).toBeCloseTo(3413.333333);
    expect(zoom.cropX).toBe(0);
    expect(zoom.cropY).toBeCloseTo(2333.333333);
    expectNoDistortion(zoom, 1080, 1920);
  });

  it("handles ultrawide and square videos in wide and vertical frames", () => {
    const ultrawideFill = videoFitGeometry("fill", 1920, 1080, 2560, 1080);
    expect(ultrawideFill.renderedWidth).toBeCloseTo(2560);
    expect(ultrawideFill.renderedHeight).toBe(1080);
    expect(ultrawideFill.cropX).toBe(640);
    expect(ultrawideFill.cropY).toBe(0);
    expectNoDistortion(ultrawideFill, 2560, 1080);

    const squareZoom = videoFitGeometry("zoom", 1080, 1920, 1080, 1080);
    expect(squareZoom.scale).toBe(2);
    expect(squareZoom.transformScale).toBeCloseTo(9 / 8);
    expect(squareZoom.renderedWidth).toBe(2160);
    expect(squareZoom.renderedHeight).toBe(2160);
    expect(squareZoom.cropX).toBe(1080);
    expect(squareZoom.cropY).toBe(240);
    expectNoDistortion(squareZoom, 1080, 1080);
  });

  it("recomputes from the actual frame when the window shape changes", () => {
    const wide = videoFitGeometry("fill", 1920, 1080, 1440, 1080);
    const tall = videoFitGeometry("fill", 1080, 1920, 1440, 1080);
    expect(wide.cropY).toBeGreaterThan(0);
    expect(wide.cropX).toBe(0);
    expect(tall.cropX).toBeGreaterThan(0);
    expect(tall.cropY).toBe(0);
    expect(tall.renderedWidth).toBeCloseTo(2560);
    expect(tall.renderedHeight).toBe(1920);
  });

  it("falls back safely before frame or video dimensions are known", () => {
    for (const mode of VIDEO_FITS) {
      const geometry = videoFitGeometry(mode, 0, Number.NaN, 0, -1);
      expect(Number.isFinite(geometry.scale)).toBe(true);
      expect(geometry.renderedWidth).toBeGreaterThan(0);
      expect(geometry.renderedHeight).toBeGreaterThan(0);
    }
  });

  it("recognises only the shipped resize modes", () => {
    expect(isVideoFit("fit")).toBe(true);
    expect(isVideoFit("fill")).toBe(true);
    expect(isVideoFit("zoom")).toBe(true);
    expect(isVideoFit("stretch")).toBe(false);
    expect(isVideoFit(null)).toBe(false);
  });
});
