import { useCallback, useEffect, useRef, useState } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

import { useAppSettingsStore, setSettingValue } from "../store/useAppSettingsStore";
import { useSettingsStore } from "../store/useSettingsStore";
import { usePlayerStore } from "../store/usePlayerStore";
import { seekToTime, PLAYER_AUDIO, PLAYER_VIDEO } from "./playerSeek";
import { SETTINGS } from "./settings/schema";
import { PIP_RETURN_REQUEST_EVENT } from "./pipHandoff";
import {
  HANDOFF_STREAM_MAX_AGE_MS,
  primeStreamInfo,
  readStreamInfoEntry,
} from "./streamResolution";
import {
  TAKEOVER_SEEK_BUFFER_SECONDS,
  bufferedAheadSeconds,
  bufferedRangesFromMedia,
  decideTakeoverSeek,
  decideWarmupSeek,
  extrapolatedPosition,
  popoutReadyForTakeover,
  warmupQualityId,
} from "./pipTakeover";
import {
  PIP_EVENTS,
  focusPipSourceWindow,
  getPipSession,
  markPipWindowReady,
  parkPipWindow,
  setPipAlwaysOnTop,
  type PipHandbackAppliedPayload,
  type PipHandbackPayload,
  type PipProgressPayload,
  type PipReadyPayload,
  type PipTakeoverAppliedPayload,
  type PipTakeoverPayload,
  type PipVideoChangedPayload,
  type PipWarmupProgressPayload,
} from "./api/pip";
import { isVideoFit } from "./videoFit";

export type PipSessionStatus = "loading" | "playing" | "empty";

/** How often the pop-out reports its position back to the main window. */
const PROGRESS_INTERVAL_MS = 1000;

/**
 * Longest this window stays silent after announcing it is ready. The takeover
 * normally lands within a frame or two; this only matters if the main window
 * never sends one — a silent pop-out is a far worse failure than a brief overlap.
 */
const SILENCE_FALLBACK_MS = 4000;

/** Longest the takeover seek may hold the unmute; past it, unmute anyway. */
const TAKEOVER_SEEK_WAIT_MS = 6000;

/** Shortest gap between silent warm-up seeks, so one seek can settle before the next. */
const WARMUP_SEEK_COOLDOWN_MS = 1500;

/** Longest returning playback waits for the main window to confirm it is playing. */
const HANDBACK_APPLIED_TIMEOUT_MS = 2500;

/**
 * Drives the pop-out player window: hydrates its own player store from the
 * handoff the main window left in the backend, publishes playback back so the
 * watch page stays in step, and hands the exact position over when it closes.
 *
 * Both windows run the same bundle in separate JS contexts, so nothing is
 * shared implicitly — every crossing is an explicit event or command.
 */
