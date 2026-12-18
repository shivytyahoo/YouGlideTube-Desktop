import { act, createElement, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SETTINGS } from "./settings/schema";
import {
  orderSourceModesForStream,
  preservedQualityId,
  useVideoStream,
} from "./useVideoStream";
import { usePlayerStore } from "../store/usePlayerStore";
import { useDownloadsLibraryStore } from "../store/useDownloadsLibraryStore";
import { useAppSettingsStore } from "../store/useAppSettingsStore";
import { getStreamInfo } from "./api/youtube";
import { addWatchRecord } from "./api/db";
import { getLocalStream } from "./api/localMedia";
import { clearStreamInfoCache } from "./streamResolution";

vi.mock("./api/youtube", () => ({ getStreamInfo: vi.fn() }));
vi.mock("./api/db", () => ({
  addWatchRecord: vi.fn().mockResolvedValue(undefined),
  getSetting: vi.fn().mockResolvedValue(null),
  setSetting: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("./api/localMedia", () => ({ getLocalStream: vi.fn(), getLocalCover: vi.fn().mockResolvedValue(null) }));
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { vi.unstubAllGlobals(); clearStreamInfoCache(); localStorage.clear(); });

it("keeps the resolved source and resume position when metadata enriches the same video", async () => {
  vi.stubGlobal("MediaSource", { isTypeSupported: (mime: string) => mime.includes("avc1") || mime.includes("mp4a") });
  useDownloadsLibraryStore.setState({ loaded: true, records: [] });
  useAppSettingsStore.setState({ values: {} });
  usePlayerStore.setState({ currentVideo: { id: "video", title: "", channelName: "" }, queue: [{ id: "video", title: "", channelName: "" }] });
  localStorage.setItem("flow_watch_progress:video", JSON.stringify({ currentTime: 25, duration: 300 }));
  vi.mocked(getStreamInfo).mockResolvedValue({
    streamId: "s", localUrl: "video", expiresAt: "", captions: [], dashManifestUrl: "manifest",
    variants: [{ id: "v", localUrl: "video", mimeType: 'video/mp4; codecs="avc1.4d401f"', qualityLabel: "720p", isPlayable: true, isDefault: true, hasAudio: false, isVideoOnly: true, deliveryMethod: "progressive" }],
    audioTracks: [{ id: "a", label: "Original", localUrl: "audio", mimeType: 'audio/mp4; codecs="mp4a.40.2"', isDefault: true, available: true }],
  });
  let latest!: ReturnType<typeof useVideoStream>;
  function Harness() { latest = useVideoStream("video"); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(StrictMode, null, createElement(Harness))));
    expect(latest.sourceMode).toBe("dash-native");
    expect(latest.resumeTime).toBe(25);
    await act(async () => usePlayerStore.getState().enrichCurrentVideo("video", { title: "Loaded", channelName: "Channel" }));
    expect(latest.dashManifestUrl).toBe("manifest");
    expect(latest.resumeTime).toBe(25);
    expect(latest.loadingStream).toBe(false);
    expect(getStreamInfo).toHaveBeenCalledTimes(1);
  } finally { await act(async () => root.unmount()); }
});

it("names the stream's video only once that video's source is set", async () => {
  vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
  useDownloadsLibraryStore.setState({ loaded: true, records: [] });
  useAppSettingsStore.setState({ values: {} });
  const info = {
    streamId: "s", localUrl: "video", expiresAt: "", captions: [], dashManifestUrl: "manifest",
    variants: [{ id: "v", localUrl: "video", mimeType: 'video/mp4; codecs="avc1.4d401f"', qualityLabel: "720p", isPlayable: true, isDefault: true, hasAudio: true, isVideoOnly: false, deliveryMethod: "progressive" }],
    audioTracks: [],
  };
  let answerNext!: (value: typeof info) => void;
  vi.mocked(getStreamInfo)
    .mockResolvedValueOnce(info)
    .mockReturnValueOnce(new Promise((resolve) => { answerNext = resolve; }) as never);
  usePlayerStore.setState({ currentVideo: { id: "first", title: "", channelName: "" } });
  let latest!: ReturnType<typeof useVideoStream>;
  function Harness() { latest = useVideoStream(usePlayerStore((s) => s.currentVideo?.id)); return null; }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(createElement(Harness)));
    expect(latest.streamVideoId).toBe("first");
    await act(async () => usePlayerStore.setState({ currentVideo: { id: "second", title: "", channelName: "" } }));
    expect(latest.streamVideoId).toBeNull();
    await act(async () => answerNext(info));
    expect(latest.streamVideoId).toBe("second");
  } finally { await act(async () => root.unmount()); }
});

