import { useLayoutEffect, useMemo, useState, type RefObject } from "react";

import type { VideoFit } from "../store/usePlayerStore";
import { videoFitGeometry, type VideoFitGeometry } from "./videoFit";

export interface VideoDimensions {
  width: number;
  height: number;
}

interface MeasuredVideo extends VideoDimensions {
  key: string;
}

function readFrameSize(element: HTMLElement | null): VideoDimensions {
  return {
    width: element?.clientWidth ?? 0,
    height: element?.clientHeight ?? 0,
  };
}

function readVideoSize(video: HTMLVideoElement | null): VideoDimensions {
  return {
    width: video?.videoWidth ?? 0,
    height: video?.videoHeight ?? 0,
  };
}

function sameSize(a: VideoDimensions, b: VideoDimensions): boolean {
  return a.width === b.width && a.height === b.height;
}

/**
 * Keeps resize geometry in step with the real player frame and the decoded
 * video. A ResizeObserver covers window, theater, fullscreen and pop-out
 * resizing; the media `resize` event covers quality/rung changes whose
 * decoded dimensions change. The selected variant's dimensions are only a
 * pre-metadata fallback — decoded dimensions win as soon as they exist.
 */
export function useVideoFitGeometry(
  mode: VideoFit,
  frameRef: RefObject<HTMLElement | null>,
  videoRef: RefObject<HTMLVideoElement | null>,
  videoKey: string,
  fallbackVideoSize?: { width?: number | null; height?: number | null } | null,
): { geometry: VideoFitGeometry; frameSize: VideoDimensions; videoSize: VideoDimensions } {
  const [frameSize, setFrameSize] = useState<VideoDimensions>({ width: 0, height: 0 });
  const [measuredVideo, setMeasuredVideo] = useState<MeasuredVideo>({
    key: videoKey,
    width: 0,
    height: 0,
  });

  useLayoutEffect(() => {
    const frame = frameRef.current;
    const measure = () => {
      const next = readFrameSize(frame);
      setFrameSize((current) => (sameSize(current, next) ? current : next));
    };
    measure();
    if (!frame || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [frameRef]);

  useLayoutEffect(() => {
    const video = videoRef.current;
    const measure = () => {
      const next = readVideoSize(video);
      setMeasuredVideo((current) =>
        current.key === videoKey && sameSize(current, next)
          ? current
          : { key: videoKey, ...next },
      );
    };
    measure();
    if (!video) return undefined;
    video.addEventListener("loadedmetadata", measure);
    video.addEventListener("resize", measure);
    return () => {
      video.removeEventListener("loadedmetadata", measure);
      video.removeEventListener("resize", measure);
    };
  }, [videoKey, videoRef]);

  const fallbackWidth = fallbackVideoSize?.width ?? 0;
  const fallbackHeight = fallbackVideoSize?.height ?? 0;
  const videoSize = useMemo<VideoDimensions>(() => {
    if (measuredVideo.key === videoKey && measuredVideo.width > 0 && measuredVideo.height > 0) {
      return measuredVideo;
    }
    return { width: fallbackWidth, height: fallbackHeight };
  }, [fallbackHeight, fallbackWidth, measuredVideo, videoKey]);

  const geometry = useMemo(
    () =>
      videoFitGeometry(
        mode,
        frameSize.width,
        frameSize.height,
        videoSize.width,
        videoSize.height,
      ),
    [frameSize.height, frameSize.width, mode, videoSize.height, videoSize.width],
  );

  return { geometry, frameSize, videoSize };
}
