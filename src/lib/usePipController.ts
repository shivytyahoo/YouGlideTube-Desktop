import { useEffect, useRef } from "react";
import { emit, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useLocation, useNavigate } from "react-router-dom";

import { useAppSettingsStore } from "../store/useAppSettingsStore";
import { usePlayerStore } from "../store/usePlayerStore";
import { SETTINGS } from "./settings/schema";
import { HANDOFF_STREAM_MAX_AGE_MS, primeStreamInfo } from "./streamResolution";
import { PLAYER_AUDIO, PLAYER_VIDEO } from "./playerSeek";
import { bufferedAheadSeconds, bufferedRangesFromMedia, handbackCorrectionTarget } from "./pipTakeover";
import {
  PIP_EVENTS,
  prewarmPipWindow,
  type PipHandbackAppliedPayload,
  type PipHandbackPayload,
  type PipProgressPayload,
  type PipVideoChangedPayload,
} from "./api/pip";
import { dismissPopoutPlayer, openPopoutPlayer } from "./pipHandoff";
import { watchVideoIdFromPath } from "./watchRouteSync";
import { isVideoFit } from "./videoFit";
import { CURRENT_WINDOW_LABEL } from "./appWindow";

/** Long enough for a minimize to settle before the window state is read. */
const MINIMIZE_DEBOUNCE_MS = 75;

/** Longest the pop-out is kept playing while this window's player restarts. */
const HANDBACK_START_TIMEOUT_MS = 6000;

/**
 * The main window's half of the pop-out player handoff: it mirrors what the
 * pop-out is playing, takes playback back when the pop-out returns it, and
 * pops the player out when the app is minimized mid-video.
 */