describe("recovering a long video", () => {
  const info = {
    streamId: "s", localUrl: "video", expiresAt: "", captions: [], dashManifestUrl: "manifest",
    variants: [{ id: "v", localUrl: "video", mimeType: 'video/mp4; codecs="avc1.4d401f"', qualityLabel: "720p", isPlayable: true, isDefault: true, hasAudio: false, isVideoOnly: true, deliveryMethod: "progressive" }],
    audioTracks: [{ id: "a", label: "Original", localUrl: "audio", mimeType: 'audio/mp4; codecs="mp4a.40.2"', isDefault: true, available: true }],
  };

  async function mountAt(savedSeconds: number) {
    vi.stubGlobal("MediaSource", { isTypeSupported: (mime: string) => mime.includes("avc1") || mime.includes("mp4a") });
    useDownloadsLibraryStore.setState({ loaded: true, records: [] });
    useAppSettingsStore.setState({ values: {} });
    usePlayerStore.setState({ currentVideo: { id: "long", title: "", channelName: "", durationSeconds: 3600 }, currentTime: 0 });
    localStorage.setItem("flow_watch_progress:long", JSON.stringify({ currentTime: savedSeconds, duration: 3600 }));
    vi.mocked(getStreamInfo).mockReset().mockResolvedValue(info);
    const state = { latest: null as unknown as ReturnType<typeof useVideoStream> };
    function Harness() { state.latest = useVideoStream("long"); return null; }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Harness)));
    return { state, root };
  }

  it("hands the next source the saved position when the first never played", async () => {
    const { state, root } = await mountAt(2400);
    try {
      expect(state.latest.sourceMode).toBe("dash-native");
      expect(state.latest.resumeTime).toBe(2400);
      // A swap reset the element, and the store heard 0.
      usePlayerStore.setState({ currentTime: 0 });
      await act(async () => state.latest.onRetrySource("media-error"));
      expect(state.latest.sourceMode).toBe("direct");
      expect(state.latest.resumeTime).toBe(2400);
      expect(getStreamInfo).toHaveBeenCalledTimes(1);
    } finally { await act(async () => root.unmount()); }
  });

  it("fetches fresh links and resumes where playback stopped", async () => {
    const { state, root } = await mountAt(2400);
    try {
      await act(async () => state.latest.notePlaybackTime(2450));
      usePlayerStore.setState({ currentTime: 0 });
      await act(async () => state.latest.onRetrySource("buffering-stall"));
      expect(getStreamInfo).toHaveBeenCalledTimes(2);
      expect(state.latest.resumeTime).toBe(2450);
      // The fresh source has not played yet, so a second failure keeps 2450.
      await act(async () => state.latest.onRetrySource("media-error"));
      expect(state.latest.resumeTime).toBe(2450);
    } finally { await act(async () => root.unmount()); }
  });
});

describe("a SABR session that dies mid-playback", () => {
  it("tries the next source mode before paying for a fresh ladder walk", async () => {
    vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
    useDownloadsLibraryStore.setState({ loaded: true, records: [] });
    useAppSettingsStore.setState({ values: {} });
    usePlayerStore.setState({ currentVideo: { id: "sabr-video", title: "", channelName: "" }, currentTime: 0 });
    // SABR-only resolve: no direct URLs, no synthetic DASH manifest, but an
    // HLS manifest is left to try — the mode order puts sabr-dash first.
    vi.mocked(getStreamInfo).mockReset().mockResolvedValue({
      streamId: "s", localUrl: "", expiresAt: "", captions: [],
      variants: [], audioTracks: [],
      hlsManifestUrl: "hls-manifest",
      sabr: { available: true, manifestUrl: "sabr-manifest", requiresPoToken: false },
    });
    const state = { latest: null as unknown as ReturnType<typeof useVideoStream> };
    function Harness() { state.latest = useVideoStream("sabr-video"); return null; }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Harness)));
      expect(state.latest.sourceMode).toBe("sabr-dash");
      // The SABR session played, then died on attestation.
      await act(async () => state.latest.notePlaybackTime(30));
      usePlayerStore.setState({ currentTime: 0 });
      await act(async () => state.latest.onRetrySource("dash:segment-download"));
      // The already-resolved HLS mode is tried first — no fresh resolve.
      expect(state.latest.sourceMode).toBe("hls");
      expect(getStreamInfo).toHaveBeenCalledTimes(1);
    } finally { await act(async () => root.unmount()); }
  });

  it("still re-resolves once no unused source mode remains", async () => {
    vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
    useDownloadsLibraryStore.setState({ loaded: true, records: [] });
    useAppSettingsStore.setState({ values: {} });
    usePlayerStore.setState({ currentVideo: { id: "sabr-only", title: "", channelName: "" }, currentTime: 0 });
    vi.mocked(getStreamInfo).mockReset().mockResolvedValue({
      streamId: "s", localUrl: "", expiresAt: "", captions: [],
      variants: [], audioTracks: [],
      sabr: { available: true, manifestUrl: "sabr-manifest", requiresPoToken: false },
    });
    const state = { latest: null as unknown as ReturnType<typeof useVideoStream> };
    function Harness() { state.latest = useVideoStream("sabr-only"); return null; }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Harness)));
      expect(state.latest.sourceMode).toBe("sabr-dash");
      await act(async () => state.latest.notePlaybackTime(30));
      usePlayerStore.setState({ currentTime: 0 });
      await act(async () => state.latest.onRetrySource("dash:segment-download"));
      expect(getStreamInfo).toHaveBeenCalledTimes(2);
    } finally { await act(async () => root.unmount()); }
  });
});

