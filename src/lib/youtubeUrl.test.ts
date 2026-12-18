import { describe, expect, it } from "vitest";
import { SETTINGS } from "./settings/schema";
import { useAppSettingsStore } from "../store/useAppSettingsStore";
import {
  isVideoId,
  parseYoutubeUrl,
  routeForYoutubeUrl,
  youtubeMusicAlbumUrl,
  youtubeMusicWatchUrl,
  youtubePlaylistUrl,
  youtubePostUrl,
  youtubeShortsUrl,
  youtubeWatchUrl,
} from "./youtubeUrl";

describe("isVideoId", () => {
  it("accepts only 11-character base64url ids", () => {
    expect(isVideoId("dQw4w9WgXcQ")).toBe(true);
    expect(isVideoId("9bZkp7q19f0")).toBe(true);
    // A promo/upsell card's id is not a video id, however it arrives.
    expect(isVideoId("sb-acq-c-projectemu-wn-NNDb")).toBe(false);
    expect(isVideoId("")).toBe(false);
    expect(isVideoId("short")).toBe(false);
    expect(isVideoId("dQw4w9WgXcQ!")).toBe(false);
  });
});

describe("youtubeWatchUrl", () => {
  it("links to the video on YouTube", () => {
    expect(youtubeWatchUrl("vN44jvYD0aY")).toBe("https://www.youtube.com/watch?v=vN44jvYD0aY");
  });

  it("starts at the given second, rounded down", () => {
    expect(youtubeWatchUrl("vN44jvYD0aY", 83.9)).toBe("https://www.youtube.com/watch?v=vN44jvYD0aY&t=83s");
    expect(youtubeWatchUrl("vN44jvYD0aY", 0)).toBe("https://www.youtube.com/watch?v=vN44jvYD0aY&t=0s");
  });
});

describe("youtubeShortsUrl", () => {
  it("links to the short on YouTube", () => {
    expect(youtubeShortsUrl("abcdefghijk")).toBe("https://www.youtube.com/shorts/abcdefghijk");
  });
});

describe("YouTube Music, playlist and post links", () => {
  it("links to each on YouTube", () => {
    expect(youtubeMusicWatchUrl("abcdefghijk")).toBe("https://music.youtube.com/watch?v=abcdefghijk");
    expect(youtubeMusicAlbumUrl("MPREb_abc")).toBe("https://music.youtube.com/browse/MPREb_abc");
    expect(youtubePlaylistUrl("PLabc")).toBe("https://www.youtube.com/playlist?list=PLabc");
    expect(youtubePostUrl("Ugkxabc")).toBe("https://www.youtube.com/post/Ugkxabc");
  });
});

describe("routeForYoutubeUrl", () => {
  it("opens a Short link in the Shorts player, unless Shorts are hidden", () => {
    const short = { kind: "short", videoId: "abcdefghijk" } as const;
    expect(routeForYoutubeUrl(short)).toBe("/shorts/abcdefghijk");
    useAppSettingsStore.setState({ values: { [SETTINGS.SHORTS_CONTENT_ENABLED]: "false" } });
    expect(routeForYoutubeUrl(short)).toBe("/watch/abcdefghijk");
    useAppSettingsStore.setState({ values: {} });
  });
});

describe("hashtag links", () => {
  it("parses /hashtag/<tag> and routes to a tag search", () => {
    expect(parseYoutubeUrl("https://www.youtube.com/hashtag/music")).toEqual({
      kind: "hashtag",
      tag: "music",
    });
    expect(routeForYoutubeUrl({ kind: "hashtag", tag: "music" })).toBe("/search?q=%23music");
  });

  it("percent-decodes a non-ASCII tag", () => {
    const parsed = parseYoutubeUrl("https://www.youtube.com/hashtag/%E0%A4%B8%E0%A4%82%E0%A4%97%E0%A5%80%E0%A4%A4");
    expect(parsed).toEqual({ kind: "hashtag", tag: "संगीत" });
    expect(parsed && routeForYoutubeUrl(parsed)).toBe(
      `/search?q=${encodeURIComponent("#संगीत")}`,
    );
  });
});
