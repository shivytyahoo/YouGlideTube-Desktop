import { getString } from "../../lib/i18n/index";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { motion } from "framer-motion";
import { Loader2, Volume1, Volume2, VolumeX } from "lucide-react";
import { getReturnYouTubeDislike, type RydData } from "../../lib/api/foss";
import { useShortDetails } from "../../lib/useShortDetails";
import { useVideoComments } from "../../lib/useVideoComments";
import { useProxiedImageUrl } from "../../lib/useProxiedImageUrl";
import { useShortStream } from "../../lib/useShortStream";
import { IS_LINUX_RUNTIME } from "../../lib/platform";
import { useSettingsStore } from "../../store/useSettingsStore";
import { useAmbientSettings } from "../../lib/ambient/useAmbientSettings";
import { AMBIENT_INTENSITY_DEFAULT } from "../../lib/ambient/pipeline";
import { SETTINGS } from "../../lib/settings/schema";
import { useAppSettingsStore } from "../../store/useAppSettingsStore";
import { parseShortsUiMode, shortsOverlayStyle } from "../../lib/shortsOverlayStyle";
import { ShortVideoSurface } from "./ShortVideoSurface";
import { HdrBadge } from "../player/HdrBadge";
import { ShortMetadata } from "./ShortMetadata";
import { ShortActionBar } from "./ShortActionBar";
import { ShortSidePanel } from "./ShortSidePanel";
import { Slider } from "../ui/Slider";
import { useWheelVolume } from "../../lib/useWheelVolume";
import type { ShortItem, ShortsPanelState } from "../../types/shorts";

const SIDE_PANEL_WIDTH = 560;

interface ShortPlayerProps {
  short: ShortItem;
  active: boolean;
  preload: boolean;
  muted: boolean;
  volume: number;
  playbackMode: string;
  autoScrollSeconds: number;
  panelState: ShortsPanelState;
  onRequestPanel: (panel: ShortsPanelState) => void;
  onToggleMute: () => void;
  onVolumeChange: (volume: number) => void;
  onRequestAdvance: () => void;
  onMoreLikeThis: () => void;
  onUnavailable: () => void;
}

