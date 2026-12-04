import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { searchMusicTyped } from "./api/music";
import { getString } from "./i18n/index";
import { useMusicPlayerStore } from "../store/useMusicPlayerStore";
import { useUiStore } from "../store/useUiStore";
import { prefetchStreamInfo } from "./streamResolution";
import type { SongItem, YTItem } from "../types/music";
import type { DescriptionExtras } from "../types/video";

type MusicCard = DescriptionExtras["music"][number];

const isSong = (item: YTItem): item is { type: "song" } & SongItem => item.type === "song";

/**
 * The card names the song but carries no id, so the top YouTube Music match
 * for its title and artist is resolved first. The card's overflow menu only
 * opens a credits dialog, never a page, so there is no server destination to
 * open: the track page is synthesised from the match.
 */
async function resolveSong(card: MusicCard): Promise<SongItem | null> {
  const results = await searchMusicTyped([card.title, card.artist].filter(Boolean).join(" "), "songs");
  return results.sections.flatMap((section) => section.items).find(isSong) ?? null;
}

function musicSearchQuery(card: MusicCard): string {
  return [card.title, card.artist].filter(Boolean).join(" ");
}

/**
 * Opens the credited song's page: the song's own watch page when the match
 * carries a video id, else the music search page for its title and artist,
 * where the track sits with its play button. A miss still opens the search
 * page, so the tap shows something instead of only a toast.
 */
export function useOpenMusicCard(): (card: MusicCard) => Promise<void> {
  const navigate = useNavigate();
  return useCallback(
    async (card: MusicCard) => {
      try {
        const song = await resolveSong(card);
        if (song?.videoId) {
          prefetchStreamInfo(song.videoId);
          navigate(`/watch/${song.videoId}`);
          return;
        }
        navigate(`/music/search?q=${encodeURIComponent(musicSearchQuery(card))}`);
        if (!song) {
          useUiStore.getState().showToast({
            message: getString("description_song_not_found"),
            variant: "error",
          });
        }
      } catch (error) {
        console.warn("Could not open the credited song", error);
        navigate(`/music/search?q=${encodeURIComponent(musicSearchQuery(card))}`);
        useUiStore.getState().showToast({
          message: getString("description_song_not_found"),
          variant: "error",
        });
      }
    },
    [navigate],
  );
}

/**
 * Plays a song credited in a video's description in the music player. The card names the song
 * but carries no id, so the top YouTube Music match for its title and artist is played.
 */
export function usePlayMusicCard(): (card: MusicCard) => Promise<void> {
  return useCallback(async (card: MusicCard) => {
    const notFound = () =>
      useUiStore.getState().showToast({ message: getString("description_song_not_found"), variant: "error" });
    try {
      const song = await resolveSong(card);
      if (!song) {
        notFound();
        return;
      }
      await useMusicPlayerStore.getState().playTrack(song);
    } catch (error) {
      console.warn("Could not play the credited song", error);
      notFound();
    }
  }, []);
}
