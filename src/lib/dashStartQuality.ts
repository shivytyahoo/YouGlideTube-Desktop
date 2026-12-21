import { pickAutoVideoTrack, type DashVideoTrack } from "./dashVideoTrack";
import { profileStorage } from "./storage/profileStorage";
import type { StreamVariant } from "../types/video";

/**
 * The Lite player's bandwidth meter and Auto policy, hand-written for dash.js.
 *
 * The raw segment throughput is burst-inflated: the first chunk of a fetch
 * arrives in a burst, so one sample can claim far more than the link
 * sustains. Auto then climbs to a rung the link cannot hold and stalls its
 * way back down. Lite caps the reported estimate at 1.5x the median
 * throughput of the last few completed transfers (one burst sample cannot
 * move a median), with a hard ceiling no Auto rung needs. Tiny or instant
 * transfers are ignored as samples — they measure cache speed, not the link.
 *
 * Auto starts from a seed: last session's measured estimate clamped to
 * 100 kbps–3 Mbps, or a modest 1 Mbps with no seed yet, and climbs on live
 * measurement. ABR may use at most 70% of the capped estimate, and a climb
 * is only allowed once 30 s is banked (the player enforces that gate when
 * it refreshes the ceiling); a step down is never gated.
 */
const WINDOW_SAMPLES = 5;
const MIN_SAMPLES = 3;
const MIN_SAMPLE_BYTES = 128 * 1024;
const MIN_SAMPLE_MS = 30;
const FLOOR_KBPS = 500;
const CEILING_KBPS = 60_000;
const SEED_MIN_KBPS = 100;
const SEED_MAX_KBPS = 3_000;
const SEED_DEFAULT_KBPS = 1_000;
/** Buffered seconds Auto must hold before its ceiling may rise. */
export const AUTO_CLIMB_BUFFER_SECONDS = 30;
/** The fraction of the capped estimate Auto may use. */
export const AUTO_BANDWIDTH_FRACTION = 0.7;

const MEASURED_SPEED_KEY = "dash_measured_speed_kbps";

const samplesKbps: number[] = [];

function storedEstimateKbps(): number | null {
  try {
    const raw = profileStorage.getItem(MEASURED_SPEED_KEY);
    if (!raw) return null;
    const value = Number(raw.split(":")[0]);
    if (!Number.isFinite(value) || value <= 0) return null;
    return Math.min(value, CEILING_KBPS);
  } catch {
    return null;
  }
}

/** Where Auto starts: last session's estimate, clamped so a stale-high seed
 * (fast Wi-Fi yesterday, slow data today) cannot start at a rung the link
 * cannot hold. No seed yet means a modest 1 Mbps start. */
export function readSeedKbps(): number {
  const stored = storedEstimateKbps();
  if (stored === null) return SEED_DEFAULT_KBPS;
  return Math.max(SEED_MIN_KBPS, Math.min(SEED_MAX_KBPS, stored));
}

