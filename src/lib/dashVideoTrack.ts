import { codecRank } from "./codecPreference";
import { codecMatches, videoCodecLabel } from "./settings/playerRuntime";
import type { StreamVariant } from "../types/video";

export interface DashVideoTrack {
  id?: string | null;
  codec?: string | null;
  mimeType?: string | null;
  bitrateList?: Array<{ id?: string | null; width?: number; height?: number; bandwidth?: number; codecs?: string; mimeType?: string }>;
}

interface RepresentationRef {
  id?: string | number | null;
  height?: number;
  codecs?: string | null;
  mimeType?: string | null;
}

const isHdrTrack = (track: DashVideoTrack) => (track.id ?? "").includes("-hdr");

const topHeight = (track: DashVideoTrack) =>
  Math.max(0, ...(track.bitrateList ?? []).map((representation) => representation.height ?? 0));

/**
 * The set Auto climbs in. The generated manifest carries one video set (the
 * Lite ladder), so this normally names that set; with several sets the SDR
 * set reaching the highest resolution wins, ties going to an explicit
 * preferred codec, then an explicit fallback codec, then to the lightest
 * codec (AV1, then VP9, then H.264).
 */
export function pickAutoVideoTrack(
  tracks: DashVideoTrack[],
  preferredCodec: string,
  fallbackCodec = "Auto",
): DashVideoTrack | null {
  const sdr = tracks.filter((track) => !isHdrTrack(track));
  const pool = sdr.length > 0 ? sdr : tracks;
  const top = Math.max(0, ...pool.map(topHeight));
  const order = (track: DashVideoTrack) =>
    (preferredCodec !== "Auto" && codecMatches(track.codec, preferredCodec)
      ? 0
      : fallbackCodec !== "Auto" && codecMatches(track.codec, fallbackCodec)
        ? 10
        : 20) + codecRank(track.codec);
  return pool.filter((track) => topHeight(track) === top).sort((left, right) => order(left) - order(right))[0] ?? null;
}

/** Where to move so ABR takes over in the Auto set; null when it is already playing there. */
export function autoRepresentationToSwitchTo(
  autoTrack: DashVideoTrack | null,
  current: RepresentationRef | null | undefined,
): string | null {
  const list = autoTrack?.bitrateList ?? [];
  if (list.length === 0 || !current || list.some((item) => item.id === String(current.id))) return null;
  const nearest = [...list].sort(
    (left, right) =>
      Math.abs((left.height ?? 0) - (current.height ?? 0)) - Math.abs((right.height ?? 0) - (current.height ?? 0)),
  )[0];
  return nearest?.id ?? null;
}

/**
 * Every representation in every set. dash.js's own lists only cover the set it
 * is playing, and a manual pick can cross sets.
 */
export function allVideoRepresentations(tracks: DashVideoTrack[]) {
  return tracks.flatMap((track) =>
    (track.bitrateList ?? [])
      .filter((item): item is typeof item & { id: string } => !!item.id)
      .map((item) => ({
        id: item.id,
        height: item.height,
        width: item.width,
        bandwidth: item.bandwidth,
        // One set can mix containers per rung (the Lite ladder), so the
        // representation's own codec wins over the set's.
        codecs: item.codecs ?? track.codec ?? undefined,
        mimeType: item.mimeType ?? track.mimeType ?? undefined,
      })),
  );
}

/**
 * What plays when the chosen row can't be decoded here, such as a preference that
 * landed on HDR VP9 in WebKit: the nearest height, rather than the top of a list
 * that starts at 8K.
 */
export function nearestSupportedQuality(
  chosen: StreamVariant | undefined,
  supported: StreamVariant[],
): StreamVariant | undefined {
  if (!chosen) return undefined;
  return [...supported]
    .filter((quality) => !quality.qualityLabel?.includes("HDR") || chosen.qualityLabel?.includes("HDR"))
    .sort((left, right) => Math.abs((left.height ?? 0) - (chosen.height ?? 0)) - Math.abs((right.height ?? 0) - (chosen.height ?? 0)))[0];
}

const variantFor = (representation: RepresentationRef, qualities: StreamVariant[]) =>
  qualities.find((quality) => quality.id === String(representation.id));

/**
 * YouTube's name for a representation. Its raw height gives "960p" for a 2:1 film
 * that YouTube and the quality menu call 1080p.
 */
export function representationLabel(representation: RepresentationRef, qualities: StreamVariant[]): string {
  return variantFor(representation, qualities)?.qualityLabel ?? `${representation.height ?? 0}p`;
}

export function representationLabelWithCodec(
  representation: RepresentationRef,
  qualities: StreamVariant[],
  fallbackLabel: string,
): string {
  const variant = variantFor(representation, qualities);
  const label = variant?.qualityLabel ?? (representation.height ? `${representation.height}p` : fallbackLabel);
  const codec = videoCodecLabel(variant?.mimeType ?? representation.codecs ?? representation.mimeType);
  return codec ? `${label} (${codec})` : label;
}

export function droppedLastAdaptationSet(event: unknown): boolean {
  const remaining = (event as { remainingAdaptationSets?: unknown[] } | null)?.remainingAdaptationSets;
  return !remaining || remaining.length === 0;
}

type AdaptationSetLike = {
  contentType?: unknown;
  mimeType?: unknown;
  type?: unknown;
};

const isAudioAdaptationSet = (set: unknown): boolean => {
  const candidate = set as AdaptationSetLike | null;
  if (!candidate) return false;
  return (
    candidate.contentType === "audio" ||
    candidate.type === "audio" ||
    (typeof candidate.mimeType === "string" && candidate.mimeType.startsWith("audio/"))
  );
};

/**
 * The last audio adaptation set was dropped for lack of capabilities while
 * video sets remain. That is not a playable stream: dash.js would continue
 * with picture only, so the player must fall back instead of going silent.
 */
export function droppedLastAudioAdaptationSet(event: unknown): boolean {
  const payload = event as {
    adaptationSet?: unknown;
    remainingAdaptationSets?: unknown[];
  } | null;
  if (!isAudioAdaptationSet(payload?.adaptationSet)) return false;
  const remaining = payload?.remainingAdaptationSets;
  return !remaining || !remaining.some(isAudioAdaptationSet);
}

/** The quality row a playing representation corresponds to, if it is listed. */
export function variantForRepresentation(
  representation: RepresentationRef | null | undefined,
  qualities: StreamVariant[],
): StreamVariant | undefined {
  if (!representation) return undefined;
  return variantFor(representation, qualities);
}

/**
 * Whether the representation actually playing is HDR, from its quality row
 * when listed and from its label otherwise — never from the row the viewer
 * selected, which Auto may not be playing yet (or any more).
 */
export function isHdrRepresentation(
  representation: RepresentationRef | null | undefined,
  qualities: StreamVariant[],
): boolean {
  const variant = variantForRepresentation(representation, qualities);
  if (variant) return !!variant.isHdr || !!variant.qualityLabel?.includes("HDR");
  return !!representation && representationLabel(representation, qualities).includes("HDR");
}
