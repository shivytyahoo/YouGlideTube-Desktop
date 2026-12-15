import type { VideoFit } from "../store/usePlayerStore";

export const VIDEO_FITS: readonly VideoFit[] = ["fit", "fill", "zoom"];

export const VIDEO_FIT_LABELS = {
  fit: "player_resize_fit",
  fill: "player_resize_fill",
  zoom: "player_resize_zoom",
} as const satisfies Record<VideoFit, string>;

export const VIDEO_FIT_CLASS: Record<VideoFit, string> = {
  fit: "object-contain",
  // Fill is a centred cover crop, never a stretch: the picture keeps its
  // exact aspect ratio and only the minimum overflow on one axis is hidden.
  fill: "object-cover",
  // Zoom starts from that same cover geometry. The transform below adds
  // only the magnification still needed to reach a 2x picture over Fit, so
  // an extreme mismatch is not cropped twice.
  zoom: "object-cover",
};

export interface VideoFitGeometry {
  /** CSS object-fit for the video element. */
  objectFit: "contain" | "cover";
  /** Rendered picture scale relative to the video's intrinsic pixels. */
  scale: number;
  /** Extra centred transform scale on top of the object-fit rendering. */
  transformScale: number;
  renderedWidth: number;
  renderedHeight: number;
  /** Centred picture position relative to the frame; negative means cropped. */
  offsetX: number;
  offsetY: number;
  /** Total picture pixels hidden by the frame on each axis. */
  cropX: number;
  cropY: number;
}

const FALLBACK_FRAME = { width: 16, height: 9 } as const;
const FALLBACK_VIDEO = { width: 16, height: 9 } as const;

/** Zoom's target magnification over the whole-picture Fit rendering. */
export const VIDEO_ZOOM_MAGNIFICATION = 2;

function positiveDimension(value: number, fallback: number): number {
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/**
 * Exact resize geometry from the actual player frame and video dimensions.
 *
 * Fit uses min(frameW/videoW, frameH/videoH), so the whole picture is visible.
 * Fill uses max(frameW/videoW, frameH/videoH), so the frame is covered with
 * the smallest possible centred crop. Zoom is the larger of Fill and a 2x
 * magnification of Fit: matching shapes get a real 2x zoom, while a vertical
 * video in a wide frame (or the reverse) stops at Fill instead of applying a
 * blind extra 2x crop on top of the crop Fill already needed. Every mode
 * scales both axes by the same factor, so none of them can distort the video.
 */
export function videoFitGeometry(
  mode: VideoFit,
  frameWidth: number,
  frameHeight: number,
  videoWidth: number,
  videoHeight: number,
): VideoFitGeometry {
  const frameW = positiveDimension(frameWidth, FALLBACK_FRAME.width);
  const frameH = positiveDimension(frameHeight, FALLBACK_FRAME.height);
  const videoW = positiveDimension(videoWidth, FALLBACK_VIDEO.width);
  const videoH = positiveDimension(videoHeight, FALLBACK_VIDEO.height);

  const fitScale = Math.min(frameW / videoW, frameH / videoH);
  const fillScale = Math.max(frameW / videoW, frameH / videoH);
  const scale =
    mode === "fit"
      ? fitScale
      : mode === "fill"
        ? fillScale
        : Math.max(fillScale, fitScale * VIDEO_ZOOM_MAGNIFICATION);
  const objectFit = mode === "fit" ? "contain" : "cover";
  const objectFitScale = mode === "fit" ? fitScale : fillScale;
  const renderedWidth = videoW * scale;
  const renderedHeight = videoH * scale;

  return {
    objectFit,
    scale,
    transformScale: scale / objectFitScale,
    renderedWidth,
    renderedHeight,
    offsetX: (frameW - renderedWidth) / 2,
    offsetY: (frameH - renderedHeight) / 2,
    cropX: Math.max(0, renderedWidth - frameW),
    cropY: Math.max(0, renderedHeight - frameH),
  };
}

export function isVideoFit(value: unknown): value is VideoFit {
  return value === "fit" || value === "fill" || value === "zoom";
}