describe("a video the queue moved to", () => {
  it("starts from the top, and keeps its place when a quality change reloads it", async () => {
    vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
    useDownloadsLibraryStore.setState({ loaded: true, records: [] });
    useAppSettingsStore.setState({ values: {} });
    usePlayerStore.setState({
      currentVideo: { id: "next", title: "", channelName: "" },
      queueAdvanceVideoId: "next",
      playbackStartedVideoId: null,
    });
    localStorage.setItem("flow_watch_progress:next", JSON.stringify({ currentTime: 120, duration: 600 }));
    vi.mocked(getStreamInfo).mockReset().mockResolvedValue({
      streamId: "s", localUrl: "video", expiresAt: "", captions: [], dashManifestUrl: "manifest",
      variants: [{ id: "v", localUrl: "video", mimeType: 'video/mp4; codecs="avc1.4d401f"', qualityLabel: "720p", isPlayable: true, isDefault: true, hasAudio: true, isVideoOnly: false, deliveryMethod: "progressive" }],
      audioTracks: [],
    });
    let latest!: ReturnType<typeof useVideoStream>;
    function Harness() { latest = useVideoStream("next"); return null; }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Harness)));
      expect(latest.resumeTime).toBe(0);
      await act(async () => usePlayerStore.getState().markPlaybackStarted("next"));
      await act(async () => useAppSettingsStore.setState({ values: { [SETTINGS.DEFAULT_QUALITY_WIFI]: "720p" } }));
      expect(latest.resumeTime).toBe(120);
    } finally {
      await act(async () => root.unmount());
      usePlayerStore.setState({ queueAdvanceVideoId: null, playbackStartedVideoId: null });
    }
  });
});

