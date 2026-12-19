import { emit, listen } from "@tauri-apps/api/event";

import { useAppSettingsStore } from "../store/useAppSettingsStore";
import { usePlayerStore } from "../store/usePlayerStore";
import { logToBackend } from "./diagnostics";
import { CURRENT_WINDOW_LABEL } from "./appWindow";
import { SETTINGS } from "./settings/schema";
import { HANDOFF_STREAM_MAX_AGE_MS, readStreamInfoEntry } from "./streamResolution";
import { extrapolatedPosition } from "./pipTakeover";
import {
  PIP_EVENTS,
  parkPipWindow,
  openPipWindow,
  type PipHandbackPayload,
  type PipReadyPayload,
  type PipTakeoverAppliedPayload,
  type PipTakeoverPayload,
  type PipWarmupProgressPayload,
} from "./api/pip";

/** Main window → pop-out: hand playback back to the full player. */
export const PIP_RETURN_REQUEST_EVENT = "youglidetube:pip-return-requested";

/**
 * How long this window keeps playing while the pop-out warms up. Long enough to
 * cover a cold webview on a slow machine. Past it the handoff is abandoned and
 * playback stays here: swapping into a pop-out that never started decoding is
 * how the video ended up playing with no audio at all.
 */
const HANDOFF_READY_TIMEOUT_MS = 15_000;

/**
 * How long the swap waits for the pop-out to confirm it is audible before this
 * window stops anyway. The pop-out unmutes only after its takeover seek has
 * settled, so this covers that seek plus the event round trip.
 */
const TAKEOVER_APPLIED_TIMEOUT_MS = 7_000;

/** How often the main window tells a warming-up pop-out where playback has reached. */
const WARMUP_PROGRESS_INTERVAL_MS = 250;

type HandoffOutcome = "ready" | "timeout" | "aborted";

interface PendingWait {
  promise: Promise<HandoffOutcome>;
  cancel: () => void;
}

/**
 * Waits for the pop-out to report that it is actually decoding this handoff.
 * Also watches for a handback, which is how a pop-out closed before it ever
 * started announces itself — that aborts the swap and leaves playback here.
 * Registered before the window opens so a fast reused pop-out cannot answer
 * before anyone is listening.
 */
function waitForPopoutReady(handoffId: string, videoId: string): PendingWait {
  let finish: (outcome: HandoffOutcome) => void = () => {};
  const promise = new Promise<HandoffOutcome>((resolve) => {
    let settled = false;
    const disposers: Array<() => void> = [];

    finish = (outcome: HandoffOutcome) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      for (const dispose of disposers) dispose();
      resolve(outcome);
    };

    const timer = window.setTimeout(() => finish("timeout"), HANDOFF_READY_TIMEOUT_MS);

    const track = (pending: Promise<() => void>) => {
      void pending
        .then((dispose) => {
          if (settled) dispose();
          else disposers.push(dispose);
        })
        .catch(() => finish("timeout"));
    };

    track(
      listen<PipReadyPayload>(PIP_EVENTS.ready, ({ payload }) => {
        if (payload?.handoffId === handoffId && payload.videoId === videoId) finish("ready");
      }),
    );
    track(
      listen<PipHandbackPayload>(PIP_EVENTS.handback, ({ payload }) => {
        if (payload?.handoffId === handoffId) finish("aborted");
      }),
    );
  });
  return { promise, cancel: () => finish("aborted") };
}

/** Waits for the pop-out to confirm the takeover landed and it is audible. */
function waitForTakeoverApplied(handoffId: string, videoId: string): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const disposers: Array<() => void> = [];
    const finish = (applied: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      for (const dispose of disposers) dispose();
      resolve(applied);
    };
    const timer = window.setTimeout(() => finish(false), TAKEOVER_APPLIED_TIMEOUT_MS);
    void listen<PipTakeoverAppliedPayload>(PIP_EVENTS.takeoverApplied, ({ payload }) => {
      if (payload?.handoffId === handoffId && payload.videoId === videoId) finish(true);
    })
      .then((dispose) => {
        if (settled) dispose();
        else disposers.push(dispose);
      })
      .catch(() => finish(false));
  });
}

