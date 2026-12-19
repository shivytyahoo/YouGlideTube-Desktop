import { useCallback, useEffect, useRef, useState } from "react";
import type { Projection } from "./spherical/view";
import { usePlayerStore } from "../store/usePlayerStore";
import { invalidateStreamInfo, resolveStreamInfo } from "./streamResolution";
import { classifyPlayerError } from "./playerError";
import { recordPlayerEvent } from "./playerDiagnostics";
import { getOfflineStream } from "./api/downloads";
import { getLocalCover, getLocalStream } from "./api/localMedia";
import { isLocalMediaId } from "./localMediaId";
import { LOCAL_FORMAT_UNSUPPORTED, localPlaybackError } from "./localMedia/playability";
import { findDownloadedRecord } from "./useDownloads";
import { useDownloadsLibraryStore } from "../store/useDownloadsLibraryStore";
import { addWatchRecord } from "./api/db";
import { isMusicVideo } from "./utils";
import { SETTINGS } from "./settings/schema";
import { filterByPreferredCodec, selectPreferredStreamVariant } from "./settings/playerRuntime";
import { codecRank } from "./codecPreference";
import { shouldRecordWatchHistory } from "./deepGlide";
import { recoveryPosition } from "./playerProgress";
import { recordAutoReResolve, shouldAutoReResolve, type ReResolveHistory } from "./videoRecoveryPolicy";
import { isFinishedPosition, resumeStartSeconds } from "./resumePolicy";
import { useAppSettingsStore, setSettingValue } from "../store/useAppSettingsStore";
import type {
  AudioTrack,
  CaptionTrack,
  StoryboardLevel,
  StreamInfo,
  StreamVariant,
  VideoSummary,
} from "../types/video";
import { profileStorage } from "./storage/profileStorage";

export type SourceMode = "hls" | "dash-native" | "sabr-dash" | "direct" | "unavailable";

const PROGRESS_PREFIX = "youglidetube_watch_progress:";
const getProgressKey = (videoId: string) => `${PROGRESS_PREFIX}${videoId}`;

type SavedWatchProgress = { currentTime: number; duration: number; updatedAt: number };

export const readSavedWatchProgress = (videoId: string, fallbackDuration = 0): number => {
  try {
    const raw = profileStorage.getItem(getProgressKey(videoId));
    if (!raw) return 0;
    const progress = JSON.parse(raw) as SavedWatchProgress;
    const duration = progress.duration || fallbackDuration || 0;
    return resumeStartSeconds(progress.currentTime, duration);
  } catch (error) {
    console.warn("Failed to read saved watch progress", error);
    return 0;
  }
};

export const saveLocalWatchProgress = (videoId: string, currentTime: number, duration: number) => {
  if (!Number.isFinite(currentTime) || currentTime < 0) return;
  try {
    if (isFinishedPosition(currentTime, duration)) {
      profileStorage.removeItem(getProgressKey(videoId));
      return;
    }
    profileStorage.setItem(
      getProgressKey(videoId),
      JSON.stringify({ currentTime, duration, updatedAt: Date.now() } satisfies SavedWatchProgress),
    );
  } catch (error) {
    console.warn("Failed to save watch progress", error);
  }
};

/** Where a library file picks up: nowhere near its very start or end. Mirrors saved progress. */
const localResumeSeconds = (positionSeconds: number, durationSeconds: number): number => {
  if (positionSeconds < 5) return 0;
  return durationSeconds > 0 && positionSeconds >= Math.max(0, durationSeconds - 12) ? 0 : positionSeconds;
};

export const clearLocalWatchProgress = (videoId: string) => {
  try {
    profileStorage.removeItem(getProgressKey(videoId));
  } catch (error) {
    console.warn("Failed to clear watch progress", error);
  }
};

/**
 * Where playback should pick up, and whether it should be running when it does.
 * A handoff between the main window and the pop-out player wins over saved
 * progress: it is exact, it carries the paused state the user chose, and it
 * survives Deep Glide, which suppresses the saved-progress write entirely.
 */
const resolveHandoff = (video: VideoSummary, isLive: boolean) => {
  const handoff = usePlayerStore.getState().consumePipHandoff(video.id);
  if (handoff) {
    return { resumeTime: isLive ? 0 : handoff.positionSeconds, playing: handoff.playing };
  }
  // A video the queue moved to starts from the top; only one the viewer picked resumes. A reload of
  // one already playing, after a quality change say, keeps its place.
  const { queueAdvanceVideoId, playbackStartedVideoId } = usePlayerStore.getState();
  const reachedByQueue = queueAdvanceVideoId === video.id && playbackStartedVideoId !== video.id;
  return {
    resumeTime: isLive || reachedByQueue ? 0 : readSavedWatchProgress(video.id, video.durationSeconds ?? 0),
    playing: true,
  };
};

const selectVariantByBandwidth = (
  variants: StreamVariant[],
  canUseAdaptive: boolean,
  preferredCodec: string,
): StreamVariant | null => {
  const connection =
    (navigator as any).connection || (navigator as any).mozConnection || (navigator as any).webkitConnection;
  const downlink = connection && typeof connection.downlink === "number" ? connection.downlink : 10;

  let targetHeight = 240;
  if (downlink > 25) targetHeight = 2160;
  else if (downlink > 15) targetHeight = 1440;
  else if (downlink > 8) targetHeight = 1080;
  else if (downlink > 4) targetHeight = 720;
  else if (downlink > 2) targetHeight = 480;
  else if (downlink > 0.8) targetHeight = 360;

  const playable = filterByPreferredCodec(
    variants.filter((v) => v.isPlayable && (v.hasAudio || canUseAdaptive)),
    preferredCodec,
  );
  if (playable.length === 0) return null;

  return (
    [...playable].sort(
      (a, b) =>
        Math.abs((a.height || 0) - targetHeight) - Math.abs((b.height || 0) - targetHeight) ||
        codecRank(a.mimeType) - codecRank(b.mimeType) ||
        (a.bitrate || 0) - (b.bitrate || 0),
    )[0] ?? null
  );
};

