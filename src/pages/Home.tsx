import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { useNavigate } from "react-router-dom";
import { useAppSettingsStore } from "../store/useAppSettingsStore";
import { useUiStore } from "../store/useUiStore";
import { useGoogleAccount } from "../lib/useGoogleAccount";
import { useFeedHiddenFilter } from "../store/useFeedActionsStore";
import { usePlayerStore } from "../store/usePlayerStore";
import { getString } from "../lib/i18n/index";
import { SETTINGS } from "../lib/settings/schema";
import { useHomeFeed } from "../lib/useHomeFeed";
import { useAiDisclosedIds, useAiFilteredItems } from "../lib/useAiFilter";
import { useContinueWatching } from "../lib/useContinueWatching";
import { useFeedVisibilityFilter } from "../lib/useWatchedFilter";
import { useGridStyle } from "../lib/useGridColumns";
import {
  ALL_CHIP,
  DISCOVER_CHIP,
  LIVE_CHIP,
  MIXES_CHIP,
  NEW_TO_YOU_CHIP,
  RECENT_CHIP,
  WATCHED_CHIP,
  serverChipKey,
  useHomeChips,
  visibleHomeMixes,
  visibleChipKeys,
} from "../lib/useHomeChips";
import { guestGreetingPart } from "../lib/guestGreeting";
import { homeOriginLabel, homeReasonLine } from "../lib/homeOrigin";
import { usePullToRefresh } from "../lib/usePullToRefresh";
import { PullToRefreshIndicator } from "../components/common/PullToRefreshIndicator";
import { useScrollContainer } from "../lib/useScrollContainer";
import type { HomeMix } from "../lib/api/homeFeed";
import type { VideoSummary } from "../types/video";
import { VideoGrid } from "../components/video/VideoGrid";
import { VideoShelf } from "../components/shelf/VideoShelf";
import { ShortsShelf } from "../components/shelf/ShortsShelf";
import { forgetHomeShortsShelf, useHomeShortsShelf } from "../lib/useHomeShortsShelf";
import { useShortsEnabled } from "../lib/useShortsContent";
import { HomeFeedFooter } from "../components/home/HomeFeedFooter";
import { HomeFeedMessage } from "../components/home/HomeFeedMessage";
import { HomeGuestBanner } from "../components/home/HomeGuestBanner";
import { HomeFeedButton } from "../components/home/HomeFeedButton";
import { HomeChipRow } from "../components/home/HomeChipRow";
import { HomeMixCard } from "../components/home/HomeMixCard";

interface HomeProps {
  onPlay: (video: VideoSummary) => void;
  onAddToQueue: (video: VideoSummary) => void;
}

const GREETING_KEY = {
  morning: "home_greeting_morning",
  afternoon: "home_greeting_afternoon",
  evening: "home_greeting_evening",
  night: "home_greeting_night",
} as const;

