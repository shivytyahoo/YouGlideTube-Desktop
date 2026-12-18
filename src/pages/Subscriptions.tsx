import React, { useCallback, useMemo, useRef, useState, useEffect } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronDown, ChevronUp, ListChecks, Loader2, Pencil, Plus, RefreshCw, Trash2, User } from "lucide-react";
import { SETTINGS } from "../lib/settings/schema";
import { useSubscriptionStore } from "../store/useSubscriptionStore";
import { useUiStore } from "../store/useUiStore";
import { useChannelShortsStore } from "../store/useChannelShortsStore";
import { useNotificationStore } from "../store/useNotificationStore";
import { useAppSettingsStore } from "../store/useAppSettingsStore";
import { getString } from "../lib/i18n/index";
import { Button } from "../components/ui/Button";
import { SearchInput } from "../components/ui/SearchInput";
import { CategoryChips } from "../components/layout/CategoryChips";
import { Chip } from "../components/ui/Chip";
import { SubscriptionPostsFeed } from "../components/subscriptions/SubscriptionPostsFeed";
import { ChannelSwiper } from "../components/subscriptions/ChannelSwiper";
import { ScanProgressBar } from "../components/subscriptions/ScanProgressBar";
import { FeedFailedNotice } from "../components/subscriptions/FeedFailedNotice";
import { VideoGrid } from "../components/video/VideoGrid";
import { ShortsShelf } from "../components/shelf/ShortsShelf";
import { ChannelAvatarImage, getAvatarUrl } from "../components/subscriptions/ChannelAvatarImage";
import { LastRefreshedLine } from "../components/subscriptions/LastRefreshedLine";
import { SubscriptionsManage } from "../components/subscriptions/SubscriptionsManage";
import { channelCountLabel } from "../lib/channelGroupLabels";
import { useSubscriptionChannelDetails, useSubscriptionFeed } from "../lib/useSubscriptionFeed";
import { useServerSubscriptions } from "../lib/useServerSubscriptions";
import { unsubscribeChannel, restoreSubscription } from "../lib/accountSubscribe";
import { useBoolPref, usePreference } from "../lib/usePreference";
import { useShortsEnabled } from "../lib/useShortsContent";
import { isVideoOfChannel } from "../lib/subscriptionFeedMerge";
import { sortSubscriptions, type SubscriptionSortMode } from "../lib/subscriptionSort";
import { useAiFilteredItems } from "../lib/useAiFilter";
import { useUnplayableVideoIds } from "../lib/useUnplayableVideoIds";
import { useFinishedShortIds, useSubscriptionsHiddenFilter } from "../lib/useWatchedFilter";
import { splitSubscriptionFeed } from "../lib/subscriptionFeedSplit";
import { uniqueVideoKeys } from "../lib/videoKeys";
import { useScrollAnchor } from "../lib/useScrollAnchor";
import { useInfiniteScroll } from "../lib/useInfiniteScroll";
import { FilterSelect } from "../components/ui/FilterSelect";
import type { SubscribedChannel, SubscriptionGroup } from "../store/useSubscriptionStore";
import type { VideoSummary } from "../types/video";
import { Checkbox } from "../components/ui/Checkbox";

interface SubscriptionsProps {
  onPlay: (video: VideoSummary) => void;
  onAddToQueue: (video: VideoSummary) => void;
}