describe("fetching fresh links", () => {
  const info = {
    streamId: "s", localUrl: "video", expiresAt: "", captions: [], dashManifestUrl: "manifest",
    variants: [{ id: "v", localUrl: "video", mimeType: 'video/mp4; codecs="avc1.4d401f"', qualityLabel: "720p", isPlayable: true, isDefault: true, hasAudio: false, isVideoOnly: true, deliveryMethod: "progressive" }],
    audioTracks: [{ id: "a", label: "Original", localUrl: "audio", mimeType: 'audio/mp4; codecs="mp4a.40.2"', isDefault: true, available: true }],
  };

  async function mount() {
    vi.stubGlobal("MediaSource", { isTypeSupported: (mime: string) => mime.includes("avc1") || mime.includes("mp4a") });
    useDownloadsLibraryStore.setState({ loaded: true, records: [] });
    useAppSettingsStore.setState({ values: {} });
    usePlayerStore.setState({ currentVideo: { id: "first", title: "", channelName: "" } });
    vi.mocked(getStreamInfo).mockReset().mockResolvedValue(info);
    const state = { latest: null as unknown as ReturnType<typeof useVideoStream> };
    function Harness() { state.latest = useVideoStream(usePlayerStore((s) => s.currentVideo?.id)); return null; }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Harness)));
    return { state, root };
  }

  it("shows loading, and drops an answer that arrives after the video changed", async () => {
    const { state, root } = await mount();
    try {
      let answer!: (value: typeof info) => void;
      vi.mocked(getStreamInfo)
        .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }) as never)
        .mockReturnValueOnce(new Promise(() => {}) as never);
      await act(async () => state.latest.onHardRetry());
      expect(state.latest.loadingStream).toBe(true);
      await act(async () => usePlayerStore.setState({ currentVideo: { id: "second", title: "", channelName: "" } }));
      await act(async () => answer({ ...info, dashManifestUrl: "stale" }));
      expect(state.latest.dashManifestUrl).toBeNull();
      expect(state.latest.streamVideoId).toBeNull();
    } finally { await act(async () => root.unmount()); }
  });

  it("reports an error when the fresh links have no playable source", async () => {
    const { state, root } = await mount();
    try {
      vi.mocked(getStreamInfo).mockResolvedValueOnce({ ...info, dashManifestUrl: undefined, variants: [], audioTracks: [], localUrl: "" } as never);
      await act(async () => state.latest.onHardRetry());
      expect(state.latest.sourceMode).toBe("unavailable");
      expect(state.latest.streamErrorKind).toBe("streaming");
      expect(state.latest.loadingStream).toBe(false);
    } finally { await act(async () => root.unmount()); }
  });

  it("holds source fallback while the retry runs, and gives up after a minute", async () => {
    const { state, root } = await mount();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      vi.mocked(getStreamInfo).mockReturnValueOnce(new Promise(() => {}) as never);
      await act(async () => state.latest.onHardRetry());
      await act(async () => state.latest.onRetrySource("media-error:4"));
      expect(state.latest.sourceMode).toBe("dash-native");
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(state.latest.streamErrorKind).toBe("network");
      expect(state.latest.loadingStream).toBe(false);
    } finally {
      vi.useRealTimers();
      await act(async () => root.unmount());
    }
  });

  it("stops spinning and reports an error when the first resolve hangs", async () => {
    const { state, root } = await mount();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // The resolve never answers; the 60s bound must end the spinner with
      // a surfaced error instead of "Resolving stream" forever.
      vi.mocked(getStreamInfo).mockReturnValue(new Promise(() => {}) as never);
      await act(async () => usePlayerStore.setState({ currentVideo: { id: "second", title: "", channelName: "" } }));
      expect(state.latest.loadingStream).toBe(true);
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(state.latest.streamErrorKind).toBe("network");
      expect(state.latest.streamError).toMatch(/timed out/i);
      expect(state.latest.loadingStream).toBe(false);
    } finally {
      vi.useRealTimers();
      await act(async () => root.unmount());
    }
  });
});

describe("a library file in the video player", () => {
  const LOCAL_ID = "local_0123456789abcdef";
  const local = {
    url: "http://127.0.0.1:1/stream/token",
    contentType: "video/mp4",
    title: "From the file",
    artist: "An artist",
    videoCodec: "",
    audioCodec: "",
    durationSeconds: 300,
    positionSeconds: 40,
    lyrics: null,
    captions: [],
  };

  async function render(run: (latest: () => ReturnType<typeof useVideoStream>) => Promise<void> | void) {
    useDownloadsLibraryStore.setState({ loaded: true, records: [] });
    useAppSettingsStore.setState({ values: {} });
    usePlayerStore.setState({ currentVideo: { id: LOCAL_ID, title: "", channelName: "" }, queue: [] });
    let latest!: ReturnType<typeof useVideoStream>;
    function Harness() { latest = useVideoStream(LOCAL_ID); return null; }
    const root = createRoot(document.createElement("div"));
    try {
      await act(async () => root.render(createElement(Harness)));
      await run(() => latest);
    } finally { await act(async () => root.unmount()); }
  }

  it("plays from the file, resumes, fills in a cold open and writes no history", async () => {
    vi.mocked(getStreamInfo).mockClear();
    vi.mocked(addWatchRecord).mockClear();
    vi.mocked(getLocalStream).mockResolvedValue(local);
    await render((latest) => {
      expect(latest().streamUrl).toBe(local.url);
      expect(latest().sourceMode).toBe("direct");
      expect(latest().resumeTime).toBe(40);
      expect(usePlayerStore.getState().currentVideo?.title).toBe("From the file");
      expect(getStreamInfo).not.toHaveBeenCalled();
      expect(addWatchRecord).not.toHaveBeenCalled();
    });
  });

  it("starts over when the last play reached the very end", async () => {
    vi.mocked(getLocalStream).mockResolvedValue({ ...local, positionSeconds: 295 });
    await render((latest) => expect(latest().resumeTime).toBe(0));
  });

  it("shows a specific error when the file is gone", async () => {
    vi.mocked(getLocalStream).mockRejectedValue({ kind: "localFileMissing", message: "gone" });
    await render((latest) => {
      expect(latest().streamErrorKind).toBe("localFileMissing");
      expect(latest().streamUrl).toBeNull();
    });
  });

  it("turns a media element error into a specific error rather than a blank player", async () => {
    vi.mocked(getLocalStream).mockResolvedValue(local);
    await render(async (latest) => {
      await act(async () => latest().onRetrySource("media-error:4"));
      expect(latest().streamErrorKind).toBe("localFormatUnsupported");
    });
  });

  it("offers the file's subtitles, and one picked later joins them", async () => {
    const track = { id: "a", label: "Film.en.srt", languageCode: "en", url: "http://127.0.0.1:1/stream/a", isAutoGenerated: false };
    vi.mocked(getLocalStream).mockResolvedValue({ ...local, captions: [track] });
    await render(async (latest) => {
      expect(latest().captions).toEqual([track]);
      const picked = { ...track, id: "b", label: "mine.srt" };
      await act(async () => usePlayerStore.getState().setCaptions([track, picked]));
      expect(latest().captions).toEqual([track, picked]);
    });
  });

  it("a stall on a slow drive is not an error", async () => {
    vi.mocked(getLocalStream).mockResolvedValue(local);
    await render(async (latest) => {
      await act(async () => latest().onRetrySource("buffering-stall"));
      expect(latest().streamError).toBeNull();
    });
  });

  it("a retry reads the file again without asking YouTube", async () => {
    vi.mocked(getStreamInfo).mockClear();
    vi.mocked(getLocalStream).mockRejectedValueOnce({ kind: "localFileMissing", message: "gone" });
    vi.mocked(getLocalStream).mockResolvedValue(local);
    await render(async (latest) => {
      expect(latest().streamErrorKind).toBe("localFileMissing");
      await act(async () => latest().onHardRetry());
      expect(latest().streamErrorKind).toBeNull();
      expect(latest().streamUrl).toBe(local.url);
      expect(getStreamInfo).not.toHaveBeenCalled();
    });
  });
});

