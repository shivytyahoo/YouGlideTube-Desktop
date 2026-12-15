// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { applyMediaMuteState } from "./mediaMute";

const elements = () => ({
  video: document.createElement("video"),
  audio: document.createElement("audio"),
});

describe("applyMediaMuteState", () => {
  it("keeps a warming-up pop-out silent on both elements", () => {
    const { video, audio } = elements();
    // Handoff silence folds into effectiveMuted even though the viewer has
    // not muted and the volume is up.
    applyMediaMuteState(video, audio, {
      usesExternalAudio: true,
      effectiveMuted: true,
      outputVolume: 0.8,
      volume: 0.8,
    });
    expect(video.muted).toBe(true);
    expect(video.volume).toBe(0);
    expect(audio.muted).toBe(true);
    expect(audio.volume).toBe(0);
  });

  it("hard-mutes the video and frees the audio element in external-audio playback", () => {
    const { video, audio } = elements();
    applyMediaMuteState(video, audio, {
      usesExternalAudio: true,
      effectiveMuted: false,
      outputVolume: 0.5,
      volume: 0.5,
    });
    expect(video.muted).toBe(true);
    expect(video.volume).toBe(0);
    expect(audio.muted).toBe(false);
    expect(audio.volume).toBe(0.5);
  });

  it("carries sound on the video element when there is no separate audio", () => {
    const { video, audio } = elements();
    applyMediaMuteState(video, audio, {
      usesExternalAudio: false,
      effectiveMuted: false,
      outputVolume: 0.5,
      volume: 0.5,
    });
    expect(video.muted).toBe(false);
    expect(video.volume).toBe(0.5);
  });

  it("mutes at zero volume even without an explicit mute", () => {
    const { video, audio } = elements();
    applyMediaMuteState(video, audio, {
      usesExternalAudio: false,
      effectiveMuted: false,
      outputVolume: 0,
      volume: 0,
    });
    expect(video.muted).toBe(true);
    expect(audio.muted).toBe(true);
  });
});