const isMuxedVariant = (variant: StreamVariant): boolean => variant.hasAudio && !variant.isVideoOnly;

const browserSupportsDash = (info: StreamInfo, selectedVariant?: StreamVariant | null) => {
  if (
    typeof MediaSource === "undefined" ||
    typeof MediaSource.isTypeSupported !== "function" ||
    !info.audioTracks.some((track) => !!track.mimeType && MediaSource.isTypeSupported(track.mimeType))
  ) {
    return false;
  }
  // Any decodable adaptive representation is enough: when the selected
  // codec is not MSE-supported (AV1 on some machines), the player switches
  // to the nearest supported representation at the same height. Refusing
  // DASH there sent playback back to the separate-element direct player,
  // whose open-ended range fetch micro-stalls at high rungs — the constant
  // waiting/canplay flicker with audio lagging behind the picture.
  void selectedVariant;
  return info.variants.some(
    (variant) => !!variant.mimeType && MediaSource.isTypeSupported(variant.mimeType),
  );
};

const computeAvailableSourceModes = (
  info: StreamInfo,
  preferDirect = false,
  selectedVariant?: StreamVariant | null,
): SourceMode[] => {
  const modes: SourceMode[] = [];
  const isLive = !!info.isLive;

  if (isLive && info.hlsManifestUrl) modes.push("hls");
  const canUseAdaptive = (info.audioTracks || []).some((track) => !!track.localUrl);
  const hasDirect =
    !isLive &&
    ((info.variants || []).some((v) => v.isPlayable && (v.hasAudio || canUseAdaptive)) || !!info.localUrl);
  const hasDashNative = !!info.dashManifestUrl && browserSupportsDash(info, selectedVariant);
  // Only a muxed progressive file is played straight. A video-only variant
  // plus a second <audio> element has two clocks, two buffers and a full
  // element reload on every quality change; the manifest for those same
  // links keeps audio and video on one MSE timeline and turns a quality
  // change into a representation switch, so adaptive playback goes there
  // first and direct stays as the fallback.
  if (preferDirect && hasDirect) modes.push("direct");
  if (hasDashNative) modes.push("dash-native");
  if (hasDirect && !modes.includes("direct")) modes.push("direct");
  if (!isLive && info.sabr?.available && info.sabr?.manifestUrl) modes.push("sabr-dash");
  if (info.hlsManifestUrl && !modes.includes("hls")) modes.push("hls");
  if (isLive && info.dashManifestUrl && !modes.includes("dash-native")) modes.push("dash-native");
  return modes;
};

/** The clients that answer with plain direct URLs. The web clients (MWEB,
 * WEB) answer with a SABR session instead, so they keep the manifest first. */
const DIRECT_CLIENT_NAMES = new Set(["VISIONOS", "IOS_PRODUCER", "ANDROID_VR", "ANDROID_KIDS", "ANDROID", "TVHTML5"]);

/**
 * Whether a muxed progressive variant covers the preferred quality. Adaptive
 * heights deliberately do not count: counting them was what routed split
 * audio/video into the separate-element player whenever the top adaptive
 * rung reached the preference, which is where the late-syncing audio and
 * the multi-second quality-change freezes came from.
 */
export const directCoversPreferredQuality = (info: StreamInfo, preferredQuality: string): boolean => {
  if (!info.resolvedClient || !DIRECT_CLIENT_NAMES.has(info.resolvedClient)) return false;
  const muxed = (info.variants || []).filter((variant) => variant.isPlayable && isMuxedVariant(variant));
  if (muxed.length === 0) return false;
  if (preferredQuality === "Auto") {
    // Auto must stay free to climb: a muxed file only covers it when no
    // adaptive rung reaches higher. Otherwise the manifest goes first and
    // ABR climbs past the muxed ceiling instead of being capped by it.
    const muxedTop = Math.max(0, ...muxed.map((variant) => variant.height || 0));
    const adaptiveTop = Math.max(
      0,
      ...(info.variants || [])
        .filter((variant) => variant.isPlayable && variant.isVideoOnly)
        .map((variant) => variant.height || 0),
    );
    return muxedTop >= adaptiveTop;
  }
  const target = Number.parseInt(preferredQuality, 10);
  if (!Number.isFinite(target)) return true;
  const top = Math.max(0, ...muxed.map((variant) => variant.height || 0));
  return top >= target;
};

/** The variant playback would start on for a quality choice, before a transport is picked. */
const initialVariantForQuality = (
  info: StreamInfo,
  preferredQuality: string,
  preferredCodec: string,
  qualityId?: string | null,
): StreamVariant | null => {
  const canUseAdaptive = (info.audioTracks || []).some((track) => !!track.localUrl);
  if (qualityId && qualityId !== "auto") {
    return (info.variants || []).find((variant) => variant.id === qualityId) ?? null;
  }
  if (preferredQuality === "Auto") {
    return selectVariantByBandwidth(info.variants || [], canUseAdaptive, preferredCodec);
  }
  return selectPreferredStreamVariant(info.variants || [], preferredQuality, preferredCodec, canUseAdaptive);
};

/**
 * Direct playback is preferred only when the exact variant that would start
 * is muxed. A preferred height reached only by a video-only rung, or a codec
 * preference that picks a video-only rung at a height a muxed file also
 * offers, must not silently become separate-element playback.
 */
