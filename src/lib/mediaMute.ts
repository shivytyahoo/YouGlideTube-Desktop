/**
 * The one writer of volume/muted on the player's media elements.
 *
 * Three different things can silence playback — the viewer's mute, a
 * SponsorBlock mute segment, and a pop-out warm-up that must stay silent
 * while the main window is still playing out loud — and they combine into a
 * single effective mute. When a second effect also wrote these properties
 * from the viewer's mute alone, it unmuted the warming-up pop-out (double
 * audio) and broke SponsorBlock mute, depending on which effect ran last.
 */

export interface MediaMuteState {
  /** The separate `<audio>` element carries the sound; the video stays hard-muted. */
  usesExternalAudio: boolean;
  /** Viewer mute, SponsorBlock mute and handoff silence combined. */
  effectiveMuted: boolean;
  /** Volume reaching the element, after loudness scaling. */
  outputVolume: number;
  /** The viewer's chosen volume, before scaling. */
  volume: number;
}

type MutableMediaElement = Pick<HTMLMediaElement, "volume" | "muted">;

export function applyMediaMuteState(
  video: MutableMediaElement | null,
  audio: MutableMediaElement | null,
  state: MediaMuteState,
): void {
  const { usesExternalAudio, effectiveMuted, outputVolume, volume } = state;
  if (video) {
    video.volume = usesExternalAudio || effectiveMuted ? 0 : outputVolume;
    video.muted = usesExternalAudio || effectiveMuted || volume === 0;
  }
  if (audio) {
    audio.volume = effectiveMuted ? 0 : outputVolume;
    audio.muted = effectiveMuted || volume === 0;
  }
}