export const Subscriptions: React.FC<SubscriptionsProps> = ({ onPlay, onAddToQueue }) => {
  const navigate = useNavigate();
  const subscriptions = useSubscriptionStore((s) => s.subscriptions);
  const subscriptionGroups = useSubscriptionStore((s) => s.subscriptionGroups);
  const subscriptionGroupsLoaded = useSubscriptionStore((s) => s.subscriptionGroupsLoaded);
  const loadSubscriptions = useSubscriptionStore((s) => s.loadSubscriptions);
  const loadSubscriptionGroups = useSubscriptionStore((s) => s.loadSubscriptionGroups);
  const loading = useSubscriptionStore((s) => s.loading);
  const mergeSubscriptions = useSubscriptionStore((s) => s.mergeSubscriptions);
  const createSubscriptionGroup = useSubscriptionStore((s) => s.createSubscriptionGroup);
  const updateSubscriptionGroup = useSubscriptionStore((s) => s.updateSubscriptionGroup);
  const deleteSubscriptionGroup = useSubscriptionStore((s) => s.deleteSubscriptionGroup);
  const moveSubscriptionGroup = useSubscriptionStore((s) => s.moveSubscriptionGroup);
  const channelNotifications = useNotificationStore((state) => state.channelNotifications);
  const channelPrefsLoaded = useNotificationStore((state) => state.channelPrefsLoaded);
  const loadChannelPreferences = useNotificationStore((state) => state.loadChannelPreferences);
  const setChannelNotification = useNotificationStore((state) => state.setChannelNotification);
  // Signed in, the feed is the server's (`FEsubscriptions`); signed out,
  // the local subscriptions and their RSS scan are the fallback.
  const serverFeed = useServerSubscriptions();
  const signedIn = serverFeed.status === "signed-in";
  const {
    videos: localVideos,
    rssChannels,
    loading: feedLoadingLocal,
    error: feedErrorLocal,
    scanProgress: scanProgressLocal,
    failedChannelIds: failedChannelIdsLocal,
    lastRefreshedAt: lastRefreshedAtLocal,
    refresh: refreshFeed,
    refreshChannels,
  } = useSubscriptionFeed(signedIn ? [] : subscriptions);
  const videos = signedIn ? serverFeed.videos : localVideos;
  const feedLoading = signedIn ? serverFeed.loading : feedLoadingLocal;
  const feedError = signedIn ? serverFeed.error : feedErrorLocal;
  const scanProgress = signedIn ? null : scanProgressLocal;
  const failedChannelIds = signedIn ? [] : failedChannelIdsLocal;
  const lastRefreshedAt = signedIn ? serverFeed.lastLoadedAt : lastRefreshedAtLocal;
  const failedChannelNames = useMemo(
    () =>
      failedChannelIds.map(
        (channelId) => subscriptions.find((channel) => channel.id === channelId)?.name ?? channelId,
      ),
    [failedChannelIds, subscriptions],
  );
  const channelDetails = useSubscriptionChannelDetails(signedIn ? [] : subscriptions);
  const showSubscriptionVideos = useAppSettingsStore((state) => state.values[SETTINGS.SUBSCRIPTION_SHOW_VIDEOS] !== "false");
  const shortsEnabled = useShortsEnabled();
  const shortsExcludedChannels = useChannelShortsStore((state) => state.excluded);
  const loadShortsExcluded = useChannelShortsStore((state) => state.load);
  const showSubscriptionShorts =
    useAppSettingsStore(
      (state) => state.values[SETTINGS.SUBSCRIPTION_SHOW_SHORTS] !== "false" && state.values[SETTINGS.SHORTS_SHELF_ENABLED] !== "false" && state.values[SETTINGS.SUBS_SHORTS_SHELF] !== "false",
    ) && shortsEnabled;
  const finishedShorts = useFinishedShortIds();
  const showSubscriptionLive = useAppSettingsStore((state) => state.values[SETTINGS.SUBSCRIPTION_SHOW_LIVE] !== "false");
  const isHidden = useSubscriptionsHiddenFilter();
  const showCheckedCount = useAppSettingsStore((state) => state.values[SETTINGS.SUBS_SHOW_CHECKED_VIDEO_COUNT] !== "false");
  const hideUnplayable = useAppSettingsStore((state) => state.values[SETTINGS.HIDE_UNPLAYABLE_SUBSCRIPTIONS] === "true");
  const unplayableIds = useUnplayableVideoIds(hideUnplayable);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedChannelId, setSelectedChannelId] = useState<string | null>(null);
  const [savedGroupName, setSavedGroupName] = usePreference(SETTINGS.SUBS_SELECTED_GROUP);
  const selectedGroupName = savedGroupName || null;
  const setSelectedGroupName = useCallback((name: string | null) => setSavedGroupName(name ?? ""), [setSavedGroupName]);
  const [viewMode, setViewMode] = useState<"feed" | "manage">("feed");
  
  const [showGroupsModal, setShowGroupsModal] = useState(false);
  const [editingGroup, setEditingGroup] = useState<SubscriptionGroup | null>(null);

  /** Unsubscribes, then offers Undo: tapping it re-subscribes, as Android's
   *  `unsubscribeWithUndo` snackbar does. */
  const handleUnsubscribe = useCallback(async (channelId: string) => {
    const summary =
      useSubscriptionStore.getState().subscriptions.find((channel) => channel.id === channelId) ??
      serverFeed.guideChannels.find((channel) => channel.id === channelId);
    const removed = await unsubscribeChannel(channelId, summary);
    if (!removed) return;
    useUiStore.getState().showToast({
      message: getString("unsubscribed_from", removed.channel.name),
      actions: [
        {
          label: getString("undo"),
          onSelect: () => void restoreSubscription(removed),
        },
      ],
    });
  }, [serverFeed.guideChannels]);

  useEffect(() => {
    loadSubscriptions();
    loadSubscriptionGroups();
    void loadShortsExcluded();
  }, [loadShortsExcluded, loadSubscriptionGroups, loadSubscriptions]);

  useEffect(() => {
    if (!channelPrefsLoaded) void loadChannelPreferences();
  }, [channelPrefsLoaded, loadChannelPreferences]);

  useEffect(() => {
    const updates: Record<string, Partial<Omit<SubscribedChannel, "id">>> = {};
    subscriptions.forEach((channel) => {
      const details = channelDetails[channel.id];
      if (!details) return;

      const avatarUrl = getAvatarUrl(details.avatarUrl);
      const nextName = details.name || channel.name;
      const nextSubscriberCountText = details.subscriberCountText || channel.subscriberCountText;
      const patch: Partial<Omit<SubscribedChannel, "id">> = {};
      if (avatarUrl && avatarUrl !== channel.avatarUrl) patch.avatarUrl = avatarUrl;
      if (nextName && nextName !== channel.name) patch.name = nextName;
      if (nextSubscriberCountText && nextSubscriberCountText !== channel.subscriberCountText) {
        patch.subscriberCountText = nextSubscriberCountText;
      }
      if (Object.keys(patch).length > 0) updates[channel.id] = patch;
    });

    if (Object.keys(updates).length > 0) void mergeSubscriptions(updates);
  }, [channelDetails, subscriptions, mergeSubscriptions]);

  useEffect(() => {
    const updates: Record<string, Partial<Omit<SubscribedChannel, "id">>> = {};
    rssChannels.forEach((rssChannel) => {
      const existing = subscriptions.find((channel) => channel.id === rssChannel.id);
      if (!existing) return;

      const avatarUrl = getAvatarUrl(rssChannel.avatarUrl);
      const nextName = rssChannel.name || existing.name;
      const patch: Partial<Omit<SubscribedChannel, "id">> = {};
      if (avatarUrl && avatarUrl !== existing.avatarUrl) patch.avatarUrl = avatarUrl;
      if (nextName && nextName !== existing.name && existing.name === "Imported Channel") {
        patch.name = nextName;
      }
      if (Object.keys(patch).length > 0) updates[existing.id] = patch;
    });

    if (Object.keys(updates).length > 0) void mergeSubscriptions(updates);
  }, [rssChannels, subscriptions, mergeSubscriptions]);

  const query = searchQuery.trim().toLowerCase();

  const recentlyUnsubscribedIds = useSubscriptionStore((s) => s.recentlyUnsubscribedIds);
  const enrichedLocal = useMemo<SubscribedChannel[]>(
    () =>
      subscriptions.map((channel) => {
        const details = channelDetails[channel.id];
        return {
          ...channel,
          name: details?.name || channel.name,
          avatarUrl: getAvatarUrl(channel.avatarUrl) || getAvatarUrl(details?.avatarUrl),
          subscriberCountText: details?.subscriberCountText || channel.subscriberCountText,
        };
      }),
    [subscriptions, channelDetails],
  );

  const enrichedChannels = useMemo<SubscribedChannel[]>(() => {
    if (!signedIn) return enrichedLocal;
    // Signed in, the rail is the guide's complete list — the feed only ever
    // samples it — with the feed's channels as the fallback when the guide
    // carries nothing. But the server lists only reload on refresh, so a
    // subscribe/unsubscribe here would not show until then. Android updates
    // its one list at once; the desktop keeps two, so the local list is
    // applied on top: locally subscribed channels the server has not
    // returned yet join, and channels unsubscribed here leave until the
    // server lists catch up.
    const serverChannels =
      serverFeed.guideChannels.length > 0 ? serverFeed.guideChannels : serverFeed.channels;
    const serverIds = new Set(serverChannels.map((channel) => channel.id));
    return [
      ...serverChannels.filter((channel) => !recentlyUnsubscribedIds.has(channel.id)),
      ...enrichedLocal.filter((channel) => !serverIds.has(channel.id)),
    ];
  }, [signedIn, serverFeed.guideChannels, serverFeed.channels, enrichedLocal, recentlyUnsubscribedIds]);

  const selectedGroup = useMemo(() => {
    if (!selectedGroupName) return null;
    return subscriptionGroups.find((group) => group.name === selectedGroupName) || null;
  }, [selectedGroupName, subscriptionGroups]);

  useEffect(() => {
    // Before the groups load, every saved name looks unknown.
    if (subscriptionGroupsLoaded && selectedGroupName && !selectedGroup) {
      setSelectedGroupName(null);
    }
  }, [selectedGroup, selectedGroupName, setSelectedGroupName, subscriptionGroupsLoaded]);

  const visibleChannels = useMemo(() => {
    if (!query) return enrichedChannels;
    return enrichedChannels.filter((channel) => channel.name.toLowerCase().includes(query));
  }, [enrichedChannels, query]);

  const feedChannels = useMemo(() => {
    if (!selectedGroup) return visibleChannels;
    const groupChannelIds = new Set(selectedGroup.channelIds);
    return visibleChannels.filter((channel) => groupChannelIds.has(channel.id));
  }, [selectedGroup, visibleChannels]);

  const [sortMode, setSortMode] = usePreference(SETTINGS.SUBS_SORT_MODE);
  // Posts is a view of its own beside the groups, which still pick whose posts show, as on Android.
  const [showPostsChip] = useBoolPref(SETTINGS.SUBS_POSTS_CHIP);
  const [showPosts, setShowPosts] = useState(false);
  const [postsRefreshNonce, setPostsRefreshNonce] = useState(0);
  const postsShown = showPostsChip && showPosts;
  const sortedFeedChannels = useMemo(
    () => sortSubscriptions(feedChannels, sortMode as SubscriptionSortMode, videos),
    [feedChannels, sortMode, videos],
  );
  const sortedManageChannels = useMemo(
    () => sortSubscriptions(visibleChannels, sortMode as SubscriptionSortMode, videos),
    [visibleChannels, sortMode, videos],
  );

  const channelsWithNewVideos = useMemo(() => {
    return new Set(
      videos
        .map((video) => video.channelId)
        .filter((channelId): channelId is string => Boolean(channelId)),
    );
  }, [videos]);

  const filteredVideos = useMemo(() => {
    return videos.filter((video) => {
      if (isHidden(video) || unplayableIds.has(video.id)) return false;

      const matchesSearch = !query
        || video.title.toLowerCase().includes(query)
        || video.channelName.toLowerCase().includes(query);
      const matchesChannel = !selectedChannelId || isVideoOfChannel(video, selectedChannelId);
      const matchesGroup = !selectedGroup
        || selectedGroup.channelIds.some((channelId) => isVideoOfChannel(video, channelId));

      return matchesSearch && matchesChannel && matchesGroup;
    });
  }, [isHidden, query, selectedChannelId, selectedGroup, unplayableIds, videos]);

  // The server feed's Shorts shelf rows never enter `videos`; merge them
  // into the shelf input under the same search/group/channel filters.
  const shelfInput = useMemo(() => {
    if (!signedIn || serverFeed.shorts.length === 0) return filteredVideos;
    const known = new Set(filteredVideos.map((video) => video.id));
    const extra = serverFeed.shorts
      .filter((video) => !known.has(video.id))
      .map((video) => ({ ...video, isShort: true }))
      .filter((video) => {
        if (isHidden(video) || unplayableIds.has(video.id)) return false;
        const matchesSearch = !query
          || video.title.toLowerCase().includes(query)
          || video.channelName.toLowerCase().includes(query);
        const matchesChannel = !selectedChannelId || isVideoOfChannel(video, selectedChannelId);
        const matchesGroup = !selectedGroup
          || selectedGroup.channelIds.some((channelId) => isVideoOfChannel(video, channelId));
        return matchesSearch && matchesChannel && matchesGroup;
      });
    return [...filteredVideos, ...extra];
  }, [filteredVideos, isHidden, query, selectedChannelId, selectedGroup, serverFeed.shorts, signedIn, unplayableIds]);

  const { items: aiFilteredVideos, pending: aiPending } = useAiFilteredItems(shelfInput, !feedLoading);

  const { shortsForShelf, regularVideos } = useMemo(
    () =>
      splitSubscriptionFeed(aiFilteredVideos, {
        showShorts: showSubscriptionShorts,
        showLive: showSubscriptionLive,
        showVideos: showSubscriptionVideos,
        excludedShortChannels: shortsExcludedChannels,
        finishedShorts,
      }),
    [aiFilteredVideos, finishedShorts, shortsExcludedChannels, showSubscriptionLive, showSubscriptionShorts, showSubscriptionVideos],
  );

  const videoKeys = useMemo(() => uniqueVideoKeys(regularVideos), [regularVideos]);
  const getVideoKey = useCallback((video: VideoSummary, index: number) => videoKeys[index] ?? `${video.id}-${index}`, [videoKeys]);
  const pageRef = useRef<HTMLDivElement>(null);
  // Everything that can grow or shrink above the card being read.
  useScrollAnchor(pageRef, [
    regularVideos,
    shortsForShelf.length > 0,
    scanProgress != null,
    failedChannelNames.length,
    lastRefreshedAt != null,
    feedLoading,
    feedError,
  ]);

  const sentinelRef = useInfiniteScroll({
    hasNextPage: signedIn && serverFeed.hasMore && !postsShown && !serverFeed.loadMoreFailed,
    isLoading: serverFeed.loading || serverFeed.loadingMore,
    onLoadMore: serverFeed.loadMore,
  });

  const handleSelectChannel = (channel: SubscribedChannel) => {
    setSelectedChannelId((current) => current === channel.id ? null : channel.id);
    setViewMode("feed");
  };

  const handleGroupChange = (groupLabel: string) => {
    setSelectedGroupName(groupLabel === getString("subscriptions_group_all") ? null : groupLabel);
    setSelectedChannelId(null);
  };

  return (
    <div ref={pageRef} className="flex-grow overflow-y-auto px-6 py-6 md:px-8">
      <div className="space-y-6 pb-20">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <h1 className="text-3xl font-bold tracking-tight text-chrome-neutral-100">
            {getString("top_bar_subscriptions_title")}
          </h1>

          <div className="flex w-full flex-col gap-3 sm:flex-row lg:w-auto lg:items-center">
            <SearchInput
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={getString("subscriptions_search_placeholder")}
              containerClassName="w-full sm:w-72"
            />
            <div className="flex gap-2">
              {viewMode === "feed" && (
                <Button
                  variant="tonal"
                  disabled={scanProgress != null || feedLoading}
                  onClick={() => {
                    if (postsShown) {
                      setPostsRefreshNonce((nonce) => nonce + 1);
                      return;
                    }
                    if (signedIn) {
                      serverFeed.refresh();
                      return;
                    }
                    if (selectedGroup) void refreshChannels(selectedGroup.channelIds);
                    else refreshFeed();
                  }}
                  className="shrink-0"
                >
                  <RefreshCw size={16} className={scanProgress ? "animate-spin" : undefined} />
                  {getString("refresh")}
                </Button>
              )}
              <Button
                variant="tonal"
                onClick={() => setViewMode((mode) => mode === "feed" ? "manage" : "feed")}
                className="shrink-0"
              >
                <ListChecks size={16} />
                {viewMode === "feed"
                  ? getString("subscriptions_manage_button")
                  : getString("subscriptions_latest_button")}
              </Button>
            </div>
          </div>
        </div>

        {serverFeed.status === "unknown" || (loading && subscriptions.length === 0) ? (
          <div className="flex items-center justify-center py-16">
            <Loader2 className="animate-spin text-[var(--color-primary)]" size={28} />
          </div>
        ) : (
          <>
            {viewMode === "feed" ? (
              <ChannelSwiper
                channels={sortedFeedChannels}
                selectedChannelId={selectedChannelId}
                channelsWithNewVideos={channelsWithNewVideos}
                onSelectChannel={handleSelectChannel}
              />
            ) : null}

            {viewMode === "feed" ? (
              <>
                <div className="flex items-center gap-3 border-y border-chrome-neutral-800">
                  <CategoryChips
                    leading={
                      showPostsChip ? (
                        <Chip active={showPosts} onClick={() => setShowPosts((on) => !on)}>
                          {getString("channel_tab_posts")}
                        </Chip>
                      ) : null
                    }
                    categories={[
                      getString("subscriptions_group_all"),
                      ...subscriptionGroups.map((group) => group.name),
                    ]}
                    activeCategory={selectedGroupName || getString("subscriptions_group_all")}
                    onCategoryChange={handleGroupChange}
                    sticky={false}
                    className="min-w-0 flex-1"
                  />
                  <FilterSelect<SubscriptionSortMode>
                    label={getString("subscriptions_sort_label")}
                    value={sortMode as SubscriptionSortMode}
                    onChange={setSortMode}
                    options={[
                      { value: "", label: getString("subscriptions_sort_default") },
                      { value: "name", label: getString("subscriptions_sort_name") },
                      { value: "recent", label: getString("subscriptions_sort_recent") },
                    ]}
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    className="me-1 shrink-0"
                    onClick={() => setShowGroupsModal(true)}
                  >
                    <Pencil size={15} />
                    {getString("subscriptions_groups_manage")}
                  </Button>
                </div>

                {postsShown ? (
                  <section className="pt-4">
                    <SubscriptionPostsFeed channels={feedChannels} feed={videos} refreshNonce={postsRefreshNonce} />
                  </section>
                ) : (
                <>
                {scanProgress ? <ScanProgressBar progress={scanProgress} /> : null}
                {!feedLoading && (
                  <FeedFailedNotice names={failedChannelNames} onRetry={refreshFeed} retrying={scanProgress != null} />
                )}

                <section className="pt-2">
                  <h2 className={`${lastRefreshedAt ? "mb-1" : "mb-4"} text-xl font-semibold text-chrome-neutral-100`}>
                    {getString("subscriptions_latest_header")}
                  </h2>
                  {lastRefreshedAt ? (
                    <LastRefreshedLine
                      refreshedAt={lastRefreshedAt}
                      checkedCount={videos.length}
                      showCount={showCheckedCount}
                    />
                  ) : null}

                  {feedError && (shortsForShelf.length > 0 || regularVideos.length > 0) ? (
                    <div className="mb-4 rounded-2xl border border-chrome-neutral-800 bg-surface-container-low p-4 text-sm text-chrome-neutral-300">
                      {getString("subscriptions_feed_error")}
                    </div>
                  ) : null}
                  {shortsForShelf.length > 0 || regularVideos.length > 0 ? (
                    <>
                      {shortsForShelf.length > 0 && (
                        <ShortsShelf
                          title={getString("shorts")}
                          shorts={shortsForShelf}
                          onPlay={onPlay}
                          queueSource={{ kind: "subscriptions" }}
                        />
                      )}
                      <VideoGrid
                        videos={regularVideos}
                        onPlay={onPlay}
                        onAddToQueue={onAddToQueue}
                        getVideoKey={getVideoKey}
                        scrollAnchors
                      />
                      <div ref={sentinelRef} aria-hidden="true" />
                      {serverFeed.loadingMore ? (
                        <div className="flex justify-center py-6">
                          <Loader2 className="animate-spin text-[var(--color-primary)]" size={24} />
                        </div>
                      ) : serverFeed.loadMoreFailed ? (
                        <div className="flex justify-center py-6">
                          <Button variant="secondary" size="sm" onClick={serverFeed.loadMore}>
                            {getString("retry")}
                          </Button>
                        </div>
                      ) : null}
                    </>
                  ) : feedError ? (
                    <div className="rounded-2xl border border-chrome-neutral-800 bg-surface-container-low p-6 text-sm text-chrome-neutral-300">
                      {getString("subscriptions_feed_error")}
                    </div>
                  ) : feedLoading || aiPending ? (
                    <VideoGrid loading={true} skeletonCount={10} onPlay={onPlay} />
                  ) : (
                    <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-chrome-neutral-800 bg-surface-container-low p-10 text-center">
                      <User className="mb-3 text-chrome-neutral-600" size={36} />
                      <h3 className="text-base font-medium text-chrome-neutral-200">
                        {getString("subscriptions_empty_latest")}
                      </h3>
                      <p className="mt-1 max-w-md text-sm text-chrome-neutral-400">
                        {getString("subscriptions_empty_latest_hint")}
                      </p>
                      {!signedIn && subscriptions.length === 0 ? (
                        <Button
                          variant="secondary"
                          className="mt-4"
                          onClick={() => useUiStore.getState().openSignInDialog()}
                        >
                          {getString("sign_in")}
                        </Button>
                      ) : null}
                    </div>
                  )}
                </section>
                </>
                )}
              </>
            ) : (
              <SubscriptionsManage
                channels={sortedManageChannels}
                channelDetails={channelDetails}
                sortMode={sortMode as SubscriptionSortMode}
                onSortChange={setSortMode}
                channelNotifications={channelNotifications}
                onSetNotification={setChannelNotification}
                onOpenChannel={(channelId) => navigate(`/channel/${channelId}`)}
                onUnsubscribe={(channelId) => void handleUnsubscribe(channelId)}
              />
            )}
          </>
        )}
      </div>

      {showGroupsModal && (
        <GroupsModal
          groups={subscriptionGroups}
          channels={enrichedChannels}
          editingGroup={editingGroup}
          onEdit={setEditingGroup}
          onClose={() => {
            setShowGroupsModal(false);
            setEditingGroup(null);
          }}
          onCreate={createSubscriptionGroup}
          onUpdate={async (oldName, name, channelIds) => {
            await updateSubscriptionGroup(oldName, name, channelIds);
            if (selectedGroupName === oldName && name.trim()) setSelectedGroupName(name.trim());
          }}
          onDelete={(name) => {
            deleteSubscriptionGroup(name);
            if (selectedGroupName === name) {
              setSelectedGroupName(null);
            }
          }}
          onMove={moveSubscriptionGroup}
        />
      )}
    </div>
  );
};