export const shouldPreferDirectPlayback = (
  info: StreamInfo,
  preferredQuality: string,
  preferredCodec: string,
  qualityId?: string | null,
): boolean => {
  if (info.isLive || !directCoversPreferredQuality(info, preferredQuality)) return false;
  const initial = initialVariantForQuality(info, preferredQuality, preferredCodec, qualityId);
  return !!initial && initial.isPlayable && isMuxedVariant(initial);
};

/** The Auto transport order for a resolved video and the quality it starts at. */
export const orderSourceModesForStream = (
  info: StreamInfo,
  preferredQuality: string,
  preferredCodec: string,
  qualityId?: string | null,
): SourceMode[] => {
  const initial = initialVariantForQuality(info, preferredQuality, preferredCodec, qualityId);
  return computeAvailableSourceModes(
    info,
    shouldPreferDirectPlayback(info, preferredQuality, preferredCodec, qualityId),
    initial,
  );
};

/**
 * A manual pick of a video-only rung while playing a muxed file directly
 * upgrades to the manifest instead of swapping the element source and
 * starting a second audio clock beside it.
 */
export const shouldUpgradeQualityPickToDash = (info: StreamInfo | null, variant: StreamVariant): boolean =>
  !!info &&
  !info.isLive &&
  !!info.dashManifestUrl &&
  variant.isPlayable &&
  variant.isVideoOnly &&
  browserSupportsDash(info, variant);

/** Which client resolves the video. A preference over the backend, never a
 * hard requirement on the transport: a forced client that cannot play the
 * video reports its refusal, and Auto walks the whole ladder. */
export type PlaybackMethod = "auto" | "visionos" | "ios_producer" | "android_vr" | "kids" | "sabr" | "tv";

export const PLAYBACK_METHOD_VALUES: readonly PlaybackMethod[] = ["auto", "visionos", "ios_producer", "android_vr", "kids", "sabr", "tv"];

export const normalizePlaybackMethod = (value: string | undefined | null): PlaybackMethod =>
  (PLAYBACK_METHOD_VALUES as readonly string[]).includes(value ?? "")
    ? (value as PlaybackMethod)
    : "auto";

/**
 * The quality a recovery re-resolve starts on. A manual pick is a lock: it
 * survives fresh links for the same video — at its exact height, 4320p
 * included — whenever that variant is still offered, and Auto stays Auto.
 * Only a variant the fresh resolve no longer offers falls back to the
 * preferred-quality pick.
 */
export function preservedQualityId(
  previousQualityId: string,
  variants: StreamVariant[],
  preferredVariantId?: string | null,
): string {
  if (previousQualityId === "auto") return "auto";
  if (variants.some((variant) => variant.id === previousQualityId)) return previousQualityId;
  return preferredVariantId || "auto";
}

const pickDirectVariantUrl = (info: StreamInfo, qualityId: string, preferredCodec: string): string | null => {
  const canUseAdaptive = (info.audioTracks || []).some((track) => !!track.localUrl);
  let chosen: StreamVariant | null = null;
  if (!qualityId || qualityId === "auto") {
    chosen = selectVariantByBandwidth(info.variants || [], canUseAdaptive, preferredCodec);
  } else {
    chosen = info.variants?.find((v) => v.id === qualityId) || null;
  }
  if (!chosen) {
    chosen =
      info.variants?.find((v) => v.isDefault && v.isPlayable && (v.hasAudio || canUseAdaptive)) ||
      info.variants?.find((v) => v.isPlayable && (v.hasAudio || canUseAdaptive)) ||
      null;
  }
  return chosen?.localUrl || info.localUrl || null;
};

/** Fresh links walk the whole client ladder; past this the retry reports an error. */
const HARD_RETRY_TIMEOUT_MS = 60_000;

const NO_SOURCE_MESSAGE = "No playable source was returned for this video.";

export interface VideoStream {
  streamUrl: string | null;
  /** The video the current source belongs to; null while a new one resolves. */
  streamVideoId: string | null;
  streamVariants: StreamVariant[];
  captions: CaptionTrack[];
  audioTracks: AudioTrack[];
  /** Seek-bar preview sheets. */
  storyboard: StoryboardLevel[];
  /** How the current 360 video maps onto its sphere, or null for a flat one. */
  projection: Projection | null;
  /** How many dB louder than the site's target the video plays. */
  loudnessDb: number | null;
  dashManifestUrl: string | null;
  hlsManifestUrl: string | null;
  isLive: boolean;
  sourceMode: SourceMode;
  /** The saved playback-method preference ("auto" when unset or unknown). */
  playbackMethod: PlaybackMethod;
  selectedQualityId: string;
  resumeTime: number;
  loadingStream: boolean;
  streamError: string | null;
  streamErrorKind: string | null;
  /** When an upcoming premiere or stream starts, in epoch milliseconds. */
  streamStartsAtMs: number | null;
  setResumeTime: (time: number) => void;
  /** Reports a published playback position, which recoveries resume from. */
  notePlaybackTime: (time: number) => void;
  onSelectQuality: (variant: StreamVariant | "auto") => void;
  /** Persists the method and re-resolves the current video under it at its
   * position. */
  onSelectSourceMode: (method: PlaybackMethod) => void;
  onRetrySource: (reason: string) => void;
  onHardRetry: () => void;
}

/**
 * Resolves a playable stream for the active video and owns all source-mode
 * fallback / quality-switch logic. Captions are mirrored into the player
 * store so sibling panels (Chapters/transcript) can read them without prop drilling.
 */