describe("playback method preference", () => {
  const fullInfo = {
    streamId: "s", localUrl: "video", expiresAt: "", captions: [],
    isLive: false,
    dashManifestUrl: "manifest",
    hlsManifestUrl: "hls-manifest",
    sabr: { available: true, manifestUrl: "sabr-manifest", requiresPoToken: false },
    variants: [{ id: "v", localUrl: "video", mimeType: 'video/mp4; codecs="avc1.4d401f"', qualityLabel: "720p", height: 720, isPlayable: true, isDefault: true, hasAudio: true, isVideoOnly: false, deliveryMethod: "progressive" }],
    audioTracks: [{ id: "a", label: "Original", localUrl: "audio", mimeType: 'audio/mp4; codecs="mp4a.40.2"', isDefault: true, available: true }],
  };

  async function mountWithMethod(method: string | undefined, info: typeof fullInfo = fullInfo, quality?: string) {
    vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
    useDownloadsLibraryStore.setState({ loaded: true, records: [] });
    useAppSettingsStore.setState({ values: {
      ...(method === undefined ? {} : { [SETTINGS.PLAYBACK_METHOD]: method }),
      ...(quality === undefined ? {} : { [SETTINGS.DEFAULT_QUALITY_WIFI]: quality }),
    } });
    usePlayerStore.setState({ currentVideo: { id: "method-video", title: "", channelName: "" }, currentTime: 0 });
    vi.mocked(getStreamInfo).mockReset().mockResolvedValue(info);
    const state = { latest: null as unknown as ReturnType<typeof useVideoStream> };
    function Harness() { state.latest = useVideoStream("method-video"); return null; }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Harness)));
    return { state, root };
  }

  it("a stored transport value falls back to auto", async () => {
    const { state, root } = await mountWithMethod("dash");
    try {
      expect(state.latest.playbackMethod).toBe("auto");
      expect(getStreamInfo).toHaveBeenCalledWith("method-video", false, "auto");
    } finally { await act(async () => root.unmount()); }
  });

  it("passes the saved method to the backend", async () => {
    const { state, root } = await mountWithMethod("visionos");
    try {
      expect(state.latest.playbackMethod).toBe("visionos");
      expect(getStreamInfo).toHaveBeenCalledWith("method-video", false, "visionos");
      expect(getStreamInfo).toHaveBeenCalledTimes(1);
    } finally { await act(async () => root.unmount()); }
  });

  it("keeps DASH first when the selected codec is not MSE-supported but another adaptive codec is", () => {
    // Regression: 1440p AV1 (571) with no AV1 in MSE fell back to direct,
    // whose open-ended range fetch micro-stalled every fraction of a second
    // with the separate audio element lagging behind the picture.
    vi.stubGlobal("MediaSource", {
      isTypeSupported: (mime: string) => mime.includes("vp9") || mime.includes("opus"),
    });
    const info = {
      ...fullInfo,
      resolvedClient: "VISIONOS",
      variants: [
        { id: "571", localUrl: "av1-1440", mimeType: 'video/webm; codecs="av01.0.12M.08"', qualityLabel: "1440p", height: 1440, isPlayable: true, isDefault: true, hasAudio: false, isVideoOnly: true, deliveryMethod: "adaptive" },
        { id: "308", localUrl: "vp9-1440", mimeType: 'video/webm; codecs="vp9"', qualityLabel: "1440p", height: 1440, isPlayable: true, isDefault: false, hasAudio: false, isVideoOnly: true, deliveryMethod: "adaptive" },
      ],
      audioTracks: [
        { id: "a", label: "Original", localUrl: "audio", mimeType: 'audio/webm; codecs="opus"', isDefault: true, available: true },
      ],
    };
    expect(orderSourceModesForStream(info as never, "1440p", "Auto", "571")[0]).toBe("dash-native");
  });

  it("starts on direct when the winning client is fast and covers the preferred quality", async () => {
    const { state, root } = await mountWithMethod("visionos", { ...fullInfo, resolvedClient: "VISIONOS" } as never, "720p");
    try {
      expect(state.latest.sourceMode).toBe("direct");
    } finally { await act(async () => root.unmount()); }
  });

  it("routes adaptive qualities through DASH even when a fast client covers the preference", async () => {
    const adaptiveInfo = {
      ...fullInfo,
      resolvedClient: "VISIONOS",
      variants: [
        { id: "18", localUrl: "muxed360", mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', qualityLabel: "360p", height: 360, isPlayable: true, isDefault: false, hasAudio: true, isVideoOnly: false, deliveryMethod: "progressive" },
        { id: "137", localUrl: "video1080", mimeType: 'video/mp4; codecs="avc1.640028"', qualityLabel: "1080p", height: 1080, isPlayable: true, isDefault: true, hasAudio: false, isVideoOnly: true, deliveryMethod: "adaptive" },
        { id: "313", localUrl: "video2160", mimeType: 'video/webm; codecs="vp9"', qualityLabel: "2160p", height: 2160, isPlayable: true, isDefault: false, hasAudio: false, isVideoOnly: true, deliveryMethod: "adaptive" },
      ],
    };
    const { state, root } = await mountWithMethod("visionos", adaptiveInfo as never, "1080p");
    try {
      // Regression: the adaptive top height used to make this "direct", which
      // split audio onto a second element and froze on quality changes.
      expect(state.latest.sourceMode).toBe("dash-native");
      expect(state.latest.selectedQualityId).toBe("137");
    } finally { await act(async () => root.unmount()); }
  });

  it("upgrades a manual adaptive quality pick from direct playback to DASH at the same position", async () => {
    const mixedInfo = {
      ...fullInfo,
      resolvedClient: "VISIONOS",
      variants: [
        { id: "22", localUrl: "muxed720", mimeType: 'video/mp4; codecs="avc1.64001F, mp4a.40.2"', qualityLabel: "720p", height: 720, isPlayable: true, isDefault: true, hasAudio: true, isVideoOnly: false, deliveryMethod: "progressive" },
        { id: "137", localUrl: "video1080", mimeType: 'video/mp4; codecs="avc1.640028"', qualityLabel: "1080p", height: 1080, isPlayable: true, isDefault: false, hasAudio: false, isVideoOnly: true, deliveryMethod: "adaptive" },
      ],
    };
    const { state, root } = await mountWithMethod("visionos", mixedInfo as never, "720p");
    try {
      expect(state.latest.sourceMode).toBe("direct");
      await act(async () => state.latest.notePlaybackTime(42));
      await act(async () => state.latest.onSelectQuality(mixedInfo.variants[1] as never));
      expect(state.latest.sourceMode).toBe("dash-native");
      expect(state.latest.dashManifestUrl).toBe("manifest");
      expect(state.latest.selectedQualityId).toBe("137");
      expect(state.latest.resumeTime).toBe(42);
    } finally { await act(async () => root.unmount()); }
  });

  it("keeps dash first when direct tops out below the preferred quality", async () => {
    const { state, root } = await mountWithMethod("visionos", { ...fullInfo, resolvedClient: "VISIONOS" } as never, "1080p");
    try {
      expect(state.latest.sourceMode).toBe("dash-native");
    } finally { await act(async () => root.unmount()); }
  });

  it("keeps dash first on Auto when an adaptive rung reaches above the muxed file", async () => {
    // Auto must stay free to climb past the muxed ceiling through ABR.
    const info = {
      ...fullInfo,
      resolvedClient: "VISIONOS",
      variants: [
        ...fullInfo.variants,
        { id: "313", localUrl: "video2160", mimeType: 'video/webm; codecs="vp9"', qualityLabel: "2160p", height: 2160, isPlayable: true, isDefault: false, hasAudio: false, isVideoOnly: true, deliveryMethod: "adaptive" },
      ],
    };
    const { state, root } = await mountWithMethod("visionos", info as never, "Auto");
    try {
      expect(state.latest.sourceMode).toBe("dash-native");
      expect(state.latest.selectedQualityId).toBe("auto");
    } finally { await act(async () => root.unmount()); }
  });

  it("keeps dash first for a SABR win", async () => {
    const { state, root } = await mountWithMethod("sabr", { ...fullInfo, resolvedClient: "MWEB" } as never, "720p");
    try {
      expect(state.latest.sourceMode).toBe("dash-native");
    } finally { await act(async () => root.unmount()); }
  });

  it("keeps live constraints: HLS stays first", async () => {
    const { state, root } = await mountWithMethod("visionos", { ...fullInfo, isLive: true });
    try {
      expect(state.latest.sourceMode).toBe("hls");
      expect(state.latest.isLive).toBe(true);
    } finally { await act(async () => root.unmount()); }
  });

  it("walks the fallback in Auto order after the first mode fails", async () => {
    const { state, root } = await mountWithMethod("auto");
    try {
      expect(state.latest.sourceMode).toBe("dash-native");
      await act(async () => state.latest.onRetrySource("media-error"));
      expect(state.latest.sourceMode).toBe("direct");
      expect(getStreamInfo).toHaveBeenCalledTimes(1);
    } finally { await act(async () => root.unmount()); }
  });

  it("persists a menu pick and re-resolves the video at its position on it", async () => {
    const { state, root } = await mountWithMethod("auto");
    try {
      expect(state.latest.sourceMode).toBe("dash-native");
      await act(async () => state.latest.notePlaybackTime(60));
      await act(async () => state.latest.onSelectSourceMode("visionos"));
      expect(state.latest.sourceMode).toBe("dash-native");
      expect(state.latest.resumeTime).toBe(60);
      expect(getStreamInfo).toHaveBeenCalledTimes(2);
      expect(getStreamInfo).toHaveBeenNthCalledWith(2, "method-video", true, "visionos");
      expect(useAppSettingsStore.getState().values[SETTINGS.PLAYBACK_METHOD]).toBe("visionos");
    } finally { await act(async () => root.unmount()); }
  });

  it("picking the method already in force changes nothing", async () => {
    const { state, root } = await mountWithMethod("auto");
    try {
      await act(async () => state.latest.notePlaybackTime(60));
      await act(async () => state.latest.onSelectSourceMode("auto"));
      expect(state.latest.sourceMode).toBe("dash-native");
      expect(state.latest.resumeTime).toBe(0);
      expect(getStreamInfo).toHaveBeenCalledTimes(1);
    } finally { await act(async () => root.unmount()); }
  });
});

