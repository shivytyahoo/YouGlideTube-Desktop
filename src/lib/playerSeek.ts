/** Seeks whichever player is mounted, in this window or the pop-out. */
export const seekToTime = (seconds: number) => {
  window.dispatchEvent(new CustomEvent("player-seek", { detail: { time: seconds } }));
};

/** The watch player's own video. A card or a Short can have a video of its own on the page too. */
export const PLAYER_VIDEO = "[data-player-content] video";

/** The watch player's separate audio element, when playback uses one. Scoped like the video: the music dock has an audio element of its own, and gating a handoff on that one stalls the swap. */
export const PLAYER_AUDIO = "[data-player-content] audio";

/**
 * Seeks the video player once a freshly opened video knows its duration: the
 * element only accepts a seek after that, so this polls briefly after navigation.
 */
export function seekWhenVideoReady(seconds: number): void {
  let attempts = 0;
  const tick = () => {
    attempts += 1;
    const video = document.querySelector<HTMLVideoElement>(PLAYER_VIDEO);
    if (video && Number.isFinite(video.duration) && video.duration > 0) {
      seekToTime(seconds);
      return;
    }
    if (attempts < 20) window.setTimeout(tick, 300);
  };
  window.setTimeout(tick, 400);
}