export function ShortPlayer({
  short,
  active,
  preload,
  muted,
  volume,
  playbackMode,
  autoScrollSeconds,
  panelState,
  onRequestPanel,
  onToggleMute,
  onVolumeChange,
  onRequestAdvance,
  onMoreLikeThis,
  onUnavailable,
}: ShortPlayerProps) {
  const likeFromSurfaceRef = useRef<() => void>(() => {});
  const [activeRetryToken, setActiveRetryToken] = useState(0);
  const [activeRetryAttempted, setActiveRetryAttempted] = useState(false);
  const thumbnail = useProxiedImageUrl(short.thumbnailUrl);
  const panelOpen = active && panelState !== "none";
  const { details } = useShortDetails(short.id, active);
  const { countText: fetchedCommentCountText } = useVideoComments(
    active && !short.commentCountText ? short.id : undefined,
  );
  const rytdEnabled = useSettingsStore((s) => s.rytdEnabled);
  const ambient = useAmbientSettings();
  const [rydData, setRydData] = useState<RydData | null>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const showHdrBadge = useAppSettingsStore((state) => state.values[SETTINGS.SHOW_HDR_BADGE] !== "false");
  const uiMode = parseShortsUiMode(
    useAppSettingsStore((state) => state.values[SETTINGS.SHORTS_UI_MODE]),
  );
  const overlayStyle = shortsOverlayStyle(uiMode);
  // Impressive mode hides the chrome until a centre tap and hides it again on its own.
  const [chromeVisible, setChromeVisible] = useState(true);
  useEffect(() => {
    setChromeVisible(!overlayStyle.controlsOnDemand);
  }, [short.id, overlayStyle.controlsOnDemand]);
  useEffect(() => {
    if (!overlayStyle.controlsOnDemand || !chromeVisible) return;
    const timer = window.setTimeout(() => setChromeVisible(false), 4000);
    return () => window.clearTimeout(timer);
  }, [chromeVisible, overlayStyle.controlsOnDemand]);
  useEffect(() => {
    setIsPlaying(false);
  }, [short.id]);
  const chromeShown = !overlayStyle.controlsOnDemand || chromeVisible;
  const commentCountText = short.commentCountText ?? fetchedCommentCountText;
  const volumeWheelRef = useWheelVolume({ volume, muted, onVolumeChange, onUnmute: onToggleMute });

  useEffect(() => {
    if (!active || !rytdEnabled) {
      setRydData(null);
      return;
    }

    let cancelled = false;
    getReturnYouTubeDislike(short.id).then((data) => {
      if (!cancelled) setRydData(data);
    });
    return () => {
      cancelled = true;
    };
  }, [active, rytdEnabled, short.id]);

  useEffect(() => {
    setActiveRetryAttempted(false);
    setActiveRetryToken(0);
  }, [short.id]);

  const {
    dashUrl,
    videoUrl,
    audioUrl,
    audioTracks,
    selectedAudioTrackId,
    selectAudioTrack,
    variants,
    captions,
    selectedQualityId,
    selectedVariantId,
    fallbackFromDash,
    loading,
    unavailable,
    selectQuality,
  } = useShortStream(
    short.id,
    active || preload,
    activeRetryToken,
  );

  // The playing stream's HDR state, same fallback as the watch player: the
  // chosen quality, else the default, else the first variant.
  const hdrVariant =
    variants.find((variant) => variant.id === selectedQualityId) ??
    variants.find((variant) => variant.isDefault) ??
    variants[0] ??
    null;

  // A Short whose stream can't be resolved is skipped so the feed never stalls.
  useEffect(() => {
    if (!active || !unavailable || loading) return;
    if (!activeRetryAttempted) {
      setActiveRetryAttempted(true);
      setActiveRetryToken((value) => value + 1);
      return;
    }
    onUnavailable();
  }, [active, activeRetryAttempted, loading, unavailable, onUnavailable]);

  return (
    <div
      className="short-stage relative h-full w-full overflow-hidden flex items-end justify-center py-6"
      style={{ "--short-panel": panelOpen ? `${SIDE_PANEL_WIDTH}px` : "0px" } as CSSProperties}
    >
      {ambient.enabled && thumbnail && active && !IS_LINUX_RUNTIME && (
        <img
          src={thumbnail}
          alt=""
          aria-hidden="true"
          className="absolute inset-0 h-full w-full object-cover blur-[120px] scale-125 saturate-[1.5] pointer-events-none"
          style={{ opacity: Math.min(1, (ambient.intensity / AMBIENT_INTENSITY_DEFAULT) * 0.5) }}
        />
      )}
      <div className="absolute inset-0 bg-chrome-neutral-950/60 pointer-events-none" />

      <motion.div
        layout={active}
        className="relative z-10 flex h-full w-full max-w-none flex-row items-end justify-center gap-6 px-6 lg:gap-8"
      >
        {active && chromeShown ? (
          <ShortMetadata
            short={short}
            details={details}
            onOpenDescription={() => onRequestPanel("description")}
            subscribeControl={overlayStyle.subscribeControl}
          />
        ) : (
          <div className="mb-4 w-[260px] lg:w-[280px]" />
        )}

        <motion.div
          layout={active}
          className="short-frame flex flex-row overflow-hidden rounded-2xl bg-chrome-black ring-1 ring-chrome-white/10"
        >
          <div className="relative z-20 aspect-[9/16] h-full bg-chrome-black">
            <ShortVideoSurface
              videoId={short.id}
              dashUrl={active ? dashUrl : null}
              videoUrl={active ? videoUrl : null}
              audioUrl={active ? audioUrl : null}
              audioTracks={audioTracks}
              selectedAudioTrackId={selectedAudioTrackId}
              onSelectAudioTrack={selectAudioTrack}
              onDoubleClickLike={() => likeFromSurfaceRef.current()}
              qualities={variants}
              captions={captions}
              selectedQualityId={selectedQualityId}
              selectedVariantId={selectedVariantId}
              onSelectQuality={selectQuality}
              poster={thumbnail}
              active={active}
              muted={muted}
              volume={volume}
              playbackMode={playbackMode}
              autoScrollSeconds={autoScrollSeconds}
              controlsOnDemand={overlayStyle.controlsOnDemand}
              onRequestChrome={() => setChromeVisible((value) => !value)}
              onPlayingChange={setIsPlaying}
              onRequestAdvance={onRequestAdvance}
              onDashError={fallbackFromDash}
              onError={() => {
                console.error(`[shorts] video error ${short.id}`, dashUrl, videoUrl);
                onUnavailable();
              }}
            />

            {active && (
              <HdrBadge variant={hdrVariant} playing={isPlaying} enabled={showHdrBadge} className="start-4 top-16" />
            )}

            {active && loading && !dashUrl && !videoUrl && (
              <div className="pointer-events-none absolute inset-0 grid place-items-center">
                <Loader2 className="h-8 w-8 animate-spin text-chrome-white/80" />
              </div>
            )}

            {active && unavailable && (
              <div className="pointer-events-none absolute inset-0 grid place-items-center bg-chrome-black/40">
                <p className="text-sm text-chrome-white/70">{getString('shorts_skipping_unavailable_short')}</p>
              </div>
            )}

            {active && (
              <div ref={volumeWheelRef} className="group/volume absolute end-4 top-4 z-20 flex items-center rounded-full bg-chrome-black/55 transition-colors duration-200 ease-out hover:bg-chrome-black/75 hover:pe-3">
                <button
                  type="button"
                  aria-label={muted ? "Unmute" : "Mute"}
                  onClick={onToggleMute}
                  className="flex h-10 w-10 items-center justify-center rounded-full text-chrome-white"
                >
                  {muted || volume === 0 ? (
                    <VolumeX className="h-5 w-5" />
                  ) : volume < 0.55 ? (
                    <Volume1 className="h-5 w-5" />
                  ) : (
                    <Volume2 className="h-5 w-5" />
                  )}
                </button>
                <div className="w-0 overflow-hidden opacity-0 transition-all group-hover/volume:w-24 group-hover/volume:opacity-100">
                  <Slider
                    aria-label={getString('music_volume')}
                    min={0}
                    max={1}
                    step={0.01}
                    value={muted ? 0 : volume}
                    onChange={onVolumeChange}
                  />
                </div>
              </div>
            )}
          </div>

          <motion.div
            layout={active}
            initial={{ width: 0, opacity: 0 }}
            animate={{ width: panelOpen ? SIDE_PANEL_WIDTH : 0, opacity: 1 }}
            transition={{ type: "spring", bounce: 0, duration: 0.4 }}
            className={`flex h-full flex-col overflow-hidden bg-surface-container-high ${
              panelOpen ? "border-s border-chrome-neutral-800" : ""
            }`}
          >
            {panelOpen && (
              <ShortSidePanel
                short={short}
                details={details}
                rydData={rydData}
                commentCountText={commentCountText}
                panelState={panelState}
                onClose={() => onRequestPanel("none")}
              />
            )}
          </motion.div>
        </motion.div>

        {active && chromeShown ? (
          <ShortActionBar
            short={short}
            details={details}
            rydData={rydData}
            commentCountText={commentCountText}
            onRequestPanel={onRequestPanel}
            onRequestAdvance={onRequestAdvance}
            onMoreLikeThis={onMoreLikeThis}
            likeFromSurfaceRef={likeFromSurfaceRef}
            showRailLabels={overlayStyle.showRailLabels}
            toastOnSave={overlayStyle.toastOnSave}
            isPlaying={isPlaying}
          />
        ) : (
          <div className="mb-4 w-[260px] lg:w-[280px]" />
        )}
      </motion.div>
    </div>
  );
}
