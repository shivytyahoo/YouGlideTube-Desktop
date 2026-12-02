import type { VideoFit } from "../store/usePlayerStore";

export const VIDEO_FITS: readonly VideoFit[] = ["fit", "fill", "zoom"];

export const VIDEO_FIT_LABELS = {
  fit: "player_resize_fit",
  fill: "player_resize_fill",
  zoom: "player_resize_zoom",
} as const satisfies Record<VideoFit, string>;

export const VIDEO_FIT_CLASS: Record<VideoFit, string> = {
  fit: "object-contain",
  fill: "object-fill",
  // Zoom magnifies the fit picture (see VIDEO_FIT_SCALE) instead of cropping
  // with object-cover: cover on top of the magnification would crop a
  // non-16:9 video twice, and cover alone is a no-op when the frame already
  // matches the video's shape.
  zoom: "object-contain",
};

/**
 * Magnification applied to the video on top of the fit. Zoom cannot rely on
 * object-fit alone: when the frame already matches the video's shape — a 16:9
 * video in the 16:9 watch frame, or full screen on a 16:9 display — cover
 * renders identically to contain, so the option looked broken. Magnifying the
 * fit picture crops it through the frame instead, which differs for every
 * video. 2x matches the Android app's zoom mode.
 */
export const VIDEO_FIT_SCALE: Record<VideoFit, number> = {
  fit: 1,
  fill: 1,
  zoom: 2,
};
