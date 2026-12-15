import { describe, expect, it } from "vitest";
import {
  AUDIO_RESYNC_MIN_INTERVAL_MS,
  decideExternalAudioStall,
  decideExternalAudioSync,
  externalAudioRateForDrift,
  type ExternalAudioSyncInput,
} from "./externalAudioSync";

const settled: ExternalAudioSyncInput = {
  drift: 0,
  held: false,
  videoAdvancing: true,
  audioSeeking: false,
  audioReadyState: 4,
  msSinceLastRealign: 10_000,
};

const decide = (overrides: Partial<ExternalAudioSyncInput> = {}) =>
  decideExternalAudioSync({ ...settled, ...overrides });

describe("decideExternalAudioSync", () => {
  it("leaves a clock inside tolerance alone", () => {
    expect(decide()).toBe("steady");
    expect(decide({ drift: 0.2 })).toBe("steady");
    expect(decide({ drift: -0.2 })).toBe("steady");
    // Half a second used to count as "in tolerance" and was heard as late audio.
    expect(decide({ drift: 0.4 })).toBe("realign");
    expect(decide({ drift: -0.4 })).toBe("realign");
  });

  it("resumes a paused audio element instead of leaving the video silent", () => {
    // A rejected play() in a fresh pop-out window pauses the element inside
    // tolerance; calling that "steady" silenced the whole video.
    expect(decide({ audioPaused: true })).toBe("resume");
    expect(decide({ audioPaused: true, drift: 0.2 })).toBe("resume");
    expect(decide({ audioPaused: true, drift: -3 })).toBe("realign");
    expect(decide({ audioPaused: true, drift: 3 })).toBe("realign");
    expect(decide({ audioPaused: true, drift: 3, videoStarved: true })).toBe("hold");
    expect(decide({ audioPaused: true, drift: -3, audioReadyState: 1 })).toBe("resume");
  });

  it("holds instead of rewinding when the video has stopped advancing", () => {
    // The runaway this replaced: audio ahead -> rewind -> video still stuck ->
    // rewind again, replaying the same seconds of audio forever.
    expect(decide({ drift: 1.5, videoAdvancing: false })).toBe("hold");
    expect(decide({ drift: 30, videoAdvancing: false })).toBe("hold");
  });

  it("treats audio ahead of a healthy video as ordinary drift", () => {
    expect(decide({ drift: 1.5 })).toBe("realign");
  });

  it("keeps holding until the video has actually caught up", () => {
    expect(decide({ held: true, drift: 0.9 })).toBe("wait");
    expect(decide({ held: true, drift: 0.2 })).toBe("wait");
    expect(decide({ held: true, drift: 0.05 })).toBe("resume");
    expect(decide({ held: true, drift: -0.4 })).toBe("resume");
  });

  it("realigns audio that fell behind, once it can take the write", () => {
    expect(decide({ drift: -2 })).toBe("realign");
  });

  it("does not interrupt an element still recovering from the last correction", () => {
    // Each of these is a way the old loop cancelled its own in-flight fetch and
    // left the video playing silently after a seek, resume or quality switch.
    expect(decide({ drift: -2, msSinceLastRealign: AUDIO_RESYNC_MIN_INTERVAL_MS - 1 })).toBe("wait");
    expect(decide({ drift: -2, audioSeeking: true })).toBe("wait");
    expect(decide({ drift: -2, audioReadyState: 1 })).toBe("wait");
  });

  it("still holds a stalled video's audio even while rate-limited", () => {
    expect(decide({ drift: 3, videoAdvancing: false, msSinceLastRealign: 0 })).toBe("hold");
  });

  it("treats a starved video as not-advancing even if its clock moved recently", () => {
    // Right after a quality switch the progress sampler still reports the old
    // clock as advancing; readyState is the immediate signal that it is not.
    expect(decide({ drift: 0.4, videoStarved: true })).toBe("hold");
    expect(decide({ drift: 5, videoStarved: true, msSinceLastRealign: 0 })).toBe("hold");
  });

  it("releases a hold once a starved-but-advancing video catches up", () => {
    // Buffer-edge playback can advance at readyState 2 without another
    // playing event; holding caught-up audio would silence the video.
    expect(decide({ held: true, drift: 0.05, videoStarved: true })).toBe("resume");
    expect(decide({ held: true, drift: -0.4, videoStarved: true })).toBe("resume");
    expect(decide({ held: true, drift: 0.05, videoStarved: true, videoAdvancing: false })).toBe("wait");
    expect(decide({ held: true, drift: 0.4, videoStarved: true })).toBe("wait");
    expect(decide({ held: true, drift: 0.05, videoStarved: false })).toBe("resume");
  });

  it("still realigns audio that fell behind a starved video", () => {
    // Moving audio forward onto a stalled clock cannot loop: only rewinding
    // audio that ran ahead can.
    expect(decide({ drift: -2, videoStarved: true })).toBe("realign");
  });
});

describe("decideExternalAudioStall", () => {
  const stalled = {
    frozenMs: 3_000,
    videoAdvancedSeconds: 3,
    audioPaused: false,
    held: false,
    audioSeeking: false,
    recoveryAttempts: 0,
    maxRecoveryAttempts: 2,
  };

  it("reloads a frozen audio clock, then falls back when reloads run out", () => {
    expect(decideExternalAudioStall(stalled)).toBe("reload");
    expect(decideExternalAudioStall({ ...stalled, recoveryAttempts: 2 })).toBe("fallback");
  });

  it("does not act on a brief freeze or an intentionally paused element", () => {
    expect(decideExternalAudioStall({ ...stalled, frozenMs: 1_000 })).toBe("none");
    expect(decideExternalAudioStall({ ...stalled, videoAdvancedSeconds: 0.5 })).toBe("none");
    expect(decideExternalAudioStall({ ...stalled, audioPaused: true })).toBe("none");
    expect(decideExternalAudioStall({ ...stalled, held: true })).toBe("none");
    expect(decideExternalAudioStall({ ...stalled, audioSeeking: true })).toBe("none");
  });
});

describe("externalAudioRateForDrift", () => {
  it("closes audible drift quickly without a seek", () => {
    expect(externalAudioRateForDrift(1, 0)).toBe(1);
    expect(externalAudioRateForDrift(1, 0.2)).toBeCloseTo(0.94);
    expect(externalAudioRateForDrift(1, -0.2)).toBeCloseTo(1.06);
    expect(externalAudioRateForDrift(1, 2)).toBeCloseTo(0.88);
    expect(externalAudioRateForDrift(1.5, -2)).toBeCloseTo(1.62);
  });
});
