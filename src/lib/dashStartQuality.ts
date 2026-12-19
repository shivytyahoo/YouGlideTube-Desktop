import { pickAutoVideoTrack, type DashVideoTrack } from "./dashVideoTrack";
import { profileStorage } from "./storage/profileStorage";
import type { StreamVariant } from "../types/video";

// What dash.js starts at when it is told nothing.
const DASH_DEFAULT_START_KBPS = 1000;
// dash.js shows no picture until the whole first segment has arrived. At this
// margin a 5 s segment takes about 2 s, the longest a start quality may hold it up.
const START_SPEED_MARGIN = 2.5;

const MEASURED_SPEED_KEY = "dash_measured_speed_kbps";
// A small segment's time is mostly latency, which would read as a slow connection.
const MIN_SAMPLE_BYTES = 256 * 1024;
// A segment that lands this fast came from cache or a googlevideo burst, not
// from sustained throughput: a 5 s segment in 200 ms reads as 25x its bitrate.
// Counting it poisoned the estimate to 200-500 Mbps on a ~48 Mbps link, and
// Auto then opened at a 95-201 Mbps rung and rebuffered seconds in.
const MIN_SAMPLE_ELAPSED_MS = 500;
// No home link sustains more than this for segment fetching; anything above
// it is a burst artifact. Clamping on read also heals installs whose stored
// estimate was already poisoned.
const MAX_MEASURED_KBPS = 100_000;
// Auto opens at a rung that shows a picture instantly, then climbs on
// sustained segment evidence like the mobile player. Opening at the top
// rung is what made desktop feel rough next to mobile/TV/Lite.
const AUTO_START_CAP_KBPS = 10_000;
// With no measurement yet Auto is capped here until the first segments land,
// instead of running uncapped.
const AUTO_UNMEASURED_CAP_KBPS = 8_000;
// A measurement from another network or another day must not steer a start.
const MEASURED_SPEED_TTL_MS = 30 * 60_000;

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
        })),
      };
    });
}

/**
 * Where playback should begin, decided before dash.js picks. `selected` is null on
 * Auto. A quality the connection can't load quickly starts at dash.js's own low
 * bitrate and follows from the next segment, so a slow link still shows a picture soon.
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
      bitrateKbps:
        speedKbps === null
          ? AUTO_UNMEASURED_CAP_KBPS
          : Math.min(AUTO_START_CAP_KBPS, Math.floor(speedKbps / START_SPEED_MARGIN)),
      setId: pickAutoVideoTrack(tracks, preferredCodec, fallbackCodec)?.id ?? null,
    };
  }

  const track = tracks.find((candidate) => candidate.bitrateList?.some((item) => item.id === selected.id));
  const bandwidth = track?.bitrateList?.find((item) => item.id === selected.id)?.bandwidth;
  if (!track?.id || !bandwidth) return { bitrateKbps: null, setId: null };

  const kbps = Math.ceil(bandwidth / 1000);
  const loadsQuickly = speedKbps === null || speedKbps >= kbps * START_SPEED_MARGIN;
  // A slow start still stays in the chosen codec: hopping from H.264 to AV1 mid-video
  // has failed to decode on bytes that play fine when the video starts on AV1.
  return { bitrateKbps: loadsQuickly || kbps <= DASH_DEFAULT_START_KBPS ? kbps : null, setId: track.id };
}

export function readMeasuredSpeedKbps(): number | null {
  try {
    const raw = profileStorage.getItem(MEASURED_SPEED_KEY);
    if (!raw) return null;
    const [valuePart, stampPart] = raw.split(":");
    const value = Number(valuePart);
    if (!Number.isFinite(value) || value <= 0) return null;
    const stamp = Number(stampPart);
    if (Number.isFinite(stamp) && stamp > 0 && Date.now() - stamp > MEASURED_SPEED_TTL_MS) {
      return null;
    }
    return Math.min(value, MAX_MEASURED_KBPS);
  } catch {
    return null;
  }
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

/**
 * Times the download itself. dash.js's getAverageThroughput read 16-34 Mbps on a
 * 5 Mbps link in testing, so it can't decide what a connection will carry.
 */
export function recordVideoSegmentSpeed(event: unknown): void {
  const { error, mediaType, request } = (event ?? {}) as FragmentLoadedEvent;
  if (error || mediaType !== "video" || request?.type !== "MediaSegment") return;
  if (!request.startDate || !request.endDate || (request.bytesLoaded ?? 0) < MIN_SAMPLE_BYTES) return;

  const elapsedMs = new Date(request.endDate).getTime() - new Date(request.startDate).getTime();
  if (!(elapsedMs >= MIN_SAMPLE_ELAPSED_MS)) return;

  const sampleKbps = Math.min(
    MAX_MEASURED_KBPS,
    ((request.bytesLoaded ?? 0) * 8) / elapsedMs,
  );
  const previous = readMeasuredSpeedKbps();
  // Rise only on sustained evidence, fall fast on a real dip.
  const weight = previous === null || sampleKbps < previous ? 0.5 : 0.1;
  const next = previous === null ? sampleKbps : previous + (sampleKbps - previous) * weight;
  try {
    profileStorage.setItem(MEASURED_SPEED_KEY, `${Math.round(next)}:${Date.now()}`);
  } catch {
    // Without storage the next video just starts as if nothing had been measured.
  }
}

/**
 * Auto may only climb to a rung the measured connection carries with this
 * much headroom: a rung at the measured speed itself rebuffers on the first
 * dip, so sustained evidence means the rung bitrate stays well under the
 * smoothed segment throughput. Mirrors the mobile/TV climb gate.
 */
export const AUTO_CLIMB_HEADROOM = 1.5;

/**
 * The Auto-only maxBitrate ceiling (kbps, dash.js units) for a measured
 * throughput. No measurement yet means a conservative cap until segment
 * evidence arrives (the ceiling refreshes as each segment lands), never
 * uncapped. Manual picks never see it.
 */
export function autoMaxBitrateKbps(measuredKbps: number | null | undefined): number {
  if (!measuredKbps || !Number.isFinite(measuredKbps) || measuredKbps <= 0) {
    return AUTO_UNMEASURED_CAP_KBPS;
  }
  return Math.max(
    1,
    Math.min(MAX_MEASURED_KBPS, Math.floor(measuredKbps / AUTO_CLIMB_HEADROOM)),
  );
}
