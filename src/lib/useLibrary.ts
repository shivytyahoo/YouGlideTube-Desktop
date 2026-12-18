import { useCallback, useEffect, useState } from "react";
import { getWatchHistory } from "./api/db";
import { getAccountSignedIn, getWatchLater } from "./api/account";
import { listDownloads } from "./api/downloads";
import { downloadRecordToSong, downloadRecordToVideo } from "./useDownloads";
import { mapHistoryRecordToVideo, type HistoryVideo } from "./useHistory";
import type { SongItem } from "../types/music";
import {
  loadStoredPlaylists,
  PLAYLIST_LIBRARY_UPDATED_EVENT,
  storedPlaylistToCardSummary,
  WATCH_LATER_PLAYLIST_ID,
} from "./playlistLibrary";
import {
  loadSavedShorts,
  SAVED_SHORTS_LIBRARY_UPDATED_EVENT,
} from "./savedShortsLibrary";
import { likedItemToHistoryVideo } from "./useLikes";
import { useAlbumLibraryStore } from "../store/useAlbumLibraryStore";
import { LIKES_LIBRARY_UPDATED_EVENT, selectMergedLikes, useLikesStore } from "../store/useLikesStore";
import type { ShortVideoSummary, VideoSummary } from "../types/video";

const SHELF_PREVIEW_LIMIT = 15;

/** The server Watch Later shelf is re-read at most this often per session. */
const SERVER_WATCH_LATER_TTL_MS = 5 * 60 * 1000;

let serverWatchLaterCache: { at: number; videos: VideoSummary[] } | null = null;

/** The account's Watch Later first page, for the Library shelf. */
async function loadServerWatchLaterShelf(): Promise<VideoSummary[]> {
  if (
    serverWatchLaterCache &&
    Date.now() - serverWatchLaterCache.at < SERVER_WATCH_LATER_TTL_MS
  ) {
    return serverWatchLaterCache.videos;
  }
  if (!(await getAccountSignedIn().catch(() => false))) return [];
  const page = await getWatchLater();
  const videos = page.videos.map((item) => item.video);
  serverWatchLaterCache = { at: Date.now(), videos };
  return videos;
}

export type LibraryPlaylist = ReturnType<typeof storedPlaylistToCardSummary>;

interface AsyncLibraryData {
  history: HistoryVideo[];
  playlists: LibraryPlaylist[];
  watchLater: VideoSummary[];
  liked: HistoryVideo[];
  savedShorts: ShortVideoSummary[];
  videoDownloads: VideoSummary[];
  musicDownloads: SongItem[];
}

const EMPTY_LIBRARY: AsyncLibraryData = {
  history: [],
  playlists: [],
  watchLater: [],
  liked: [],
  savedShorts: [],
  videoDownloads: [],
  musicDownloads: [],
};

export function useLibrary() {
  const [data, setData] = useState<AsyncLibraryData>(EMPTY_LIBRARY);
  const [loading, setLoading] = useState(true);

  const savedAlbums = useAlbumLibraryStore((s) => s.albums);
  const albumsLoaded = useAlbumLibraryStore((s) => s.loaded);
  const loadAlbums = useAlbumLibraryStore((s) => s.load);

  useEffect(() => {
    if (!albumsLoaded) void loadAlbums();
  }, [albumsLoaded, loadAlbums]);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const [historyRecords, storedPlaylists, savedShorts, downloadRecords, serverWatchLater] = await Promise.all([
        getWatchHistory(SHELF_PREVIEW_LIMIT, 0).catch((error) => {
          console.warn("Library: failed to load history", error);
          return [];
        }),
        loadStoredPlaylists().catch((error) => {
          console.warn("Library: failed to load playlists", error);
          return [];
        }),
        loadSavedShorts().catch((error) => {
          console.warn("Library: failed to load saved Shorts", error);
          return [];
        }),
        listDownloads().catch((error) => {
          console.warn("Library: failed to load downloads", error);
          return [];
        }),
        loadServerWatchLaterShelf().catch((error) => {
          console.warn("Library: failed to load server Watch Later", error);
          return [] as VideoSummary[];
        }),
      ]);

      const watchLaterPlaylist = storedPlaylists.find((playlist) => (
        playlist.id === WATCH_LATER_PLAYLIST_ID
      ));
      await useLikesStore.getState().load();
      void useLikesStore.getState().loadServer();
      // The account's lists lead and this device's own rows follow, so a
      // video saved or liked on the phone shows on the shelves too.
      const localWatchLater = watchLaterPlaylist?.tracks ?? [];
      const serverWatchLaterIds = new Set(serverWatchLater.map((video) => video.id));
      const liked = selectMergedLikes(useLikesStore.getState())
        .map(likedItemToHistoryVideo)
        .slice(0, SHELF_PREVIEW_LIMIT);

      setData({
        history: historyRecords.map(mapHistoryRecordToVideo),
        // Watch Later has its own shelf; a playlist id shows once.
        playlists: storedPlaylists
          .filter((playlist) => playlist.id !== WATCH_LATER_PLAYLIST_ID)
          .filter(
            (playlist, index, all) => all.findIndex((known) => known.id === playlist.id) === index,
          )
          .map(storedPlaylistToCardSummary),
        watchLater: [...serverWatchLater, ...localWatchLater.filter((video) => !serverWatchLaterIds.has(video.id))].slice(0, SHELF_PREVIEW_LIMIT),
        liked,
        savedShorts: savedShorts.slice(0, SHELF_PREVIEW_LIMIT),
        videoDownloads: downloadRecords
          .filter((record) => record.mediaKind === "video" && record.collectionDbId == null)
          .slice(0, SHELF_PREVIEW_LIMIT)
          .map(downloadRecordToVideo),
        musicDownloads: downloadRecords
          .filter((record) => record.mediaKind !== "video" && record.collectionDbId == null)
          .slice(0, SHELF_PREVIEW_LIMIT)
          .map(downloadRecordToSong),
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    window.addEventListener(PLAYLIST_LIBRARY_UPDATED_EVENT, refresh);
    window.addEventListener(LIKES_LIBRARY_UPDATED_EVENT, refresh);
    window.addEventListener(SAVED_SHORTS_LIBRARY_UPDATED_EVENT, refresh);
    return () => {
      window.removeEventListener(PLAYLIST_LIBRARY_UPDATED_EVENT, refresh);
      window.removeEventListener(LIKES_LIBRARY_UPDATED_EVENT, refresh);
      window.removeEventListener(SAVED_SHORTS_LIBRARY_UPDATED_EVENT, refresh);
    };
  }, [refresh]);

  return { ...data, savedAlbums, loading, refresh };
}