export function usePipSession() {
  const [status, setStatus] = useState<PipSessionStatus>("loading");
  const [alwaysOnTop, setAlwaysOnTop] = useState(true);
  const silenceFallbackRef = useRef<number | null>(null);
  const handoffIdRef = useRef<string>("");
  const lastWarmupSeekAtRef = useRef(0);
  const takeoverInFlightRef = useRef(false);
  const readyAnnouncedRef = useRef(false);
  const latestWarmupRef = useRef<{
    positionSeconds: number;
    sampledAtMs: number;
    playbackRate: number;
    playing: boolean;
  } | null>(null);
  const parkingRef = useRef(false);

  const clearSilenceFallback = useCallback(() => {
    if (silenceFallbackRef.current !== null) {
      window.clearTimeout(silenceFallbackRef.current);
      silenceFallbackRef.current = null;
    }
  }, []);

  const armSilenceFallback = useCallback(() => {
    if (!usePlayerStore.getState().isHandoffSilent) return;
    clearSilenceFallback();
    silenceFallbackRef.current = window.setTimeout(() => {
      silenceFallbackRef.current = null;
      usePlayerStore.getState().setHandoffSilent(false);
    }, SILENCE_FALLBACK_MS);
  }, [clearSilenceFallback]);

  useEffect(() => clearSilenceFallback, [clearSilenceFallback]);

  const announceReady = useCallback(
    (videoId: string) => {
      if (readyAnnouncedRef.current) return;
      readyAnnouncedRef.current = true;
      void emit(PIP_EVENTS.ready, {
        handoffId: handoffIdRef.current,
        videoId,
      } satisfies PipReadyPayload).catch(() => {});
      armSilenceFallback();
    },
    [armSilenceFallback],
  );

  const hydrate = useCallback(async () => {
    const session = await getPipSession().catch(() => null);
    const index = session
      ? Math.min(Math.max(session.currentIndex, 0), session.queue.length - 1)
      : -1;
    const video = index >= 0 ? session?.queue[index] : null;
    if (!session || !video) {
      // A parked shell keeps no player, queue or stale position behind.
      handoffIdRef.current = "";
      takeoverInFlightRef.current = false;
      readyAnnouncedRef.current = false;
      latestWarmupRef.current = null;
      usePlayerStore.getState().clearQueue();
      setStatus("empty");
      return;
    }
    handoffIdRef.current = session.handoffId ?? "";
    takeoverInFlightRef.current = false;
    readyAnnouncedRef.current = false;
    latestWarmupRef.current = null;
    lastWarmupSeekAtRef.current = 0;

    // Adopt the main window's work before anything mounts: its validated
    // settings, and the stream it already resolved. Both are on the critical
    // path to the first frame, and re-doing either is pure delay.
    useAppSettingsStore.getState().hydrateSettings(session.settings);
    if (session.stream) {
      primeStreamInfo(video.id, session.stream.info, session.stream.resolvedAt, HANDOFF_STREAM_MAX_AGE_MS);
    }

    const store = usePlayerStore.getState();
    // Stay silent while the main window is still playing this out loud; the
    // takeover event lifts it at the swap.
    store.setHandoffSilent(session.silentUntilTakeover);
    // Resume exactly how the main window was playing, not at defaults.
    if (Number.isFinite(session.playbackRate)) store.setPlaybackRate(session.playbackRate);
    // Warm up on a capped rung when the chosen quality is heavy; the
    // takeover event restores the pick and the player climbs back onto it.
    store.setSelectedQualityId(
      warmupQualityId({
        chosenQualityId: session.selectedQualityId,
        variants: session.stream?.info.variants ?? [],
        silentUntilTakeover: session.silentUntilTakeover,
        playing: session.playing,
      }),
    );
    if (Number.isFinite(session.volume)) store.setVolume(session.volume);
    if (typeof session.muted === "boolean") store.setMuted(session.muted);
    if (Number.isFinite(session.volumeBoost)) store.setVolumeBoost(session.volumeBoost);
    store.setSelectedAudioTrackId(session.selectedAudioTrackId ?? null, video.id);
    if (isVideoFit(session.videoFit)) store.setVideoFit(session.videoFit);
    store.setQueue(session.queue, index);
    store.setPipHandoff(video.id, session.positionSeconds, session.playing);
    // The pop-out *is* the mini player surface, so its whole viewport uses the
    // compact transport rather than the full watch-page controls.
    store.enterVideoPip("manual");
    setStatus("playing");

  }, []);

  useEffect(() => {
    let cancelled = false;

    void (async () => {
      // Hydration seeds the settings this window needs to pick a quality and a
      // buffer profile, so playback starts first; SponsorBlock/DeArrow settings
      // load behind it rather than holding up the first frame.
      await hydrate();
      if (cancelled) return;
      await markPipWindowReady().catch(() => {});

      const pinned =
        useAppSettingsStore.getState().values[SETTINGS.PIP_ALWAYS_ON_TOP] !== "false";
      setAlwaysOnTop(pinned);
      await setPipAlwaysOnTop(pinned).catch(() => {});

      void useSettingsStore.getState().loadSettings().catch(() => {});
    })();

    return () => {
      cancelled = true;
    };
  }, [hydrate]);

  // A second handoff reuses this window instead of spawning another one.
  useEffect(() => {
    const pending = listen(PIP_EVENTS.sessionChanged, () => {
      void hydrate();
    }).catch(() => null);
    return () => {
      void pending.then((unlisten) => unlisten?.());
    };
  }, [hydrate]);

  useEffect(() => {
    if (status !== "playing") return undefined;

    return usePlayerStore.subscribe((state, previous) => {
      const next = state.currentVideo;
      if (!next || !previous.currentVideo || next.id === previous.currentVideo.id) return;
      // The queue advanced inside the pop-out; the main window has no other way
      // to learn what is playing now.
      void emit(PIP_EVENTS.videoChanged, { video: next } satisfies PipVideoChangedPayload).catch(
        () => {},
      );
    });
  }, [status]);

  // Readiness is buffered, shadowed playback, not a first frame. Polling is
  // what lets a reused pop-out (which never re-fires playback-started) and a
  // cold one take exactly the same path.
  useEffect(() => {
    if (status !== "playing") return undefined;
    const checkReady = () => {
      const store = usePlayerStore.getState();
      if (!store.isHandoffSilent || !store.currentVideo || readyAnnouncedRef.current) return;
      if (store.playbackStartedVideoId !== store.currentVideo.id) return;
      const video = document.querySelector<HTMLVideoElement>(PLAYER_VIDEO);
      if (!video) return;
      const audio = document.querySelector<HTMLAudioElement>(PLAYER_AUDIO);
      const warmup = latestWarmupRef.current;
      const targetSeconds = warmup
        ? extrapolatedPosition({
            positionSeconds: warmup.positionSeconds,
            sampledAtMs: warmup.sampledAtMs,
            nowMs: Date.now(),
            playbackRate: warmup.playbackRate,
            playing: warmup.playing,
          })
        : null;
      if (
        popoutReadyForTakeover({
          playing: store.isPlaying ? !video.paused && !video.ended : warmup?.playing === false,
          seeking: video.seeking,
          readyState: video.readyState,
          currentTimeSeconds: video.currentTime,
          durationSeconds: video.duration,
          buffered: bufferedRangesFromMedia(video),
          targetSeconds,
          audio: store.isPlaying && audio
            ? {
                paused: audio.paused,
                seeking: audio.seeking,
                readyState: audio.readyState,
                currentTimeSeconds: audio.currentTime,
                buffered: bufferedRangesFromMedia(audio),
              }
            : null,
        })
      ) {
        announceReady(store.currentVideo.id);
      }
    };
    checkReady();
    const timer = window.setInterval(checkReady, 100);
    return () => window.clearInterval(timer);
  }, [announceReady, status]);

  useEffect(() => {
    if (status !== "playing") return undefined;

    const timer = window.setInterval(() => {
      const { currentVideo, currentTime, duration, isPlaying } = usePlayerStore.getState();
      if (!currentVideo) return;
      void emit(PIP_EVENTS.progress, {
        videoId: currentVideo.id,
        positionSeconds: currentTime,
        durationSeconds: duration,
        playing: isPlaying,
        sampledAtMs: Date.now(),
      } satisfies PipProgressPayload).catch(() => {});
    }, PROGRESS_INTERVAL_MS);

    return () => window.clearInterval(timer);
  }, [status]);

  // The swap: continue from where the main window actually got to. While the
  // pop-out warmed up it shadowed the live position, so it is usually already
  // there — seeking then would only flush the buffer it built up. Seek only
  // when it is actually behind, and never while it is still silent-warming.
  useEffect(() => {
    const pending = listen<PipWarmupProgressPayload>(PIP_EVENTS.warmupProgress, ({ payload }) => {
      const store = usePlayerStore.getState();
      if (!store.isHandoffSilent || !store.currentVideo) return;
      if (payload.handoffId !== handoffIdRef.current) return;
      if (payload.videoId !== store.currentVideo.id) return;
      // Keep rate and level in step while still silent, so the swap itself
      // changes nothing audible.
      if (Number.isFinite(payload.playbackRate)) store.setPlaybackRate(payload.playbackRate);
      if (Number.isFinite(payload.volume)) store.setVolume(payload.volume);
      store.setMuted(payload.muted);
      if (Number.isFinite(payload.volumeBoost)) store.setVolumeBoost(payload.volumeBoost);
      if (payload.selectedAudioTrackId !== store.selectedAudioTrackId) {
        store.setSelectedAudioTrackId(payload.selectedAudioTrackId, payload.videoId);
      }
      if (isVideoFit(payload.videoFit)) store.setVideoFit(payload.videoFit);
      // The main window owns play state until the swap: follow a pause or
      // resume there instead of drifting away from it while silent.
      if (store.isPlaying !== payload.playing) store.setIsPlaying(payload.playing);
      latestWarmupRef.current = {
        positionSeconds: payload.positionSeconds,
        sampledAtMs: payload.sampledAtMs,
        playbackRate: payload.playbackRate,
        playing: payload.playing,
      };
      // Only once this window is actually decoding: a seek before the first
      // frame would be overwritten by the handoff resume that starts it.
      if (store.playbackStartedVideoId !== store.currentVideo.id) return;
      if (!payload.playing) return;
      const video = document.querySelector<HTMLVideoElement>(PLAYER_VIDEO);
      if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return;
      if (video.seeking) return;
      const nowMs = Date.now();
      if (nowMs - lastWarmupSeekAtRef.current < WARMUP_SEEK_COOLDOWN_MS) return;
      const targetSeconds = extrapolatedPosition({
        positionSeconds: payload.positionSeconds,
        sampledAtMs: payload.sampledAtMs,
        nowMs,
        playbackRate: payload.playbackRate,
        playing: payload.playing,
      });
      const decision = decideWarmupSeek({
        currentTimeSeconds: video.currentTime,
        targetSeconds,
        buffered: bufferedRangesFromMedia(video),
      });
      if (decision === "buffered" || decision === "exact") {
        lastWarmupSeekAtRef.current = nowMs;
        seekToTime(targetSeconds);
      }
    }).catch(() => null);
    return () => {
      void pending.then((unlisten) => unlisten?.());
    };
  }, []);

  useEffect(() => {
    const pending = listen<PipTakeoverPayload>(PIP_EVENTS.takeover, ({ payload }) => {
      const store = usePlayerStore.getState();
      if (payload.handoffId !== handoffIdRef.current) return;
      if (!store.currentVideo || payload.videoId !== store.currentVideo.id) return;
      if (takeoverInFlightRef.current) return;
      takeoverInFlightRef.current = true;

      const video = document.querySelector<HTMLVideoElement>(PLAYER_VIDEO);
      const targetSeconds = extrapolatedPosition({
        positionSeconds: payload.positionSeconds,
        sampledAtMs: payload.sampledAtMs,
        nowMs: Date.now(),
        playbackRate: payload.playbackRate,
        playing: payload.playing,
      });
      const buffered = bufferedRangesFromMedia(video);
      const decision = decideTakeoverSeek({
        targetSeconds,
        currentTimeSeconds: video ? video.currentTime : Number.NaN,
        playing: payload.playing && store.isPlaying && !!video && !video.paused,
        buffered,
      });

      if (Number.isFinite(payload.volume)) store.setVolume(payload.volume);
      store.setMuted(payload.muted);
      if (Number.isFinite(payload.volumeBoost)) store.setVolumeBoost(payload.volumeBoost);
      if (Number.isFinite(payload.playbackRate)) store.setPlaybackRate(payload.playbackRate);
      if (payload.selectedQualityId !== undefined) {
        store.setSelectedQualityId(payload.selectedQualityId);
      }
      if (payload.selectedAudioTrackId !== store.selectedAudioTrackId) {
        store.setSelectedAudioTrackId(payload.selectedAudioTrackId, payload.videoId);
      }
      if (isVideoFit(payload.videoFit)) store.setVideoFit(payload.videoFit);
      store.setIsPlaying(payload.playing);

      const becomeAudible = () => {
        clearSilenceFallback();
        usePlayerStore.getState().setHandoffSilent(false);
        void emit(PIP_EVENTS.takeoverApplied, {
          handoffId: payload.handoffId,
          videoId: payload.videoId,
        } satisfies PipTakeoverAppliedPayload).catch(() => {});
      };

      // Unmuting in the same tick as the seek plays a slice of the pre-seek
      // position, cuts out while the seek buffers, then resumes — the audio
      // coming and going. Stay silent until the seek settles, then unmute
      // once and tell the main window it can stop.
      if (decision.seek && Number.isFinite(targetSeconds) && targetSeconds >= 0 && video) {
        store.setCurrentTime(targetSeconds);
        let settled = false;
        const settle = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          window.clearInterval(poll);
          video.removeEventListener("seeked", checkSettled);
          video.removeEventListener("canplay", checkSettled);
          becomeAudible();
        };
        // seeked/canplay alone can mean one segment is present and the next
        // is not; the main window is still playing, so wait for real buffer.
        const checkSettled = () => {
          const remaining =
            Number.isFinite(video.duration) && video.duration > 0
              ? Math.max(0, video.duration - video.currentTime)
              : TAKEOVER_SEEK_BUFFER_SECONDS;
          const required = Math.min(TAKEOVER_SEEK_BUFFER_SECONDS, remaining);
          // Separate-audio playback seeks two elements; unmuting on the
          // video's settle alone plays the audio element's pre-seek slice.
          const audio = payload.playing
            ? document.querySelector<HTMLAudioElement>(PLAYER_AUDIO)
            : null;
          const audioSettled =
            !audio ||
            (!audio.paused &&
              !audio.seeking &&
              audio.readyState >= 3 &&
              Math.abs(audio.currentTime - video.currentTime) <= 0.35);
          if (
            !video.seeking &&
            video.readyState >= 3 &&
            bufferedAheadSeconds(bufferedRangesFromMedia(video), video.currentTime) >= required &&
            audioSettled
          ) {
            settle();
          }
        };
        const timer = window.setTimeout(settle, TAKEOVER_SEEK_WAIT_MS);
        const poll = window.setInterval(checkSettled, 100);
        video.addEventListener("seeked", checkSettled);
        video.addEventListener("canplay", checkSettled);
        seekToTime(targetSeconds);
        return;
      }
      becomeAudible();
    }).catch(() => null);
    return () => {
      void pending.then((unlisten) => unlisten?.());
    };
  }, [clearSilenceFallback]);

  const handBack = useCallback((expand: boolean) => {
    const {
      currentVideo,
      currentTime,
      currentTimeUpdatedAtMs,
      isPlaying,
      volume,
      muted,
      volumeBoost,
      playbackRate,
      selectedQualityId,
      selectedAudioTrackId,
      videoFit,
    } = usePlayerStore.getState();
    if (!currentVideo) return Promise.resolve();
    const cachedStream = readStreamInfoEntry(currentVideo.id, HANDOFF_STREAM_MAX_AGE_MS);
    return emit(PIP_EVENTS.handback, {
      handoffId: handoffIdRef.current,
      videoId: currentVideo.id,
      positionSeconds: extrapolatedPosition({
        positionSeconds: currentTime,
        sampledAtMs: currentTimeUpdatedAtMs,
        nowMs: Date.now(),
        playbackRate,
        playing: isPlaying,
      }),
      sampledAtMs: Date.now(),
      playing: isPlaying,
      volume,
      muted,
      expand,
      stream: cachedStream ? { info: cachedStream.info, resolvedAt: cachedStream.resolvedAt } : null,
      playbackRate,
      selectedQualityId,
      volumeBoost,
      selectedAudioTrackId,
      videoFit,
    } satisfies PipHandbackPayload).catch(() => {});
  }, []);

  const returnToMainWindow = useCallback(async () => {
    // Single-flight: every extra expand click used to queue another return
    // whose park fired seconds later, into the next handoff.
    if (parkingRef.current) return;
    parkingRef.current = true;
    try {
    const videoId = usePlayerStore.getState().currentVideo?.id;
    const handoffId = handoffIdRef.current;
    // Keep playing until the main window confirms its own player is running;
    // destroying first left a silence gap while it remounted and rebuffered.
    const applied = new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        void pending.then((unlisten) => unlisten?.()).catch(() => {});
        resolve();
      };
      const timer = window.setTimeout(finish, HANDBACK_APPLIED_TIMEOUT_MS);
      const pending = listen<PipHandbackAppliedPayload>(
        PIP_EVENTS.handbackApplied,
        ({ payload }) => {
          if (payload?.handoffId === handoffId && payload.videoId === videoId) finish();
        },
      ).catch(() => null);
    });
    await handBack(true);
    await applied;
    await focusPipSourceWindow().catch(() => {});
    // Park the shell for the next minimize instead of destroying it and
    // paying the cold-webview cost again. Parking clears the session, which
    // stops this player; the handback above is the only one that fires.
    await parkPipWindow(handoffId).catch(async () => {
      await getCurrentWindow().destroy().catch(() => {});
    });
    } finally {
      parkingRef.current = false;
    }
  }, [handBack]);

  const closeWindow = useCallback(async () => {
    if (parkingRef.current) return;
    parkingRef.current = true;
    try {
      await handBack(false);
      await parkPipWindow(handoffIdRef.current).catch(async () => {
        await getCurrentWindow().destroy().catch(() => {});
      });
    } finally {
      parkingRef.current = false;
    }
  }, [handBack]);

  // Closing the pop-out — from its own button, the taskbar, or the main window
  // shutting it down — must still return the position it reached.
  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;

    try {
      void getCurrentWindow()
        .onCloseRequested(async (event) => {
          // Keep the shell warm for the next minimize; closing only parks it.
          event.preventDefault();
          if (parkingRef.current) return;
          parkingRef.current = true;
          try {
            await handBack(false);
            await parkPipWindow(handoffIdRef.current).catch(async () => {
              await getCurrentWindow().destroy().catch(() => {});
            });
          } finally {
            parkingRef.current = false;
          }
        })
        .then((dispose) => {
          if (disposed) dispose();
          else unlisten = dispose;
        })
        .catch(() => {});
    } catch {
      // Not running under Tauri (tests / plain vite preview).
    }

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [handBack]);

  // The main window can ask for playback back (its "bring it back" affordance),
  // and the player's own miniplayer menu means the same thing in here. Both
  // funnel through the one path that reports the position first.
  useEffect(() => {
    const pending = listen(PIP_RETURN_REQUEST_EVENT, () => {
      void returnToMainWindow();
    }).catch(() => null);
    return () => {
      void pending.then((unlisten) => unlisten?.());
    };
  }, [returnToMainWindow]);

  useEffect(() => {
    const onExpandRequest = () => {
      // Player already flipped this window out of mini-player mode on its way
      // here; undoing it in the same tick keeps the full controls from flashing
      // before the window closes.
      usePlayerStore.getState().enterVideoPip("manual");
      void returnToMainWindow();
    };
    window.addEventListener("video-expand-request", onExpandRequest);
    return () => window.removeEventListener("video-expand-request", onExpandRequest);
  }, [returnToMainWindow]);

  const toggleAlwaysOnTop = useCallback(() => {
    setAlwaysOnTop((current) => {
      const next = !current;
      void setPipAlwaysOnTop(next).catch(() => {});
      void setSettingValue(SETTINGS.PIP_ALWAYS_ON_TOP, String(next));
      return next;
    });
  }, []);

  return { status, alwaysOnTop, toggleAlwaysOnTop, returnToMainWindow, closeWindow };
}
