import { describe, expect, it } from "vitest";
import { chooseDashAudioTrack, type DashAudioTrackInfo } from "./dashAudioTrack";
import type { AudioTrack } from "../types/video";

const selected = (id: string, languageCode: string, label: string): AudioTrack =>
  ({ id, languageCode, label }) as AudioTrack;

const tracks: DashAudioTrackInfo[] = [
  { id: "audio-es.1-140", lang: "es", labels: [{ text: "Spanish" }], roles: [{ value: "alternate" }] },
  { id: "audio-en.4-140", lang: "en", labels: [{ text: "English original" }], roles: [{ value: "main" }] },
];

describe("chooseDashAudioTrack", () => {
  it("matches the chosen track by id, then language, then label", () => {
    expect(chooseDashAudioTrack(tracks, selected("es.1-140", "es", "Spanish"))?.id).toBe(
      "audio-es.1-140",
    );
    expect(chooseDashAudioTrack(tracks, selected("other", "es", "Spanish"))?.id).toBe(
      "audio-es.1-140",
    );
    expect(chooseDashAudioTrack(tracks, selected("other", "fr", "Spanish"))?.id).toBe(
      "audio-es.1-140",
    );
  });

  it("still picks the main track when nothing matches, instead of no audio", () => {
    expect(chooseDashAudioTrack(tracks, selected("other", "fr", "French"))?.id).toBe(
      "audio-en.4-140",
    );
    expect(chooseDashAudioTrack(tracks, null)?.id).toBe("audio-en.4-140");
  });

  it("returns null only when the manifest has no audio track", () => {
    expect(chooseDashAudioTrack([], selected("en.4-140", "en", "English"))).toBeNull();
  });
});
