import { useCallback, useMemo, useRef } from "react";
import { Loader2 } from "lucide-react";
import { VideoCard } from "../video/VideoCard";
import { Button } from "../ui/Button";
import { getString } from "../../lib/i18n/index";
import { relatedItemToVideoSummary } from "../../lib/relatedLane";
import { noteSeen } from "../../lib/feedImpressions";
import { IMPRESSION_ATTRIBUTE, useFeedImpressions } from "../../lib/useFeedImpressions";
import { useInfiniteScroll } from "../../lib/useInfiniteScroll";
import type { RelatedVideosProps } from "./types";

export function RelatedVideos({
  items,
  loading,
  hasMore,
  loadingMore,
  onLoadMore,
  onSelect,
  onAddToQueue,
  variant = "compact",
}: RelatedVideosProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const entries = useMemo(
    () => items.map((item) => ({ item, video: relatedItemToVideoSummary(item) })),
    [items],
  );
  const videos = useMemo(() => entries.map((entry) => entry.video), [entries]);
  // Cards seen here count for "Hide videos you've already seen", but teach the ranker nothing.
  useFeedImpressions(listRef, videos, !loading, noteSeen);

  // Up Next appends on its own as the sentinel nears: the lane only ever
  // grows at the end, so the card being read never moves. A page that adds
  // nothing new does not auto-trigger again for the same list — the button
  // below remains for that case — so a repeating continuation cannot spin.
  const autoTriggeredForRef = useRef<string | null>(null);
  const autoLoadMore = useCallback(() => {
    const key = `${items[0]?.id ?? ""}:${items.length}`;
    if (autoTriggeredForRef.current === key) return;
    autoTriggeredForRef.current = key;
    onLoadMore();
  }, [items, onLoadMore]);
  const sentinelRef = useInfiniteScroll({
    hasNextPage: hasMore,
    isLoading: loadingMore,
    onLoadMore: autoLoadMore,
  });

  if (loading) {
    return <Loader2 className="mx-auto mt-10 animate-spin text-chrome-neutral-500" size={24} />;
  }

  if (items.length === 0) {
    return <p className="mt-6 text-center text-sm text-chrome-neutral-500">{getString("watch_no_related")}</p>;
  }

  return (
    <div ref={listRef} className="flex flex-col gap-3">
      {entries.map(({ item, video }) => (
        <div
          key={`${item.itemType}-${item.videoId ?? item.playlistId ?? item.id}`}
          {...(item.itemType === "video" ? { [IMPRESSION_ATTRIBUTE]: video.id } : {})}
        >
          <VideoCard
            video={video}
            variant={variant === "full_width" ? "list" : "compact"}
            onPlay={() => onSelect(item)}
            onAddToQueue={onAddToQueue}
          />
        </div>
      ))}
      {hasMore && (
        <>
          <div ref={sentinelRef} aria-hidden="true" className="h-1" />
          <Button variant="tonal" onClick={onLoadMore} disabled={loadingMore} className="self-center">
            {loadingMore && <Loader2 className="animate-spin" size={16} />}
            {getString("watch_show_more_related")}
          </Button>
        </>
      )}
    </div>
  );
}
