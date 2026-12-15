import type { AudioTrack } from "../types/video";

/** The fields of a dash.js audio track the choice reads. */
export interface DashAudioTrackInfo {
  id?: string;
  index?: number;
  lang?: string;
  labels?: Array<{ text?: string }>;
  roles?: Array<{ value?: string }>;
}

/**
 * The dash.js audio track matching the one chosen in the menu. The synthetic
 * manifest names each adaptation set after our track id, and a SABR manifest
 * after its own key, so id, language and label are tried in that order.
 *
 * When nothing matches, the main track (or the first) is still returned:
 * returning nothing left dash.js on whatever it had — or on no audio track
 * at all — and the video played silent.
 */
export function chooseDashAudioTrack<T extends DashAudioTrackInfo>(
  dashAudioTracks: T[],
  selected: AudioTrack | null,
): T | null {
  if (dashAudioTracks.length === 0) return null;

  const mainTrack =
    dashAudioTracks.find((track) => (track.roles || []).some((role) => role.value === "main")) ||
    dashAudioTracks[0]!;
  if (!selected) return mainTrack;

  const selectedId = selected.id.toLowerCase();
  const selectedLang = (selected.languageCode || "").toLowerCase();
  const selectedLabel = selected.label.toLowerCase();
  const trackLabel = (track: T) =>
    (track.labels || [])
      .map((label) => label.text || "")
      .filter(Boolean)
      .join(" ")
      .toLowerCase();

  return (
    dashAudioTracks.find((track) => String(track.id || "").toLowerCase().includes(selectedId)) ||
    dashAudioTracks.find(
      (track) => selectedLang && String(track.lang || "").toLowerCase() === selectedLang,
    ) ||
    dashAudioTracks.find(
      (track) => selectedLabel && trackLabel(track).includes(selectedLabel),
    ) ||
    mainTrack
  );
}