export function usePipController() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  // Both must be on: the pop-out is the only mini player that stays visible
  // once the app itself is off screen.
  const popoutOnMinimize = useAppSettingsStore(
    (s) =>
      s.values[SETTINGS.PIP_SEPARATE_WINDOW] !== "false" &&
      s.values[SETTINGS.PIP_ON_MINIMIZE] !== "false",
  );
  // Read through refs: the listeners are registered once, and re-registering
  // them on every route change would drop events mid-swap.
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  const lostPopoutRef = useRef(false);
  const prewarmedForVideoRef = useRef<string | null>(null);
  const handbackInProgressRef = useRef(false);
  const latestProgressRef = useRef<{
    videoId: string;
    positionSeconds: number;
    sampledAtMs: number;
    playing: boolean;
  } | null>(null);

  useEffect(() => {
    const subscriptions = [
      listen<{ source: string }>(PIP_EVENTS.claimed, ({ payload }) => {
        // Another window's video replaced ours in the pop-out, so ours has ended.
        const store = usePlayerStore.getState();
        if (payload.source === CURRENT_WINDOW_LABEL || store.videoPlayerMode !== "window") return;
        lostPopoutRef.current = true;
        store.dismissVideoPlayer();
      }),
      listen<PipProgressPayload>(PIP_EVENTS.progress, ({ payload }) => {
        // Kept even after the mode leaves "window": during a handback the
        // pop-out is still the live clock until this window confirms.
        latestProgressRef.current = {
          videoId: payload.videoId,
          positionSeconds: payload.positionSeconds,
          sampledAtMs: payload.sampledAtMs ?? Date.now(),
          playing: payload.playing,
        };
        const store = usePlayerStore.getState();
        if (store.videoPlayerMode !== "window") return;
        if (store.currentVideo?.id !== payload.videoId) return;
        store.applyPipRemoteState({
          currentTime: payload.positionSeconds,
          duration: payload.durationSeconds,
          isPlaying: payload.playing,
        });
      }),
      listen<PipVideoChangedPayload>(PIP_EVENTS.videoChanged, ({ payload }) => {
        const store = usePlayerStore.getState();
        if (store.videoPlayerMode !== "window") return;
        store.applyPipRemoteState({ video: payload.video });
      }),
      listen<PipHandbackPayload>(PIP_EVENTS.handback, async ({ payload }) => {
        // "Back to YouGlideTube" always brings playback home. A plain close only does
        // when this window is already showing that video — otherwise it would
        // leave audio running behind a window the user cannot see, so playback
        // ends instead.
        const shouldReturnPlayback =
          payload.expand ||
          (watchVideoIdFromPath(pathnameRef.current) === payload.videoId &&
            !(await getCurrentWindow()
              .isMinimized()
              .catch(() => false)));

        // Re-read after the await, and ignore a handback for a video this window
        // already moved on from: that one belongs to a pop-out we closed
        // ourselves, and acting on it would tear down whatever replaced it.
        const store = usePlayerStore.getState();
        if (store.videoPlayerMode !== "window") {
          // A handback during a pending handoff: playback never left this
          // window, so acknowledge at once. Returning silently left the
          // pop-out waiting out its full timeout before parking, and its
          // late park then landed inside the next handoff.
          if (store.isPipHandoffInProgress) {
            void emit(PIP_EVENTS.handbackApplied, {
              handoffId: payload.handoffId,
              videoId: payload.videoId,
            } satisfies PipHandbackAppliedPayload).catch(() => {});
          }
          return;
        }
        const video = store.currentVideo;
        if (!video || video.id !== payload.videoId) {
          store.expandVideoPlayer();
          return;
        }

        if (!shouldReturnPlayback) {
          store.dismissVideoPlayer();
          return;
        }

        latestProgressRef.current = {
          videoId: video.id,
          positionSeconds: payload.positionSeconds,
          sampledAtMs: payload.sampledAtMs ?? Date.now(),
          playing: payload.playing,
        };
        store.setPipHandoff(video.id, payload.positionSeconds, payload.playing);
        store.setCurrentTime(payload.positionSeconds);
        if (Number.isFinite(payload.volume)) store.setVolume(payload.volume);
        store.setMuted(payload.muted);
        if (Number.isFinite(payload.volumeBoost)) store.setVolumeBoost(payload.volumeBoost);
        if (Number.isFinite(payload.playbackRate)) store.setPlaybackRate(payload.playbackRate);
        if (payload.selectedQualityId !== undefined) {
          store.setSelectedQualityId(payload.selectedQualityId);
        }
        store.setSelectedAudioTrackId(payload.selectedAudioTrackId ?? null, video.id);
        if (isVideoFit(payload.videoFit)) store.setVideoFit(payload.videoFit);
        // The pop-out keeps playing until this window is actually running;
        // stay silent until then so the return has no double audio, and no
        // gap either — the pop-out closes only on the applied signal below.
        store.setHandoffSilent(true);
        // The pop-out already resolved this video: prime this window's cache
        // before the player remounts, so its resolve is a cache hit instead of
        // another walk of the client ladder while the screen sits black.
        if (payload.stream) {
          primeStreamInfo(video.id, payload.stream.info, payload.stream.resolvedAt, HANDOFF_STREAM_MAX_AGE_MS);
        }
        // Expanding leaves "window" mode, which normally dismisses the
        // pop-out. During a handback that would kill it before this window
        // has buffered, defeating the wait below, so suppress that dismiss.
        handbackInProgressRef.current = true;
        store.expandVideoPlayer();
        if (payload.expand) navigateRef.current(`/watch/${video.id}`);

        const confirmHandback = () => {
          handbackInProgressRef.current = false;
          usePlayerStore.getState().setHandoffSilent(false);
          void emit(PIP_EVENTS.handbackApplied, {
            handoffId: payload.handoffId,
            videoId: video.id,
          } satisfies PipHandbackAppliedPayload).catch(() => {});
        };
        if (!payload.playing) {
          confirmHandback();
          return;
        }
        // Playback-started alone can mean one segment is present. The pop-out
        // keeps playing until this window holds real buffer, so the return
        // does not swap into a stall.
        let settled = false;
        let correctionSeekDone = false;
        const settle = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          window.clearInterval(poll);
          unsubscribe();
          confirmHandback();
        };
        const checkBuffered = () => {
          if (usePlayerStore.getState().playbackStartedVideoId !== video.id) return;
          const element = document.querySelector<HTMLVideoElement>(PLAYER_VIDEO);
          if (!element || element.paused || element.seeking || element.readyState < 3) return;
          const remaining =
            Number.isFinite(element.duration) && element.duration > 0
              ? Math.max(0, element.duration - element.currentTime)
              : 3;
          if (
            bufferedAheadSeconds(bufferedRangesFromMedia(element), element.currentTime) <
            Math.min(1.5, remaining)
          ) {
            return;
          }
          const audio = document.querySelector<HTMLAudioElement>(PLAYER_AUDIO);
          if (audio && (audio.paused || audio.seeking || audio.readyState < 3)) return;
          // The pop-out kept playing while this window buffered, so it is
          // ahead of the position playback restarted from (or behind it, if
          // it stalled). One silent correction seek to its live position —
          // the pop-out covers any rebuffer it causes — stops the return
          // replaying or skipping those seconds.
          const live = latestProgressRef.current;
          if (!correctionSeekDone && live?.videoId === video.id && live.playing) {
            const rate = usePlayerStore.getState().playbackRate || 1;
            const livePosition =
              live.positionSeconds + ((Date.now() - live.sampledAtMs) / 1000) * rate;
            const target = handbackCorrectionTarget({
              livePositionSeconds: livePosition,
              currentTimeSeconds: element.currentTime,
              durationSeconds: element.duration,
            });
            if (target !== null) {
              correctionSeekDone = true;
              element.currentTime = target;
              if (audio && Math.abs(audio.currentTime - target) > 0.35) {
                audio.currentTime = target;
              }
              return;
            }
          }
          settle();
        };
        const timer = window.setTimeout(settle, HANDBACK_START_TIMEOUT_MS);
        const poll = window.setInterval(checkBuffered, 100);
        const unsubscribe = usePlayerStore.subscribe(() => checkBuffered());
        checkBuffered();
      }),
    ];

    return () => {
      for (const subscription of subscriptions) {
        void subscription.then((unlisten) => unlisten()).catch(() => {});
      }
    };
  }, []);

  // Whatever ends the "playing in the pop-out" state here — a new video, the
  // queue being cleared, the watch page taking playback back — must also take
  // the pop-out window down with it.
  useEffect(() => {
    let previousMode = usePlayerStore.getState().videoPlayerMode;
    return usePlayerStore.subscribe((state) => {
      const mode = state.videoPlayerMode;
      if (mode === previousMode) return;
      const left = previousMode === "window";
      previousMode = mode;
      // A pop-out another window took over is not ours to close, and one
      // handing playback back closes itself once this window confirms.
      if (left && !lostPopoutRef.current && !handbackInProgressRef.current) {
        void dismissPopoutPlayer();
      }
      lostPopoutRef.current = false;
    });
  }, []);

  // Build the hidden pop-out shell while the video is playing here, well
  // before any minimize. The transition then only hands over a session to a
  // warm webview instead of creating one under the user's click.
  useEffect(() => {
    if (!popoutOnMinimize) return undefined;
    let timer: number | null = null;
    const maybePrewarm = () => {
      const store = usePlayerStore.getState();
      const videoId = store.currentVideo?.id;
      if (!videoId || !store.isPlaying || store.videoPlayerMode === "window") return;
      if (store.playbackStartedVideoId !== videoId) return;
      if (prewarmedForVideoRef.current === videoId) return;
      prewarmedForVideoRef.current = videoId;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        const alwaysOnTop =
          useAppSettingsStore.getState().values[SETTINGS.PIP_ALWAYS_ON_TOP] !== "false";
        void prewarmPipWindow(alwaysOnTop).catch(() => {
          prewarmedForVideoRef.current = null;
        });
      }, 2000);
    };
    maybePrewarm();
    const unsubscribe = usePlayerStore.subscribe(maybePrewarm);
    return () => {
      unsubscribe();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [popoutOnMinimize]);

  useEffect(() => {
    if (!popoutOnMinimize) return undefined;

    let disposed = false;
    let timer: number | null = null;
    const unlisteners: Array<() => void> = [];

    const checkMinimized = async () => {
      const store = usePlayerStore.getState();
      if (!store.currentVideo || !store.isPlaying) return;
      if (store.videoPlayerMode === "window") return;

      const minimized = await getCurrentWindow()
        .isMinimized()
        .catch(() => false);
      if (!minimized || disposed) return;
      await openPopoutPlayer();
    };

    const schedule = () => {
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        void checkMinimized();
      }, MINIMIZE_DEBOUNCE_MS);
    };

    const track = (pending: Promise<() => void>) => {
      void pending
        .then((unlisten) => {
          if (disposed) unlisten();
          else unlisteners.push(unlisten);
        })
        .catch(() => {});
    };

    try {
      const appWindow = getCurrentWindow();
      // No platform emits a minimize event of its own; a resize to nothing and a
      // focus loss are the two signals that reliably accompany one.
      track(appWindow.onResized(schedule));
      track(appWindow.onFocusChanged(({ payload: focused }) => {
        if (!focused) schedule();
      }));
    } catch {
      // Not running under Tauri (tests / plain vite preview).
    }

    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      for (const unlisten of unlisteners) unlisten();
    };
  }, [popoutOnMinimize]);
}