/** Home: the backend builds the feed (services/home_feed); this page lays it out. */
export const Home: React.FC<HomeProps> = ({ onPlay, onAddToQueue }) => {
  const homeFeedEnabled = useAppSettingsStore((state) => state.values[SETTINGS.HOME_FEED_ENABLED] !== "false");
  const continueWatchingEnabled = useAppSettingsStore(
    (state) => state.values[SETTINGS.CONTINUE_WATCHING_ENABLED] !== "false",
  );
  const isHidden = useFeedVisibilityFilter("home");
  const isHiddenFromRewatch = useFeedHiddenFilter({ hideWatched: false });
  const navigate = useNavigate();
  const setQueue = usePlayerStore((state) => state.setQueue);
  const scrollContainer = useScrollContainer();
  const openSignInDialog = useUiStore((state) => state.openSignInDialog);
  // Null until the account state is known, so a signed-in feed never
  // flashes the guest banner; sign-in/out/switch updates it live.
  const { status: accountStatus, statusKnown } = useGoogleAccount();
  const signedIn: boolean | null = !statusKnown ? null : accountStatus === "signed-in";
  const showToast = useUiStore((state) => state.showToast);
  const { snapshot, failed, refresh, retryMore, reportViewport } = useHomeFeed(homeFeedEnabled);
  const continueWatching = useContinueWatching(continueWatchingEnabled);
  const chips = useHomeChips(homeFeedEnabled, signedIn);
  const chipOptions = useMemo(() => {
    const labels = new Map([
      [ALL_CHIP, getString("home_chip_all")],
      ...chips.chips.serverChips.map((chip): [string, string] => [serverChipKey(chip.label), chip.label]),
      [NEW_TO_YOU_CHIP, getString("home_chip_new_to_you")],
      [RECENT_CHIP, getString("home_chip_recently_uploaded")],
      [MIXES_CHIP, getString("home_chip_mixes")],
      [LIVE_CHIP, getString("home_chip_live")],
      [WATCHED_CHIP, getString("home_chip_watched")],
    ]);
    const options = visibleChipKeys(chips.chips, chips.selected, signedIn === true).map((key) => ({ key, label: labels.get(key) ?? key }));
    // Guests get Discover at the end of the row; it opens Explore.
    if (signedIn === false) options.push({ key: DISCOVER_CHIP, label: getString("home_chip_discover") });
    return options;
  }, [chips.chips, chips.selected, signedIn]);
  const handleSelectChip = useCallback(
    (key: string) => {
      if (key === DISCOVER_CHIP) {
        navigate("/explore");
        return;
      }
      chips.select(key);
    },
    [chips.select, navigate],
  );
  // The Watched chip exists to show what was watched, whatever "Hide watched videos" says.
  const chipHidden = chips.selected === WATCHED_CHIP ? isHiddenFromRewatch : isHidden;
  const chipVideosRaw = useMemo(
    () => (chips.feed?.status === "ready" ? chips.feed.cards.filter((card) => !chipHidden(card)) : []),
    [chips.feed, chipHidden],
  );
  const { items: chipVideos, pending: chipAiPending } = useAiFilteredItems(
    chipVideosRaw,
    chips.feed?.status === "ready",
  );
  const mixVideoIds = useMemo(
    () =>
      chips.feed?.status === "ready"
        ? chips.feed.mixes.flatMap((mix) => [mix.seed.id, ...mix.videos.map((video) => video.id)])
        : [],
    [chips.feed],
  );
  const { disclosed: mixAiDisclosed, pending: mixAiPending } = useAiDisclosedIds(
    mixVideoIds,
    chips.feed?.status === "ready",
  );
  const chipMixes = useMemo(
    () =>
      chips.feed?.status === "ready"
        ? visibleHomeMixes(
            chips.feed.mixes,
            (video) => isHiddenFromRewatch(video) || mixAiDisclosed.has(video.id),
          )
        : [],
    [chips.feed, isHiddenFromRewatch, mixAiDisclosed],
  );
  const playMix = useCallback(
    (mix: HomeMix) => {
      setQueue(mix.videos, 0);
      navigate(`/watch/${mix.seed.id}`);
    },
    [setQueue, navigate],
  );
  const homeLayout = useAppSettingsStore((state) => state.values[SETTINGS.HOME_LAYOUT]) === "list" ? "list" : "grid";
  const [refreshing, setRefreshing] = useState(false);
  const gridStyle = useGridStyle();

  const [shelfNonce, setShelfNonce] = useState(0);
  const handleRefresh = useCallback(() => {
    setRefreshing(true);
    // Refresh reloads everything on screen: the All feed, the chosen
    // chip's list and the Shorts shelf, not just the feed behind them.
    forgetHomeShortsShelf();
    setShelfNonce((nonce) => nonce + 1);
    if (chips.selected !== ALL_CHIP) chips.reload();
    void refresh().finally(() => setRefreshing(false));
  }, [refresh, chips.selected, chips.reload]);

  const pullToRefresh = usePullToRefresh(scrollContainer, {
    onRefresh: handleRefresh,
    refreshing: refreshing || snapshot.loading,
    disabled: !homeFeedEnabled,
  });

  // Cards the viewer hid leave at once; the backend drops them from its next pages too.
  const visibleVideosRaw = useMemo(() => snapshot.cards.filter((card) => !isHidden(card)), [snapshot.cards, isHidden]);
  const { items: visibleVideos, pending: aiPending } = useAiFilteredItems(visibleVideosRaw, !snapshot.loading);
  const feedIndex = useMemo(
    () => new Map(snapshot.cards.map((card, index) => [card.id, index])),
    [snapshot.cards],
  );
  const handleLastVisible = useCallback(
    (index: number) => {
      const id = visibleVideos[index]?.id;
      const position = id === undefined ? undefined : feedIndex.get(id);
      if (position !== undefined) reportViewport(position);
    },
    [visibleVideos, feedIndex, reportViewport],
  );
  const reasonOf = useCallback(
    (video: VideoSummary) => {
      const origin = snapshot.origins[video.id];
      return origin ? homeOriginLabel(origin) : undefined;
    },
    [snapshot.origins],
  );
  const reasonLineOf = useCallback(
    (video: VideoSummary) => homeReasonLine(snapshot.origins[video.id]),
    [snapshot.origins],
  );

  const homeShortsEnabled = useAppSettingsStore(
    (state) => state.values[SETTINGS.HOME_SHORTS_SHELF_ENABLED] !== "false",
  );
  const shortsShelvesEnabled = useAppSettingsStore((state) => state.values[SETTINGS.SHORTS_SHELF_ENABLED] !== "false");
  const shortsEnabled = useShortsEnabled();
  const homeShorts = useHomeShortsShelf(homeFeedEnabled && homeShortsEnabled && shortsShelvesEnabled && shortsEnabled, shelfNonce);
  const prevSignedInRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (signedIn === null) return;
    if (prevSignedInRef.current !== null && prevSignedInRef.current !== signedIn) {
      forgetHomeShortsShelf();
      setShelfNonce((nonce) => nonce + 1);
    }
    prevSignedInRef.current = signedIn;
  }, [signedIn]);

  // A failed refresh keeps the cards on screen and says so, once per load.
  const toastedErrorRef = useRef<string | null>(null);
  useEffect(() => {
    const failure = snapshot.error ?? (failed ? "invoke" : null);
    if (!failure || snapshot.loading || snapshot.cards.length === 0) return;
    const key = `${snapshot.generation}:${failure}`;
    if (toastedErrorRef.current === key) return;
    toastedErrorRef.current = key;
    showToast({ variant: "error", message: getString("home_refresh_failed") });
  }, [snapshot.error, snapshot.loading, snapshot.cards.length, snapshot.generation, failed, showToast]);

  useEffect(() => {
    if (chips.refreshFailedAt > 0) {
      showToast({ variant: "error", message: getString("home_refresh_failed") });
    }
  }, [chips.refreshFailedAt, showToast]);

  const shelfVideos = useMemo(
    () => continueWatching.videos.filter((video) => !isHidden(video)),
    [continueWatching.videos, isHidden],
  );
  const homeShelves = useMemo(
    () =>
      shelfVideos.length === 0 && homeShorts.length === 0 ? null : (
      <>
        {shelfVideos.length > 0 && (
          <VideoShelf
            title={getString("continue_watching_shelf_title")}
            videos={shelfVideos}
            onPlay={onPlay}
            onAddToQueue={onAddToQueue}
            onRemoveFromContinueWatching={continueWatching.hide}
            variant="continue"
          />
        )}
        <ShortsShelf title={getString("search_section_shorts")} shorts={homeShorts} onPlay={onPlay} />
      </>
    ),
    [shelfVideos, homeShorts, onPlay, onAddToQueue, continueWatching.hide],
  );

  const refreshButton = (
    <HomeFeedButton onClick={handleRefresh} disabled={refreshing || snapshot.loading}>
      <RefreshCw size={16} className={refreshing || snapshot.loading ? "animate-spin" : undefined} />
      {getString("refresh")}
    </HomeFeedButton>
  );

  let body: React.ReactNode;
  if (homeFeedEnabled && chips.feed) {
    const retryButton = (
      <HomeFeedButton onClick={chips.reload}>
        <RefreshCw size={16} />
        {getString("retry")}
      </HomeFeedButton>
    );
    if (chips.feed.status === "loading") {
      body = <VideoGrid loading onPlay={onPlay} />;
    } else if (chips.feed.status === "failed") {
      body = (
        <HomeFeedMessage
          title={getString("home_chip_error_title")}
          body={getString("home_chip_error_body")}
          action={retryButton}
        />
      );
    } else if (chipMixes.length > 0 && !mixAiPending) {
      body = (
        <div className="video-grid gap-y-8 pb-8" style={gridStyle}>
          {chipMixes.map((mix) => (
            <HomeMixCard key={mix.seed.id} mix={mix} onPlay={playMix} />
          ))}
        </div>
      );
    } else if (chipAiPending || mixAiPending) {
      // A never-shown chip list waits for its disclosure check; the empty
      // state below is only for a list proven to have nothing to show.
      body = <VideoGrid loading onPlay={onPlay} />;
    } else if (chipVideos.length === 0) {
      body = (
        <HomeFeedMessage
          title={getString("home_chip_empty_title")}
          body={getString("home_chip_empty_body")}
          action={retryButton}
        />
      );
    } else {
      body = (
        <VideoGrid
          videos={chipVideos}
          onPlay={onPlay}
          onAddToQueue={onAddToQueue}
          trackImpressions
          layout={homeLayout}
        />
      );
    }
  } else if (!homeFeedEnabled) {
    body = <HomeFeedMessage title={getString("home_feed_disabled_title")} body={getString("home_feed_disabled_body")} />;
  } else if (visibleVideos.length === 0 && (snapshot.loading || aiPending)) {
    body = <VideoGrid loading onPlay={onPlay} />;
  } else if (visibleVideos.length === 0 && (failed || snapshot.error)) {
    body = (
      <HomeFeedMessage
        title={getString("home_feed_error_title")}
        body={getString("home_feed_error_body")}
        action={refreshButton}
      />
    );
  } else if (visibleVideos.length === 0) {
    body =
      signedIn === false ? (
        <HomeGuestBanner onSignIn={openSignInDialog} onSearch={() => navigate("/search")} />
      ) : (
        <HomeFeedMessage
          title={getString("home_feed_empty_title")}
          body={getString("home_feed_empty_body")}
          action={refreshButton}
        />
      );
  } else {
    body = (
      <>
        <VideoGrid
          videos={visibleVideos}
          onPlay={onPlay}
          onAddToQueue={onAddToQueue}
          insertNode={homeShelves}
          trackImpressions
          layout={homeLayout}
          getReason={reasonOf}
          getReasonLine={reasonLineOf}
          onLastVisibleIndex={handleLastVisible}
        />
        <HomeFeedFooter
          hasMore={snapshot.hasMore}
          loadingMore={snapshot.loadingMore}
          loadMoreFailed={snapshot.loadMoreFailed}
          refreshing={refreshing || snapshot.loading}
          onRefresh={handleRefresh}
          onRetry={retryMore}
        />
      </>
    );
  }

  // Continue Watching and the Shorts shelf stay visible above an empty,
  // failed or still-loading All feed, not only inside a non-empty grid.
  const shelvesAbove =
    homeFeedEnabled && !chips.feed && visibleVideos.length === 0 ? homeShelves : null;

  // `<main>` above owns the scroll; an auto-height block here would only add a painted layer.
  return (
    <div className="flex-1 space-y-6 px-8 py-6">
      <PullToRefreshIndicator pullPx={pullToRefresh.pullPx} refreshing={pullToRefresh.refreshing} />
      {homeFeedEnabled && signedIn === false && (
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-chrome-neutral-100">
            {getString(GREETING_KEY[guestGreetingPart(new Date().getHours())])}
          </h1>
          <p className="mt-1 text-sm text-chrome-neutral-400">{getString("home_greeting_new_for_you")}</p>
        </div>
      )}
      {homeFeedEnabled && (
        <HomeChipRow chips={chipOptions} selected={chips.selected} onSelect={handleSelectChip} />
      )}
      {shelvesAbove}
      {body}
    </div>
  );
};

export default Home;