/** The live position of this window's playback, extrapolated from the last timeupdate sample. */
function livePositionSeconds(): { positionSeconds: number; sampledAtMs: number } {
  const store = usePlayerStore.getState();
  const nowMs = Date.now();
  return {
    positionSeconds: extrapolatedPosition({
      positionSeconds: store.currentTime,
      sampledAtMs: store.currentTimeUpdatedAtMs,
      nowMs,
      playbackRate: store.playbackRate,
      playing: store.isPlaying,
    }),
    sampledAtMs: nowMs,
  };
}

const newHandoffId = (): string =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

/**
 * Moves playback from the main window into the pop-out player window.
 *
 * Two OS windows are two webviews with separate DOM, so the media element cannot
 * travel between them the way the in-app mini player moves a node — the pop-out
 * has to build its own. What it does not have to do is start from nothing: it
 * inherits this window's resolved stream and settings, warms up silently while
 * this window keeps playing, and only then does the swap, seeking to the exact
 * position playback reached. This window stops only once the pop-out confirms
 * it is audible, so the swap has neither a silent gap nor double audio beyond
 * one event round trip.
 *
 * Returns false when the pop-out could not be opened, so callers can fall back
 * to the in-app mini player rather than dropping playback.
 */
export async function openPopoutPlayer(): Promise<boolean> {
  const store = usePlayerStore.getState();
  const video = store.currentVideo;
  if (!video) return false;
  if (store.isPipHandoffInProgress) return true;

  const hasQueue = store.queue.length > 0;
  const queue = hasQueue ? store.queue : [video];
  const currentIndex = hasQueue ? Math.max(store.currentIndex, 0) : 0;
  const settingsValues = useAppSettingsStore.getState().values;
  const alwaysOnTop = settingsValues[SETTINGS.PIP_ALWAYS_ON_TOP] !== "false";
  const cachedStream = readStreamInfoEntry(video.id, HANDOFF_STREAM_MAX_AGE_MS);
  // A paused handoff has nothing to keep playing through, so it swaps at once.
  const silentUntilTakeover = store.isPlaying;
  const handoffId = newHandoffId();
  const readyWait = silentUntilTakeover ? waitForPopoutReady(handoffId, video.id) : null;

  store.setPipHandoffInProgress(true);
  try {
    await openPipWindow({
      handoffId,
      queue,
      currentIndex,
      positionSeconds: livePositionSeconds().positionSeconds,
      playing: store.isPlaying,
      alwaysOnTop,
      playbackRate: store.playbackRate,
      selectedQualityId: store.selectedQualityId,
      volume: store.volume,
      muted: store.muted,
      volumeBoost: store.volumeBoost,
      selectedAudioTrackId: store.selectedAudioTrackId,
      videoFit: store.videoFit,
      // The persisted volume can lag a change made moments ago; the snapshot
      // the pop-out hydrates from must carry the level actually playing.
      settings: {
        ...settingsValues,
        [SETTINGS.PLAYER_VOLUME]: String(store.volume),
        [SETTINGS.PLAYER_MUTED]: String(store.muted),
        [SETTINGS.PLAYER_VOLUME_BOOST]: String(store.volumeBoost),
      } as Record<string, string>,
      stream: cachedStream ? { info: cachedStream.info, resolvedAt: cachedStream.resolvedAt } : null,
      silentUntilTakeover,
    });
    // Only one pop-out exists; another window that had it loses it to this one.
    void emit(PIP_EVENTS.claimed, { source: CURRENT_WINDOW_LABEL }).catch(() => {});
  } catch (error) {
    readyWait?.cancel();
    store.setPipHandoffInProgress(false);
    void logToBackend("warn", "pop-out player window failed to open", {
      videoId: video.id,
      cause: String(error),
    });
    return false;
  }

  if (!silentUntilTakeover || !readyWait) {
    usePlayerStore.getState().enterVideoWindowPip();
    usePlayerStore.getState().setPipHandoffInProgress(false);
    return true;
  }

  // While the pop-out warms up it plays silently from the position captured
  // above, which falls behind the main window second by second. Telling it
  // where playback actually is lets it shadow the live position (and buffer
  // ahead of it) while still silent, so the swap itself needs no catch-up seek.
  const warmupTimer = window.setInterval(() => {
    const live = usePlayerStore.getState();
    if (!live.currentVideo || live.currentVideo.id !== video.id) return;
    const { positionSeconds, sampledAtMs } = livePositionSeconds();
    void emit(PIP_EVENTS.warmupProgress, {
      handoffId,
      videoId: video.id,
      positionSeconds,
      sampledAtMs,
      playing: live.isPlaying,
      playbackRate: live.playbackRate,
      volume: live.volume,
      muted: live.muted,
      volumeBoost: live.volumeBoost,
      selectedAudioTrackId: live.selectedAudioTrackId,
      videoFit: live.videoFit,
    } satisfies PipWarmupProgressPayload).catch(() => {});
  }, WARMUP_PROGRESS_INTERVAL_MS);

  let outcome: HandoffOutcome;
  try {
    outcome = await readyWait.promise;
  } finally {
    window.clearInterval(warmupTimer);
  }

  const finishInProgress = () => usePlayerStore.getState().setPipHandoffInProgress(false);

  // The visibility pause that background-play-off owes a hidden window is
  // deferred while a handoff runs; a handoff that never lands must not leave
  // playback running hidden behind it.
  const pauseIfHiddenWithoutBackgroundPlay = () => {
    const backgroundPlay = useAppSettingsStore.getState().values[SETTINGS.BACKGROUND_PLAY] !== "false";
    if (!backgroundPlay && document.hidden) {
      usePlayerStore.getState().setIsPlaying(false);
    }
  };

  if (outcome === "aborted") {
    // The pop-out went away before it played anything; playback never left.
    void logToBackend("info", "pop-out handoff aborted before takeover", { videoId: video.id });
    pauseIfHiddenWithoutBackgroundPlay();
    finishInProgress();
    return true;
  }

  if (outcome === "timeout") {
    // The pop-out never started decoding. Keep playing here and take the
    // pop-out down rather than swapping into silence.
    void logToBackend("warn", "pop-out handoff timed out; playback stays in the main window", {
      videoId: video.id,
    });
    await dismissPopoutPlayer(handoffId);
    pauseIfHiddenWithoutBackgroundPlay();
    finishInProgress();
    return true;
  }

  const current = usePlayerStore.getState();
  // The video can have changed or stopped while the pop-out was warming up.
  if (!current.currentVideo || current.currentVideo.id !== video.id) {
    finishInProgress();
    return true;
  }

  const appliedWait = waitForTakeoverApplied(handoffId, video.id);
  const { positionSeconds, sampledAtMs } = livePositionSeconds();
  await emit(PIP_EVENTS.takeover, {
    handoffId,
    videoId: video.id,
    positionSeconds,
    sampledAtMs,
    playing: current.isPlaying,
    volume: current.volume,
    muted: current.muted,
    volumeBoost: current.volumeBoost,
    selectedQualityId: current.selectedQualityId,
    selectedAudioTrackId: current.selectedAudioTrackId,
    videoFit: current.videoFit,
    playbackRate: current.playbackRate,
  } satisfies PipTakeoverPayload).catch(() => {});

  const applied = await appliedWait;
  if (!applied) {
    void logToBackend("warn", "pop-out takeover was not confirmed; swapping anyway", {
      videoId: video.id,
    });
  }
  usePlayerStore.getState().enterVideoWindowPip();
  finishInProgress();
  return true;
}

/**
 * Asks the pop-out to return playback to the main window. The pop-out owns the
 * authoritative position, so the request goes to it rather than closing the
 * window from here and guessing where playback got to.
 */
export async function requestPopoutReturn(): Promise<void> {
  await emit(PIP_RETURN_REQUEST_EVENT).catch(() => {});
}

/**
 * Parks the pop-out — used when this window takes over playback. The shell
 * stays warm and hidden for the next minimize instead of being destroyed.
 */
export async function dismissPopoutPlayer(handoffId?: string): Promise<void> {
  await parkPipWindow(handoffId).catch(() => {});
}
