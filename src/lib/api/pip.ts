import { getCurrentWindow } from "@tauri-apps/api/window";
import type { StreamInfo, VideoSummary } from "../../types/video";
import type { VideoFit } from "../../store/usePlayerStore";
import { invokeBackend } from "./errors";

/** Window label of the pop-out player; must match `commands::pip::PIP_WINDOW_LABEL`. */
export const PIP_WINDOW_LABEL = "pip";

/** Whether this window is the pop-out player. False outside Tauri. */
export function isPopOutWindow(): boolean {
  try {
    return getCurrentWindow().label === PIP_WINDOW_LABEL;
  } catch {
    return false;
  }
}

/** Hands the pointer to the OS, which moves this window until it is released. */
export function startWindowDrag(): Promise<void> {
  return getCurrentWindow().startDragging();
}

/**
 * Playback handed between the main window and the pop-out player. Both windows
 * run the same bundle in separate JS contexts, so nothing is shared implicitly —
 * the queue travels with the handoff and each side hydrates its own store.
 */
export interface PipSession {
  /** Identifies this handoff; events from an earlier one are ignored. */
  handoffId: string;
  queue: VideoSummary[];
  currentIndex: number;
  positionSeconds: number;
  playing: boolean;
  alwaysOnTop: boolean;
  /** Playback speed the main window was playing at, so the pop-out resumes at the same speed. */
  playbackRate: number;
  /** The viewer's chosen quality ("auto" or a variant id), so the pop-out resumes at the same quality instead of re-picking from the preferred-quality setting. */
  selectedQualityId: string | null;
  /** Volume, mute and boost exactly as the main window had them; persisted settings can lag a recent change. */
  volume: number;
  muted: boolean;
  volumeBoost: number;
  /** The audio track chosen in the main window, so an alternate language survives the swap. */
  selectedAudioTrackId: string | null;
  /** The chosen resize mode, so Fill/Zoom survive minimising instead of resetting to Fit. */
  videoFit: VideoFit;
  /** Settings the main window already read from SQLite. Carried so the pop-out
   * can pick a quality and buffer profile without one round trip per setting. */
  settings: Record<string, string>;
  /** The stream the main window already resolved, so the pop-out reuses it
   * instead of walking the client ladder again for the same video. */
  stream: { info: StreamInfo; resolvedAt: number } | null;
  /** True when the main window is still playing and will hand over on cue: the
   * pop-out warms up silently rather than doubling the audio. */
  silentUntilTakeover: boolean;
}

/** Pop-out → main: playback state, so the watch page stays in step. */
export interface PipProgressPayload {
  videoId: string;
  positionSeconds: number;
  durationSeconds: number;
  playing: boolean;
  sampledAtMs: number;
}

/** Pop-out → main: the queue advanced inside the pop-out. The index is not
 * carried: the two windows' queues can diverge once the pop-out appends an
 * autoplay pick, so the main window places the video in its own queue. */
export interface PipVideoChangedPayload {
  video: VideoSummary;
}

/** Pop-out → main: playback is coming back, at this position. */
export interface PipHandbackPayload {
  handoffId: string;
  videoId: string;
  positionSeconds: number;
  sampledAtMs: number;
  playing: boolean;
  volume: number;
  muted: boolean;
  /** True when the user asked to return to the full player rather than just closing. */
  expand: boolean;
  /** The stream the pop-out already resolved, so the main window primes its own cache and resumes without walking the client ladder again. */
  stream: { info: StreamInfo; resolvedAt: number } | null;
  /** Playback speed and chosen quality the pop-out was playing at. */
  playbackRate: number;
  selectedQualityId: string | null;
  volumeBoost: number;
  selectedAudioTrackId: string | null;
  videoFit: VideoFit;
}

/** Pop-out → main: decoding (video and audio) has started, the swap can happen now. */
export interface PipReadyPayload {
  handoffId: string;
  videoId: string;
}

/** Main → pop-out: stop shadowing, this is the exact position to continue from. */
export interface PipTakeoverPayload {
  handoffId: string;
  videoId: string;
  positionSeconds: number;
  /** When `positionSeconds` was sampled, so the pop-out can extrapolate to the live position. */
  sampledAtMs: number;
  playing: boolean;
  volume: number;
  muted: boolean;
  volumeBoost: number;
  selectedQualityId: string | null;
  selectedAudioTrackId: string | null;
  videoFit: VideoFit;
  /** Playback speed at the swap, in case it changed while the pop-out warmed up. */
  playbackRate: number;
}

/** Pop-out → main: the takeover seek settled and this window is audible now. */
export interface PipTakeoverAppliedPayload {
  handoffId: string;
  videoId: string;
}

/** Main → pop-out while it warms up: where playback has actually reached, so the pop-out can shadow the live position silently instead of discovering the gap only at the swap. */
export interface PipWarmupProgressPayload {
  handoffId: string;
  videoId: string;
  positionSeconds: number;
  sampledAtMs: number;
  playing: boolean;
  playbackRate: number;
  volume: number;
  muted: boolean;
  volumeBoost: number;
  selectedAudioTrackId: string | null;
  videoFit: VideoFit;
}

/** Main → pop-out: playback is running here again, the pop-out can close. */
export interface PipHandbackAppliedPayload {
  handoffId: string;
  videoId: string;
}

export const PIP_EVENTS = {
  /** Backend → pop-out: a new handoff replaced the session it is playing. */
  sessionChanged: "youglidetube:pip-session-changed",
  progress: "youglidetube:pip-progress",
  videoChanged: "youglidetube:pip-video-changed",
  handback: "youglidetube:pip-handback",
  /** Pop-out → main: decoding has started, the swap can happen now. */
  ready: "youglidetube:pip-ready",
  takeover: "youglidetube:pip-takeover",
  /** Pop-out → main: takeover applied and audible; the main window can stop. */
  takeoverApplied: "youglidetube:pip-takeover-applied",
  /** Main → pop-out: handback applied and playing; the pop-out can close. */
  handbackApplied: "youglidetube:pip-handback-applied",
  /** Main → pop-out: live position while the pop-out warms up. */
  warmupProgress: "youglidetube:pip-warmup-progress",
  /** App window → other app windows: this one now owns the pop-out. */
  claimed: "youglidetube:pip-claimed",
} as const;

export function openPipWindow(session: PipSession): Promise<void> {
  return invokeBackend("open_pip_window", { session });
}

export function getPipSession(): Promise<PipSession | null> {
  return invokeBackend("pip_session");
}

/** Builds the hidden pop-out shell ahead of a minimize, so the transition is warm. */
export function prewarmPipWindow(alwaysOnTop: boolean): Promise<void> {
  return invokeBackend("prewarm_pip_window", { alwaysOnTop });
}

/** Stops and hides the pop-out, keeping its shell for the next handoff. */
export function parkPipWindow(handoffId?: string): Promise<void> {
  return invokeBackend("park_pip_window", { handoffId: handoffId ?? null });
}

export function setPipAlwaysOnTop(alwaysOnTop: boolean): Promise<void> {
  return invokeBackend("set_pip_always_on_top", { alwaysOnTop });
}

export function markPipWindowReady(): Promise<void> {
  return invokeBackend("pip_window_ready");
}

export function focusMainWindow(): Promise<void> {
  return invokeBackend("focus_main_window");
}

/** Raises the window the pop-out's video came from. */
export function focusPipSourceWindow(): Promise<void> {
  return invokeBackend("focus_pip_source_window");
}