describe("pop-out handoff quality", () => {
  const info = {
    streamId: "s",
    localUrl: "video",
    expiresAt: "",
    captions: [],
    dashManifestUrl: "manifest",
    variants: [
      { id: "v720", localUrl: "video720", mimeType: 'video/mp4; codecs="avc1.4d401f"', qualityLabel: "720p", height: 720, isPlayable: true, isDefault: true, hasAudio: false, isVideoOnly: true, deliveryMethod: "progressive" },
      { id: "v1080", localUrl: "video1080", mimeType: 'video/mp4; codecs="avc1.640028"', qualityLabel: "1080p", height: 1080, isPlayable: true, isDefault: false, hasAudio: false, isVideoOnly: true, deliveryMethod: "progressive" },
    ],
    audioTracks: [{ id: "a", label: "Original", localUrl: "audio", mimeType: 'audio/mp4; codecs="mp4a.40.2"', isDefault: true, available: true }],
  };

  async function mountWithHandoff(withHandoff: boolean) {
    vi.stubGlobal("MediaSource", { isTypeSupported: (mime: string) => mime.includes("avc1") || mime.includes("mp4a") });
    useDownloadsLibraryStore.setState({ loaded: true, records: [] });
    useAppSettingsStore.setState({ values: {} });
    usePlayerStore.setState({
      currentVideo: { id: "pip-video", title: "", channelName: "" },
      queue: [{ id: "pip-video", title: "", channelName: "" }],
      // The other window was playing at 720p even though 1080p is preferred.
      selectedQualityId: "v720",
      pipHandoff: withHandoff ? { videoId: "pip-video", positionSeconds: 30, playing: true } : null,
    });
    vi.mocked(getStreamInfo).mockReset().mockResolvedValue(info);
    const state = { latest: null as unknown as ReturnType<typeof useVideoStream> };
    function Harness() { state.latest = useVideoStream("pip-video"); return null; }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Harness)));
    return { state, root };
  }

  it("resumes a handoff at the other window's chosen quality", async () => {
    const { state, root } = await mountWithHandoff(true);
    try {
      expect(state.latest.selectedQualityId).toBe("v720");
      expect(state.latest.resumeTime).toBe(30);
    } finally { await act(async () => root.unmount()); }
  });

  it("picks fresh on Auto when there is no handoff", async () => {
    const { state, root } = await mountWithHandoff(false);
    try {
      expect(state.latest.selectedQualityId).toBe("auto");
    } finally { await act(async () => root.unmount()); }
  });
});