export function useVideoStream(videoId: string | undefined): VideoStream {
  const currentVideo = usePlayerStore((s) => s.currentVideo);
  const setIsPlaying = usePlayerStore((s) => s.setIsPlaying);
  const setCaptionsInStore = usePlayerStore((s) => s.setCaptions);
  const captionsInStore = usePlayerStore((s) => s.captions);
  const preferredQuality = useAppSettingsStore((s) => s.values[SETTINGS.DEFAULT_QUALITY_WIFI] ?? "Auto");
  const preferredCodec = useAppSettingsStore((s) => s.values[SETTINGS.DEFAULT_VIDEO_CODEC] ?? "Auto");
  const playbackMethod = normalizePlaybackMethod(
    useAppSettingsStore((s) => s.values[SETTINGS.PLAYBACK_METHOD] ?? "auto"),
  );

  const [streamUrl, setStreamUrl] = useState<string | null>(null);
  const [streamVideoId, setStreamVideoId] = useState<string | null>(null);
  const [streamVariants, setStreamVariants] = useState<StreamVariant[]>([]);
  const [captions, setCaptions] = useState<CaptionTrack[]>([]);
  const [audioTracks, setAudioTracks] = useState<AudioTrack[]>([]);
  const [storyboard, setStoryboard] = useState<StoryboardLevel[]>([]);
  const [projection, setProjection] = useState<Projection | null>(null);
  const [loudnessDb, setLoudnessDb] = useState<number | null>(null);
  const [dashManifestUrl, setDashManifestUrl] = useState<string | null>(null);
  const [hlsManifestUrl, setHlsManifestUrl] = useState<string | null>(null);
  const [isLive, setIsLive] = useState(false);
  const [sourceMode, setSourceMode] = useState<SourceMode>("unavailable");
  const [selectedQualityId, setSelectedQualityId] = useState<string>("auto");
  const [resumeTime, setResumeTime] = useState(0);
  const reResolveHistoryRef = useRef<ReResolveHistory | null>(null);
  // The store's clock is not a safe resume point: it belongs to whatever the
  // element last played, and a swap can leave it at 0. Recoveries resume from
  // the position handed to the current source until that source has played.
  const lastPlayedTimeRef = useRef(0);
  const pendingResumeRef = useRef<number | null>(null);
  const hardRetryRef = useRef<(methodOverride?: string) => void>(() => undefined);
  // While fresh links resolve, the old source's failures are expected; switching
  // modes on them would load the links the retry is replacing.
  const hardRetryInFlightRef = useRef(false);
  const [loadingStream, setLoadingStream] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [streamErrorKind, setStreamErrorKind] = useState<string | null>(null);
  const [streamStartsAtMs, setStreamStartsAtMs] = useState<number | null>(null);

  const streamInfoRef = useRef<StreamInfo | null>(null);
  const attemptedModesRef = useRef<Set<SourceMode>>(new Set());
  const stallExhaustedCyclesRef = useRef(0);
  // Resolution is asynchronous and a user can switch videos mid-flight; only the
  // newest load may write state, so a late answer never overwrites a newer one.
  const loadTokenRef = useRef(0);

  // The pop-out warms up on a capped rung when the chosen quality is heavy;
  // the takeover restores the pick in the store once it is audible, and this
  // adopts it so the player force-switches straight back onto the chosen
  // quality. Guarded to the pop-out window so a stale store value can never
  // override a fresh load in the main window.
  const storeQualityId = usePlayerStore((state) => state.selectedQualityId);
  const handoffSilent = usePlayerStore((state) => state.isHandoffSilent);
  const videoPlayerMode = usePlayerStore((state) => state.videoPlayerMode);
  useEffect(() => {
    if (videoPlayerMode !== "window" || handoffSilent || !dashManifestUrl) return;
    if (!storeQualityId || storeQualityId === selectedQualityId) return;
    if (storeQualityId !== "auto" && !streamVariants.some((variant) => variant.id === storeQualityId)) return;
    setSelectedQualityId(storeQualityId);
  }, [dashManifestUrl, handoffSilent, selectedQualityId, storeQualityId, streamVariants, videoPlayerMode]);

  const handResumeToSource = useCallback((time: number) => {
    pendingResumeRef.current = time > 0 ? time : null;
    setResumeTime(time);
  }, []);
  const positionNow = () => recoveryPosition(lastPlayedTimeRef.current, pendingResumeRef.current);
  const notePlaybackTime = useCallback((time: number) => {
    lastPlayedTimeRef.current = time;
    pendingResumeRef.current = null;
  }, []);

  /** Read at resolve time, not from the effect closure: a method picked in
   * Settings applies to the next resolve without reloading the playing video. */
  const currentPlaybackMethod = () =>
    normalizePlaybackMethod(useAppSettingsStore.getState().values[SETTINGS.PLAYBACK_METHOD] ?? "auto");

  /** Point the element at one source mode of an already-resolved video. */
  const setSourceForMode = useCallback((info: StreamInfo, mode: SourceMode, qualityId: string, codec: string) => {
    if (mode === "hls") {
      setHlsManifestUrl(info.hlsManifestUrl || null);
      setDashManifestUrl(null);
      setStreamUrl(null);
    } else if (mode === "dash-native") {
      setHlsManifestUrl(null);
      setDashManifestUrl(info.dashManifestUrl || null);
      setStreamUrl(info.dashManifestUrl || null);
    } else if (mode === "sabr-dash") {
      setHlsManifestUrl(null);
      setDashManifestUrl(info.sabr?.manifestUrl || null);
      setStreamUrl(info.sabr?.manifestUrl || null);
    } else {
      setHlsManifestUrl(null);
      setDashManifestUrl(null);
      setStreamUrl(pickDirectVariantUrl(info, qualityId, codec));
    }
  }, []);

  /** The Auto order for a resolved video at the quality it starts on. */
  const orderModesForVideo = useCallback(
    (info: StreamInfo, qualityId?: string | null): SourceMode[] =>
      orderSourceModesForStream(info, preferredQuality, preferredCodec, qualityId),
    [preferredCodec, preferredQuality],
  );

  const publishCaptions = useCallback(
    (tracks: CaptionTrack[]) => {
      setCaptions(tracks);
      setCaptionsInStore(tracks);
    },
    [setCaptionsInStore],
  );

  /** A library file plays straight from disk: one source, no network, nothing to record. */
  const playLocalFile = useCallback(
    async (video: VideoSummary, isCurrentLoad: () => boolean) => {
      const local = await getLocalStream(video.id);
      if (!isCurrentLoad()) return;
      const problem = localPlaybackError(local);
      if (problem) throw problem;
      streamInfoRef.current = null;
      attemptedModesRef.current = new Set(["direct"]);
      setSelectedQualityId("auto");
      if (!video.title) {
        usePlayerStore.getState().enrichCurrentVideo(video.id, {
          title: local.title,
          channelName: local.artist,
          durationSeconds: Math.round(local.durationSeconds),
        });
      }
      const handoff = usePlayerStore.getState().consumePipHandoff(video.id);
      handResumeToSource(
        handoff ? handoff.positionSeconds : localResumeSeconds(local.positionSeconds, local.durationSeconds),
      );
      setSourceMode("direct");
      setStreamUrl(local.url);
      setStreamVideoId(video.id);
      publishCaptions(local.captions);
      setIsPlaying(handoff ? handoff.playing : true);
      if (!video.thumbnailUrl) {
        void getLocalCover(video.id).then((cover) => {
          if (cover) usePlayerStore.getState().enrichCurrentVideo(video.id, { thumbnailUrl: cover });
        }, () => {});
      }
    },
    [handResumeToSource, publishCaptions, setIsPlaying],
  );

  useEffect(() => {
    const currentVideo = usePlayerStore.getState().currentVideo;
    if (!currentVideo || currentVideo.id !== videoId) return;

    const loadToken = ++loadTokenRef.current;
    const isCurrentLoad = () => loadTokenRef.current === loadToken;
    hardRetryInFlightRef.current = false;

    const loadStream = async () => {
      setLoadingStream(true);
      setStreamError(null);
      setStreamErrorKind(null);
      stallExhaustedCyclesRef.current = 0;
      recordPlayerEvent(`video resolve start: ${currentVideo.id}`);
      setStreamUrl(null);
      setStreamVideoId(null);
      setDashManifestUrl(null);
      setHlsManifestUrl(null);
      setAudioTracks([]);
      setStoryboard([]);
      setProjection(null);
      setLoudnessDb(null);
      setStreamVariants([]);
      publishCaptions([]);
      setIsLive(false);
      // A quality locked on the previous video never leaks into this one.
      // The store's copy is left alone: a pop-out handoff reads its pick
      // from there once this resolve lands.
      setSelectedQualityId("auto");
      setSourceMode("unavailable");
      lastPlayedTimeRef.current = 0;
      handResumeToSource(0);
      try {
        if (isLocalMediaId(currentVideo.id)) {
          await playLocalFile(currentVideo, isCurrentLoad);
          return;
        }

        // The downloads library is a SQLite read and stream resolution is a
        // network round trip. When the library still has to load, overlap the
        // two instead of paying them back to back — first frame only ever waits
        // on the slower of the pair. Once it is loaded the offline check is
        // synchronous, so a saved video still costs no network at all.
        let streamRequest: Promise<StreamInfo> | null = null;
        if (!useDownloadsLibraryStore.getState().loaded) {
          // Bounded like the hard retry below: without a timeout a stalled
          // resolve leaves "Resolving stream" spinning forever. A timeout
          // rejects into the catch below, which classifies and surfaces it —
          // and Retry runs the hard retry on a fresh client ladder.
          streamRequest = resolveStreamInfo(currentVideo.id, { timeoutMs: HARD_RETRY_TIMEOUT_MS, method: currentPlaybackMethod() });
          streamRequest.catch(() => {});
          await useDownloadsLibraryStore.getState().ensureLoaded();
          if (!isCurrentLoad()) return;
        }

        // A saved video plays straight from disk — no stream resolution, no
        // network. One progressive source, so source-mode fallback is skipped.
        if (findDownloadedRecord(currentVideo.id, "video")) {
          try {
            const offline = await getOfflineStream(currentVideo.id, "video");
            if (!isCurrentLoad()) return;
            streamInfoRef.current = null;
            attemptedModesRef.current = new Set(["direct"]);
            setSelectedQualityId("auto");
            const offlineHandoff = resolveHandoff(currentVideo, false);
            handResumeToSource(offlineHandoff.resumeTime);
            setSourceMode("direct");
            setStreamUrl(offline.url);
            setStreamVideoId(currentVideo.id);
            publishCaptions(offline.captions ?? []);
            setIsPlaying(offlineHandoff.playing);
            if (shouldRecordWatchHistory()) {
              void addWatchRecord({
                videoId: currentVideo.id,
                title: currentVideo.title,
                channelName: currentVideo.channelName,
                channelId: currentVideo.channelId ?? null,
                watchDate: new Date().toISOString(),
                watchDurationSeconds: 0,
                totalDurationSeconds: currentVideo.durationSeconds ?? 0,
                isMusic: isMusicVideo(currentVideo),
              }).catch((err) => console.warn("Failed to record watch history", err));
            }
            return;
          } catch (offlineError) {
            console.warn("Offline video unavailable, falling back to stream", offlineError);
          }
        }

        const info = await (streamRequest ??
          resolveStreamInfo(currentVideo.id, { timeoutMs: HARD_RETRY_TIMEOUT_MS, method: currentPlaybackMethod() }));
        if (!isCurrentLoad()) return;
        streamInfoRef.current = info;
        attemptedModesRef.current = new Set();
        setStreamVariants(info.variants || []);
        publishCaptions(info.captions || []);
        setAudioTracks(info.audioTracks || []);
        setStoryboard(info.storyboard ?? []);
        setProjection(info.projection ?? null);
        setLoudnessDb(info.loudnessDb ?? null);
        setIsLive(!!info.isLive);

        const canUseAdaptive = (info.audioTracks || []).some((track) => !!track.localUrl);
        // Read before resolveHandoff consumes it: a handoff load resumes at the
        // other window's chosen quality (applied below).
        const hadHandoff = usePlayerStore.getState().pipHandoff?.videoId === currentVideo.id;
        const preferredVariant = selectPreferredStreamVariant(
          info.variants || [],
          preferredQuality,
          preferredCodec,
          canUseAdaptive,
        );
        let initialQualityId = preferredVariant?.id || (preferredQuality === "Auto" ? "auto" : selectedQualityId || "auto");
        if (initialQualityId === "null" || !initialQualityId) initialQualityId = "auto";
        // A handoff load resumes exactly how the other window was playing: its
        // chosen quality wins over the preferred-quality pick. Any other load
        // picks fresh, so a quality picked for one video never leaks into the next.
        const handoffQualityId = hadHandoff ? usePlayerStore.getState().selectedQualityId : null;
        if (
          handoffQualityId &&
          (handoffQualityId === "auto" ||
            (info.variants || []).some((variant) => variant.id === handoffQualityId))
        ) {
          initialQualityId = handoffQualityId;
        }
        setSelectedQualityId(initialQualityId);
        usePlayerStore.getState().setSelectedQualityId(initialQualityId);

        // A live broadcast has no meaningful resume point.
        const handoff = resolveHandoff(currentVideo, !!info.isLive);
        handResumeToSource(handoff.resumeTime);

        const availableModes = orderModesForVideo(info, initialQualityId);
        const initialMode: SourceMode = availableModes[0] || "unavailable";
        attemptedModesRef.current.add(initialMode);
        setSourceMode(initialMode);

        if (initialMode === "unavailable") {
          setStreamError(info.isLive ? "This live broadcast did not return a playable manifest." : NO_SOURCE_MESSAGE);
          setStreamErrorKind("streaming");
          recordPlayerEvent(`video resolve produced no source (live=${info.isLive})`);
          return;
        }

        setSourceForMode(info, initialMode, initialQualityId, preferredCodec);
        setStreamVideoId(currentVideo.id);

        setIsPlaying(handoff.playing);

        // The history write is a SQLite round trip nothing on screen waits for.
        if (shouldRecordWatchHistory()) {
          void addWatchRecord({
            videoId: currentVideo.id,
            title: currentVideo.title,
            channelName: currentVideo.channelName,
            channelId: currentVideo.channelId ?? null,
            watchDate: new Date().toISOString(),
            watchDurationSeconds: Math.floor(
              readSavedWatchProgress(currentVideo.id, currentVideo.durationSeconds ?? 0),
            ),
            totalDurationSeconds: currentVideo.durationSeconds ?? 0,
            isMusic: isMusicVideo(currentVideo),
          }).catch((err) => console.warn("Failed to record watch history", err));
        }
      } catch (err) {
        if (!isCurrentLoad()) return;
        setStreamUrl(null);
        setStreamVariants([]);
        publishCaptions([]);
        setAudioTracks([]);
        setStoryboard([]);
        setProjection(null);
        setLoudnessDb(null);
        setDashManifestUrl(null);
        setHlsManifestUrl(null);
        setIsLive(false);
        const info = classifyPlayerError(err);
        setStreamError(info.rawMessage);
        setStreamErrorKind(info.kind);
        setStreamStartsAtMs(info.startsAtMs ?? null);
        recordPlayerEvent(`video resolve failed: ${info.kind} (${info.rawMessage})`);
        console.error("Failed to load stream URL", err);
      } finally {
        if (isCurrentLoad()) setLoadingStream(false);
      }
    };

    void loadStream();
    return () => { ++loadTokenRef.current; };
  }, [currentVideo?.id, videoId, setIsPlaying, publishCaptions, preferredCodec, preferredQuality, handResumeToSource, playLocalFile, orderModesForVideo, setSourceForMode]);

  const onSelectQuality = useCallback(
    (variant: StreamVariant | "auto") => {
      const info = streamInfoRef.current;
      const upgradeToDash = (qualityId: string) => {
        if (!info) return false;
        handResumeToSource(positionNow());
        setSelectedQualityId(qualityId);
        usePlayerStore.getState().setSelectedQualityId(qualityId);
        // The manual upgrade is not a failure of direct playback: leave it
        // available as the fallback if the manifest cannot play.
        attemptedModesRef.current = new Set<SourceMode>(["dash-native"]);
        setSourceMode("dash-native");
        setSourceForMode(info, "dash-native", qualityId, preferredCodec);
        setIsPlaying(true);
        recordPlayerEvent(`video quality pick upgraded to dash-native quality=${qualityId}`);
        return true;
      };

      if (variant === "auto") {
        if (dashManifestUrl) {
          setSelectedQualityId("auto");
          usePlayerStore.getState().setSelectedQualityId("auto");
          setIsPlaying(true);
          return;
        }
        const canUseAdaptive = audioTracks.some((track) => !!track.localUrl);
        const chosenVariant = selectVariantByBandwidth(streamVariants, canUseAdaptive, preferredCodec);
        // Auto is an adaptive decision. Let dash.js ABR make it on the shared
        // audio/video timeline instead of guessing from a downlink estimate
        // and then trying to keep a second element in sync.
        if (chosenVariant && shouldUpgradeQualityPickToDash(info, chosenVariant) && upgradeToDash("auto")) {
          return;
        }
        setSelectedQualityId("auto");
        usePlayerStore.getState().setSelectedQualityId("auto");
        setIsPlaying(true);
        if (chosenVariant) {
          handResumeToSource(positionNow());
          setStreamUrl(chosenVariant.localUrl);
        }
        return;
      }

      if (!variant.isPlayable) return;
      if (!dashManifestUrl && !variant.hasAudio && !audioTracks.some((track) => !!track.localUrl)) return;

      if (dashManifestUrl) {
        setSelectedQualityId(variant.id);
        usePlayerStore.getState().setSelectedQualityId(variant.id);
        setIsPlaying(true);
        return;
      }
      if (shouldUpgradeQualityPickToDash(info, variant) && upgradeToDash(variant.id)) return;
      handResumeToSource(positionNow());
      setSelectedQualityId(variant.id);
      usePlayerStore.getState().setSelectedQualityId(variant.id);
      setStreamUrl(variant.localUrl);
      setIsPlaying(true);
    },
    [
      audioTracks,
      dashManifestUrl,
      handResumeToSource,
      orderModesForVideo,
      preferredCodec,
      setIsPlaying,
      setSourceForMode,
      streamVariants,
    ],
  );

  const onRetrySource = useCallback(
    (reason: string) => {
      if (isLocalMediaId(usePlayerStore.getState().currentVideo?.id)) {
        // One source, read from disk: a media error means it can't be read, so there is nothing
        // to fall back to, and a stall on a slow drive is left to catch up.
        if (reason.startsWith("media-error")) {
          recordPlayerEvent(`local file refused by the media element (${reason})`);
          setStreamError(`Media element refused the file (${reason})`);
          setStreamErrorKind(LOCAL_FORMAT_UNSUPPORTED);
        }
        return;
      }
      const info = streamInfoRef.current;
      if (!info || hardRetryInFlightRef.current) return;
      // The fallback walk follows the saved method's order, so a preferred
      // mode that failed is retried only after its siblings are exhausted.
      const available = orderModesForVideo(info, selectedQualityId);
      const resumeAt = positionNow();

      attemptedModesRef.current.add(sourceMode);
      const next = available.find((mode) => !attemptedModesRef.current.has(mode));

      // Fresh links before another source mode: one built from the same links
      // fails the same way.
      const videoId = usePlayerStore.getState().currentVideo?.id;
      const attempt = {
        videoId: videoId ?? "",
        position: resumeAt,
        isLive: !!info.isLive,
        sourcePlayed: pendingResumeRef.current === null && lastPlayedTimeRef.current > 0,
        hasNextSource: !!next,
      };
      // Except when the failing source is SABR: a SABR session dies on
      // attestation, which leaves the same response's direct and dash-native
      // formats untouched, so those are tried first and the fresh ladder walk
      // — a full client ladder, seconds of loading — only happens once they
      // are exhausted too.
      const sabrFailureWithNextMode = sourceMode === "sabr-dash" && !!next;
      if (videoId && !sabrFailureWithNextMode && shouldAutoReResolve(reResolveHistoryRef.current, attempt)) {
        reResolveHistoryRef.current = recordAutoReResolve(reResolveHistoryRef.current, videoId, resumeAt);
        recordPlayerEvent(
          `video auto re-resolve ${reResolveHistoryRef.current.count} after ${reason} at ${Math.round(resumeAt)}s`,
        );
        // Recovery walks the full ladder even when a playback method is
        // forced: the forced client's edge is what just died, and the ladder
        // still contains that client as its last resort. The saved setting
        // itself is untouched, so the next video resolves as chosen.
        hardRetryRef.current("auto");
        return;
      }
      console.warn("[Watch] source-mode fallback", { reason, from: sourceMode, next, available });
      recordPlayerEvent(`video source fallback: ${reason} from=${sourceMode} next=${next ?? "none"}`);

      if (!next) {
        if (!reason.startsWith("buffering-stall")) {
          setStreamError("Playback failed on all available sources for this video.");
          setStreamErrorKind("streaming");
          recordPlayerEvent("video playback failed: all sources exhausted");
          return;
        }
        // First exhausted stall cycle: let the last source keep buffering.
        // On repeat, surface a real error instead of an endless spinner.
        stallExhaustedCyclesRef.current += 1;
        if (stallExhaustedCyclesRef.current < 2) {
          console.warn("[Watch] stall on last available source; continuing to buffer", { reason });
          return;
        }
        setStreamError("Playback failed on all available sources for this video.");
        setStreamErrorKind("streaming");
        recordPlayerEvent("video playback failed: repeated stalls with all sources exhausted");
        return;
      }

      attemptedModesRef.current.add(next);
      handResumeToSource(info.isLive ? 0 : resumeAt);
      setSourceMode(next);
      setSourceForMode(info, next, selectedQualityId || "auto", preferredCodec);
    },
    [sourceMode, selectedQualityId, preferredCodec, handResumeToSource, orderModesForVideo, setSourceForMode],
  );

  const onHardRetry = useCallback((methodOverride?: string) => {
    if (!currentVideo) return;
    const resumeAt = streamInfoRef.current?.isLive ? 0 : positionNow();
    // Captured before the variants are cleared: the manual lock (or Auto)
    // this recovery must come back on, mirroring the pop-out handoff.
    const previousQualityId = selectedQualityId;
    // Shares the first load's token, so switching videos drops a late answer.
    const loadToken = ++loadTokenRef.current;
    const isCurrentLoad = () => loadTokenRef.current === loadToken;
    hardRetryInFlightRef.current = true;
    setLoadingStream(true);
    setStreamUrl(null);
    setStreamVariants([]);
    publishCaptions([]);
    setAudioTracks([]);
    setStoryboard([]);
    setProjection(null);
    setLoudnessDb(null);
    setStreamError(null);
    setStreamErrorKind(null);
    stallExhaustedCyclesRef.current = 0;
    recordPlayerEvent(`video hard retry: ${currentVideo.id} quality=${previousQualityId}`);
    if (isLocalMediaId(currentVideo.id)) {
      void playLocalFile(currentVideo, isCurrentLoad)
        .catch((err) => {
          if (!isCurrentLoad()) return;
          const info = classifyPlayerError(err);
          setStreamError(info.rawMessage);
          setStreamErrorKind(info.kind);
        })
        .finally(() => {
          if (!isCurrentLoad()) return;
          hardRetryInFlightRef.current = false;
          setLoadingStream(false);
        });
      return;
    }
    // A hard retry exists because the resolved URLs stopped working, so it has
    // to walk a fresh client ladder rather than be handed the same answer again.
    invalidateStreamInfo(currentVideo.id);
    void resolveStreamInfo(currentVideo.id, { refresh: true, timeoutMs: HARD_RETRY_TIMEOUT_MS, method: methodOverride ?? currentPlaybackMethod() })
      .then((info) => {
        if (!isCurrentLoad()) return;
        streamInfoRef.current = info;
        attemptedModesRef.current = new Set();
        setStreamVariants(info.variants || []);
        publishCaptions(info.captions || []);
        setAudioTracks(info.audioTracks || []);
        setStoryboard(info.storyboard ?? []);
        setProjection(info.projection ?? null);
        setLoudnessDb(info.loudnessDb ?? null);
        setIsLive(!!info.isLive);
        const canUseAdaptive = (info.audioTracks || []).some((track) => !!track.localUrl);
        const preferredVariant = selectPreferredStreamVariant(
          info.variants || [],
          preferredQuality,
          preferredCodec,
          canUseAdaptive,
        );
        const initialQualityId = preservedQualityId(previousQualityId, info.variants || [], preferredVariant?.id);
        setSelectedQualityId(initialQualityId);
        usePlayerStore.getState().setSelectedQualityId(initialQualityId);
        setStreamError(null);
        setStreamErrorKind(null);
        handResumeToSource(resumeAt);

        const modes = orderModesForVideo(info, initialQualityId);
        const mode = modes[0] || "unavailable";
        attemptedModesRef.current.add(mode);
        setSourceMode(mode);
        if (mode === "unavailable") {
          setHlsManifestUrl(null);
          setDashManifestUrl(null);
          setStreamError(NO_SOURCE_MESSAGE);
          setStreamErrorKind("streaming");
          recordPlayerEvent("video hard retry produced no source");
        } else {
          setSourceForMode(info, mode, initialQualityId, preferredCodec);
        }
      })
      .catch((err) => {
        if (!isCurrentLoad()) return;
        const info = classifyPlayerError(err);
        setStreamError(info.rawMessage);
        setStreamErrorKind(info.kind);
        setStreamStartsAtMs(info.startsAtMs ?? null);
        recordPlayerEvent(`video hard retry failed: ${info.kind} (${info.rawMessage})`);
      })
      .finally(() => {
        if (!isCurrentLoad()) return;
        hardRetryInFlightRef.current = false;
        setLoadingStream(false);
      });
  }, [currentVideo, preferredCodec, preferredQuality, publishCaptions, handResumeToSource, playLocalFile, orderModesForVideo, setSourceForMode, selectedQualityId]);
  hardRetryRef.current = onHardRetry;

  /** A method pick from the player menu: persist it, then re-resolve the
   * current video under it at its position. The method is enforced by the
   * backend, so a pick is a fresh resolve rather than a reorder of the
   * modes the last resolve offered. Picking the method already in force
   * is a no-op. */
  const onSelectSourceMode = useCallback(
    (method: PlaybackMethod) => {
      const normalized = normalizePlaybackMethod(method);
      if (normalized === currentPlaybackMethod()) return;
      void setSettingValue(SETTINGS.PLAYBACK_METHOD, normalized);
      if (isLocalMediaId(usePlayerStore.getState().currentVideo?.id)) return;
      recordPlayerEvent(`video source method selected: ${normalized}`);
      onHardRetry();
    },
    [onHardRetry],
  );

  return {
    streamUrl,
    streamVideoId,
    streamVariants,
    // A subtitle file picked for a library video joins through the store.
    captions: isLocalMediaId(videoId) ? captionsInStore : captions,
    audioTracks,
    storyboard,
    projection,
    loudnessDb,
    dashManifestUrl,
    hlsManifestUrl,
    isLive,
    sourceMode,
    playbackMethod,
    selectedQualityId,
    resumeTime,
    loadingStream,
    streamError,
    streamErrorKind,
    streamStartsAtMs,
    setResumeTime,
    notePlaybackTime,
    onSelectQuality,
    onSelectSourceMode,
    onRetrySource,
    onHardRetry,
  };
}
