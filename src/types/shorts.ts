export interface ShortItem {
  id: string;
  title: string;
  channelName: string;
  channelId?: string | null;
  thumbnailUrl: string;
  channelAvatarUrl?: string | null;
  viewCountText?: string | null;
  likeCountText?: string | null;
  commentCountText?: string | null;
  publishedText?: string | null;
  sequenceParams?: string | null;
  /** The full video this Short links to. */
  linkedVideoId?: string | null;
  linkedVideoTitle?: string | null;
  /** The sound the reel plays under, from the reel overlay's sound pivot. */
  soundTitle?: string | null;
  soundThumbnailUrl?: string | null;
  /** The audio source video the sound pivot opens, when the reel's sound is a track of its own. */
  soundAudioVideoId?: string | null;
  /** The reel carries the creator's AI disclosure. Absent means never checked. */
  isAiDisclosed?: boolean;
  /** The reel carries the creator's auto-dubbed disclosure. It is not AI. */
  isAutoDubbedDisclosed?: boolean;
}

export interface ShortsFeed {
  items: ShortItem[];
  continuation: string | null;
}

export type ShortsPanelState = "none" | "comments" | "description";