describe("manual quality lock across recovery", () => {
  const variant = (id: string, height: number) => ({
    id, localUrl: `video${height}`, mimeType: 'video/mp4; codecs="avc1.4d401f"',
    qualityLabel: `${height}p`, height, isPlayable: true, isDefault: height === 720,
    hasAudio: false, isVideoOnly: true, deliveryMethod: "progressive",
  });
  const info = {
    streamId: "s", localUrl: "video", expiresAt: "", captions: [], dashManifestUrl: "manifest",
    variants: [variant("v720", 720), variant("v2160", 2160), variant("v4320", 4320)],
    audioTracks: [{ id: "a", label: "Original", localUrl: "audio", mimeType: 'audio/mp4; codecs="mp4a.40.2"', isDefault: true, available: true }],
  };

  async function mount() {
    vi.stubGlobal("MediaSource", { isTypeSupported: () => true });
    useDownloadsLibraryStore.setState({ loaded: true, records: [] });
    useAppSettingsStore.setState({ values: {} });
    usePlayerStore.setState({ currentVideo: { id: "lock-video", title: "", channelName: "" }, currentTime: 0, pipHandoff: null });
    vi.mocked(getStreamInfo).mockReset().mockResolvedValue(info as never);
    const state = { latest: null as unknown as ReturnType<typeof useVideoStream> };
    function Harness() { state.latest = useVideoStream("lock-video"); return null; }
    const root = createRoot(document.createElement("div"));
    await act(async () => root.render(createElement(Harness)));
    return { state, root };
  }

  it("preservedQualityId keeps Auto, a surviving manual pick, and falls back otherwise", () => {
    const rows = info.variants as never[];
    expect(preservedQualityId("auto", rows, "v720")).toBe("auto");
    expect(preservedQualityId("v4320", rows, "v720")).toBe("v4320");
    expect(preservedQualityId("gone", rows, "v720")).toBe("v720");
    expect(preservedQualityId("gone", rows, null)).toBe("auto");
  });

  it("a hard retry comes back on the locked height, 4320p included", async () => {
    const { state, root } = await mount();
    try {
      expect(state.latest.selectedQualityId).toBe("auto");
      await act(async () => state.latest.onSelectQuality(info.variants[2] as never));
      expect(state.latest.selectedQualityId).toBe("v4320");
      await act(async () => state.latest.notePlaybackTime(90));
      await act(async () => state.latest.onHardRetry());
      expect(getStreamInfo).toHaveBeenCalledTimes(2);
      expect(state.latest.selectedQualityId).toBe("v4320");
      expect(state.latest.resumeTime).toBe(90);
    } finally { await act(async () => root.unmount()); }
  });

  it("an auto re-resolve after a stall keeps the lock too", async () => {
    const { state, root } = await mount();
    try {
      await act(async () => state.latest.onSelectQuality(info.variants[1] as never));
      await act(async () => state.latest.notePlaybackTime(45));
      await act(async () => state.latest.onRetrySource("buffering-stall"));
      expect(state.latest.selectedQualityId).toBe("v2160");
    } finally { await act(async () => root.unmount()); }
  });

  it("Auto stays Auto across a hard retry", async () => {
    const { state, root } = await mount();
    try {
      await act(async () => state.latest.onHardRetry());
      expect(state.latest.selectedQualityId).toBe("auto");
    } finally { await act(async () => root.unmount()); }
  });

  it("falls back when the fresh resolve no longer offers the locked variant", async () => {
    const { state, root } = await mount();
    try {
      await act(async () => state.latest.onSelectQuality(info.variants[2] as never));
      vi.mocked(getStreamInfo).mockResolvedValueOnce({
        ...info, variants: [variant("v720", 720)],
      } as never);
      await act(async () => state.latest.onHardRetry());
      expect(state.latest.selectedQualityId).toBe("auto");
    } finally { await act(async () => root.unmount()); }
  });
});