interface GroupsModalProps {
  groups: SubscriptionGroup[];
  channels: SubscribedChannel[];
  editingGroup: SubscriptionGroup | null;
  onEdit: (group: SubscriptionGroup | null) => void;
  onClose: () => void;
  onCreate: (name: string, channelIds: string[]) => Promise<void>;
  onUpdate: (oldName: string, name: string, channelIds: string[]) => Promise<void>;
  onDelete: (name: string) => void;
  onMove: (name: string, direction: -1 | 1) => void;
}

function GroupsModal({
  groups,
  channels,
  editingGroup,
  onEdit,
  onClose,
  onCreate,
  onUpdate,
  onDelete,
  onMove,
}: GroupsModalProps) {
  const [draftName, setDraftName] = useState("");
  const [selectedChannelIds, setSelectedChannelIds] = useState<Set<string>>(new Set());
  const [channelSearch, setChannelSearch] = useState("");

  const resetDraft = () => {
    setDraftName("");
    setSelectedChannelIds(new Set());
    setChannelSearch("");
    onEdit(null);
  };

  useEffect(() => {
    setDraftName(editingGroup?.name || "");
    setSelectedChannelIds(new Set(editingGroup?.channelIds || []));
    setChannelSearch("");
  }, [editingGroup]);

  const filteredChannels = useMemo(() => {
    const query = channelSearch.trim().toLowerCase();
    if (!query) return channels;
    return channels.filter((channel) => channel.name.toLowerCase().includes(query));
  }, [channelSearch, channels]);

  const canSave = draftName.trim() && selectedChannelIds.size > 0;

  const toggleChannel = (channelId: string) => {
    setSelectedChannelIds((current) => {
      const next = new Set(current);
      if (next.has(channelId)) {
        next.delete(channelId);
      } else {
        next.add(channelId);
      }
      return next;
    });
  };

  const handleSave = async () => {
    if (!canSave) return;
    const ids = Array.from(selectedChannelIds);
    if (editingGroup) {
      await onUpdate(editingGroup.name, draftName, ids);
    } else {
      await onCreate(draftName, ids);
    }
    resetDraft();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-chrome-black/70 p-4">
      <div className="grid h-[86vh] w-full max-w-4xl grid-cols-1 overflow-hidden rounded-2xl border border-chrome-neutral-800 bg-surface-container md:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)]">
        <section className="flex min-h-0 flex-col border-b border-chrome-neutral-800 p-5 md:border-b-0 md:border-e">
          <div className="mb-4 flex items-center justify-between gap-3">
            <h3 className="text-lg font-semibold text-chrome-neutral-100">
              {getString("subscriptions_groups_manage")}
            </h3>
          </div>

          <Button variant="tonal" className="mb-4 justify-start" onClick={resetDraft}>
            <Plus size={16} />
            {getString("subscriptions_groups_new")}
          </Button>

          <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-chrome-neutral-800 bg-surface-container-low">
            {groups.length > 0 ? (
              <div className="divide-y divide-chrome-neutral-800">
                {groups.map((group, index) => (
                  <div key={group.name} className="flex items-center gap-2 px-3 py-2">
                    <button
                      type="button"
                      className="min-w-0 flex-1 text-start"
                      onClick={() => onEdit(group)}
                    >
                      <div dir="auto" className="line-clamp-1 text-sm font-medium text-chrome-neutral-100">{group.name}</div>
                      <div className="text-xs text-chrome-neutral-400">{channelCountLabel(group.channelIds.length)}</div>
                    </button>
                    <Button variant="ghost" size="sm" disabled={index === 0} onClick={() => onMove(group.name, -1)}>
                      <ChevronUp size={15} />
                    </Button>
                    <Button variant="ghost" size="sm" disabled={index === groups.length - 1} onClick={() => onMove(group.name, 1)}>
                      <ChevronDown size={15} />
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => onEdit(group)}>
                      <Pencil size={15} />
                    </Button>
                    <Button variant="ghost" size="sm" className="text-chrome-red-400 hover:bg-chrome-red-950/30" onClick={() => onDelete(group.name)}>
                      <Trash2 size={15} />
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="p-4 text-sm text-chrome-neutral-400">
                {getString("subscriptions_groups_empty")}
              </p>
            )}
          </div>
        </section>

        <section className="flex min-h-0 flex-col p-5">
          <div className="mb-4 flex items-center justify-between gap-3">
            <h3 className="text-lg font-semibold text-chrome-neutral-100">
              {editingGroup ? getString("subscriptions_groups_edit") : getString("subscriptions_groups_new")}
            </h3>
            <Button variant="ghost" size="md" onClick={onClose}>
              {getString("close")}
            </Button>
          </div>

          <input
            value={draftName}
            onChange={(event) => setDraftName(event.target.value)}
            placeholder={getString("subscriptions_groups_name")}
            className="mb-3 h-10 rounded-lg border border-chrome-neutral-800 bg-surface-container-low px-3 text-sm font-medium text-chrome-neutral-100 outline-none transition-colors duration-200 ease-out placeholder:text-chrome-neutral-500 focus:border-chrome-neutral-700"
          />

          <SearchInput
            value={channelSearch}
            onChange={(event) => setChannelSearch(event.target.value)}
            placeholder={getString("subscriptions_groups_search")}
            containerClassName="mb-3"
          />

          <div className="min-h-0 flex-1 overflow-y-auto rounded-lg border border-chrome-neutral-800 bg-surface-container-low">
            <div className="divide-y divide-chrome-neutral-800">
              {filteredChannels.map((channel) => {
                const avatarUrl = getAvatarUrl(channel.avatarUrl);
                const selected = selectedChannelIds.has(channel.id);
                const initial = channel.name.charAt(0).toUpperCase();

                return (
                  <Checkbox
                    key={channel.id}
                    checked={selected}
                    onChange={() => toggleChannel(channel.id)}
                    className="px-3 py-2 transition-colors duration-200 ease-out hover:bg-surface-container"
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full bg-surface-container-high text-xs font-semibold text-chrome-neutral-300">
                      {avatarUrl ? (
                        <ChannelAvatarImage src={avatarUrl} name={channel.name} />
                      ) : (
                        initial
                      )}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span dir="auto" className="line-clamp-1 text-sm font-medium text-chrome-neutral-100">{channel.name}</span>
                      <span className="line-clamp-1 text-xs text-chrome-neutral-400">
                        {channel.subscriberCountText || getString("subscriptions_subscribers_unavailable")}
                      </span>
                    </span>
                  </Checkbox>
                );
              })}
            </div>
          </div>

          <div className="mt-4 flex justify-end gap-2">
            <Button disabled={!canSave} onClick={handleSave}>
              {editingGroup ? getString("subscriptions_groups_save") : getString("subscriptions_groups_create")}
            </Button>
          </div>
        </section>
      </div>
    </div>
  );
}

export default Subscriptions;
