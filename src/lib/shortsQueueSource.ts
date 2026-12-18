/**
 * Where a Shorts queue comes from. The queue decides what a swipe past the
 * end does: a channel or subscriptions queue continues into the algorithmic
 * feed; the feed itself stops where it is.
 */
export type ShortsQueueSource =
  | { kind: "feed" }
  | {
      kind: "channel";
      channelId: string;
      /** The tab params the channel page browsed, so paging stays in that sort. */
      tabParams: string | null;
      /** The next-page token the channel tab already has, if any. */
      pageToken: string | null;
    }
  | { kind: "subscriptions" };

/** Whether running out of items should hand over to the algorithmic feed. */
export function queueSourceContinuesIntoFeed(source: ShortsQueueSource): boolean {
  return source.kind === "channel" || source.kind === "subscriptions";
}