/** Median sustained throughput, or 0 until enough samples. */
function sustainedKbps(): number {
  if (samplesKbps.length < MIN_SAMPLES) return 0;
  const sorted = [...samplesKbps].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/** The capped estimate Auto climbs on, or null before any measurement. */
export function readMeasuredSpeedKbps(): number | null {
  if (samplesKbps.length === 0) return storedEstimateKbps();
  const raw = samplesKbps[samplesKbps.length - 1]!;
  const sustained = sustainedKbps();
  let estimate = raw;
  if (sustained > 0) {
    estimate = Math.min(raw, Math.max(FLOOR_KBPS, (sustained * 3) / 2));
  }
  return Math.min(estimate, CEILING_KBPS);
}

export interface DashStart {
  bitrateKbps: number | null;
  setId: string | null;
}

interface ManifestRepresentation {
  id?: unknown;
  bandwidth?: number;
  width?: number;
  height?: number;
  codecs?: string;
  mimeType?: string;
}

interface ManifestAdaptationSet {
  id?: unknown;
  contentType?: string;
  mimeType?: string;
  Representation?: ManifestRepresentation[];
}

/** The video sets of a parsed manifest, in the shape dash.js gives its own tracks. */
export function manifestVideoTracks(manifest: unknown): DashVideoTrack[] {
  const period = (manifest as { Period?: Array<{ AdaptationSet?: ManifestAdaptationSet[] }> } | null)?.Period?.[0];
  return (period?.AdaptationSet ?? [])
    .filter((set) => set.contentType === "video" && set.id != null)
    .map((set) => {
      const representations = set.Representation ?? [];
      const mimeType = set.mimeType ?? "video/mp4";
      return {
        id: String(set.id),
        mimeType,
        codec: `${mimeType};codecs="${representations[0]?.codecs ?? ""}"`,
        bitrateList: representations.map((representation) => ({
          id: String(representation.id),
          width: representation.width,
          height: representation.height,
          bandwidth: representation.bandwidth,
          codecs: representation.codecs,
          mimeType: representation.mimeType ?? mimeType,
        })),
      };
    });
}

/**
 * Where playback should begin, decided before dash.js picks. `selected` is
 * null on Auto: Auto starts at the seed and climbs on measurement. A manual
 * pick is a lock, not a suggestion — it starts on the chosen rung itself
 * and stays there; the buffer, never a lower rung, absorbs a slow link.
 */
export function pickDashStart(input: {
  selected: StreamVariant | null;
  tracks: DashVideoTrack[];
  preferredCodec: string;
  fallbackCodec?: string;
  speedKbps: number | null;
}): DashStart {
  const { selected, tracks, preferredCodec, fallbackCodec = "Auto", speedKbps } = input;

  if (!selected) {
    return {
      bitrateKbps: Math.max(
        SEED_MIN_KBPS,
        Math.min(SEED_MAX_KBPS, speedKbps ?? SEED_DEFAULT_KBPS),
      ),
      setId: pickAutoVideoTrack(tracks, preferredCodec, fallbackCodec)?.id ?? null,
    };
  }

  const track = tracks.find((candidate) => candidate.bitrateList?.some((item) => item.id === selected.id));
  const bandwidth = track?.bitrateList?.find((item) => item.id === selected.id)?.bandwidth;
  if (!track?.id || !bandwidth) return { bitrateKbps: null, setId: null };

  return { bitrateKbps: Math.ceil(bandwidth / 1000), setId: track.id };
}

interface FragmentLoadedEvent {
  error?: unknown;
  mediaType?: string;
  request?: {
    type?: string;
    bytesLoaded?: number;
    startDate?: Date | string | null;
    endDate?: Date | string | null;
  };
}

/** One completed segment transfer is one meter sample, when it is big and
 * slow enough to measure the link rather than the cache. */
export function recordVideoSegmentSpeed(event: unknown): void {
  const { error, mediaType, request } = (event ?? {}) as FragmentLoadedEvent;
  if (error || mediaType !== "video" || request?.type !== "MediaSegment") return;
  if (!request.startDate || !request.endDate) return;
  const bytes = request.bytesLoaded ?? 0;
  const elapsedMs = new Date(request.endDate).getTime() - new Date(request.startDate).getTime();
  if (bytes < MIN_SAMPLE_BYTES || elapsedMs < MIN_SAMPLE_MS) return;

  samplesKbps.push((bytes * 8) / elapsedMs);
  while (samplesKbps.length > WINDOW_SAMPLES) samplesKbps.shift();

  const estimate = readMeasuredSpeedKbps();
  if (estimate === null || estimate <= 0) return;
  try {
    profileStorage.setItem(MEASURED_SPEED_KEY, `${Math.round(Math.min(estimate, CEILING_KBPS))}:${Date.now()}`);
  } catch {
    // Without storage the next video just starts from the default seed.
  }
}

/**
 * The Auto-only maxBitrate ceiling (kbps, dash.js units): at most 70% of
 * the capped estimate. No measurement yet means 70% of the default seed,
 * never uncapped. Manual picks never see it.
 */
export function autoMaxBitrateKbps(measuredKbps: number | null | undefined): number {
  const estimate =
    measuredKbps && Number.isFinite(measuredKbps) && measuredKbps > 0
      ? Math.min(measuredKbps, CEILING_KBPS)
      : SEED_DEFAULT_KBPS;
  return Math.max(1, Math.floor(estimate * AUTO_BANDWIDTH_FRACTION));
}
