import { useMemo } from "react";
import type { SubscriptionPost } from "./api/youtube";
import { useAiDisclosedIds } from "./useAiFilter";

/**
 * The AI Filter for community posts. A post renderer carries no AI signal
 * of its own — no badges, no "how this was made" section — so a post can
 * only be proven AI-disclosed through the video it shares: the attached
 * video's id is checked exactly like a video feed's ids. Text, image, poll
 * and quiz posts carry no video id, so they always stay visible.
 */

/** The id of the video a post shares, or null when it shares none. */
export function attachedVideoId(item: SubscriptionPost): string | null {
  const attachment = item.post.attachment;
  if (attachment?.kind !== "video") return null;
  return attachment.video.id || null;
}

/** Drops posts whose shared video is proven AI-disclosed; the rest stay. */
export function withoutAiAttachedVideos(
  items: SubscriptionPost[],
  disclosed: ReadonlySet<string>,
): SubscriptionPost[] {
  if (disclosed.size === 0) return items;
  return items.filter((item) => {
    const videoId = attachedVideoId(item);
    return videoId === null || !disclosed.has(videoId);
  });
}

/**
 * `items` with posts sharing an AI-disclosed video removed while the filter
 * is on, plus whether the list's first paint is being held for its
 * disclosure check. While held, `posts` is empty so the caller keeps its
 * loading state up instead of painting posts the check may still hide;
 * once the check answers or the first-paint timeout fires, the filtered
 * list appears. A positive answer for a video appended later removes its
 * post live; anything unproven stays visible.
 */
export function useAiFilteredPosts(
  items: SubscriptionPost[],
  ready: boolean,
): { posts: SubscriptionPost[]; pending: boolean } {
  const videoIds = useMemo(
    () =>
      items.flatMap((item) => {
        const videoId = attachedVideoId(item);
        return videoId === null ? [] : [videoId];
      }),
    [items],
  );
  const { disclosed, pending } = useAiDisclosedIds(videoIds, ready);
  const posts = useMemo(() => withoutAiAttachedVideos(items, disclosed), [items, disclosed]);
  return useMemo(() => ({ posts: pending ? [] : posts, pending }), [posts, pending]);
}
