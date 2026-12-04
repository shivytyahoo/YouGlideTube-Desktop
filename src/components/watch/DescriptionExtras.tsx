import { Music2, Play } from "lucide-react";
import { useProxiedImageUrl } from "../../lib/useProxiedImageUrl";
import { useOpenMusicCard, usePlayMusicCard } from "../../lib/usePlayMusicCard";
import { useMusicEnabled } from "../../lib/useMusicContent";
import { useRichTargetHandler } from "../../lib/useRichTargetHandler";
import { getString } from "../../lib/i18n/index";
import type { DescriptionExtras as Extras } from "../../types/video";
import { joinIsolated } from "../../lib/direction";

function SongCard({ song, onOpen, onPlay }: { song: Extras["music"][number]; onOpen: () => void; onPlay: () => void }) {
  const thumbnail = useProxiedImageUrl(song.thumbnailUrl ?? null);
  return (
    <div className="flex min-w-0 items-center gap-1 rounded-xl p-1 transition-colors hover:bg-surface-container-high">
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onOpen();
        }}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-lg p-1 text-start"
      >
        <span className="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-surface-container-high">
          {thumbnail ? <img src={thumbnail} alt="" className="h-full w-full object-cover" /> : <Music2 size={18} />}
        </span>
        <span className="min-w-0">
          <span dir="auto" className="block truncate font-medium text-chrome-neutral-100">{song.title}</span>
          <span className="block truncate text-xs text-chrome-neutral-400">
            {joinIsolated([song.artist, song.album])}
          </span>
        </span>
      </button>
      <button
        type="button"
        aria-label={getString("description_play_song")}
        title={getString("description_play_song")}
        onClick={(event) => {
          event.stopPropagation();
          onPlay();
        }}
        className="grid h-9 w-9 shrink-0 place-items-center rounded-full text-chrome-neutral-300 transition-colors hover:bg-surface-container-highest hover:text-chrome-white"
      >
        <Play size={16} fill="currentColor" />
      </button>
    </div>
  );
}

/** The structured part of an expanded description: headline numbers, credited songs, the creator's links. */
export function DescriptionExtras({ extras }: { extras: Extras }) {
  const playSong = usePlayMusicCard();
  const openSong = useOpenMusicCard();
  const openTarget = useRichTargetHandler();
  // Credited songs play in the music player, which Show Music hides.
  const songs = useMusicEnabled() ? extras.music : [];
  if (extras.factoids.length === 0 && songs.length === 0 && extras.links.length === 0) return null;

  return (
    <div className="mt-4 flex flex-col gap-4 border-t border-chrome-neutral-800 pt-4">
      {extras.factoids.length > 0 && (
        <div className="flex flex-wrap gap-6">
          {extras.factoids.map((factoid) => (
            <div key={`${factoid.label}-${factoid.value}`} className="flex flex-col">
              <span className="text-base font-semibold text-chrome-neutral-100">{factoid.value}</span>
              <span className="text-xs text-chrome-neutral-400">{factoid.label}</span>
            </div>
          ))}
        </div>
      )}

      {songs.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-xs font-semibold uppercase tracking-widest text-chrome-neutral-500">
            {getString("description_music")}
          </span>
          <div className="grid gap-1 sm:grid-cols-2">
            {songs.map((song) => (
              <SongCard key={`${song.title}-${song.artist ?? ""}`} song={song} onOpen={() => void openSong(song)} onPlay={() => void playSong(song)} />
            ))}
          </div>
        </div>
      )}

      {extras.links.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {extras.links.map((link) => (
            <button dir="auto"
              key={link.url}
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                openTarget({ kind: "url", url: link.url });
              }}
              className="rounded-full border border-chrome-neutral-800 px-3 py-1 text-xs font-medium text-chrome-neutral-200 transition-colors hover:bg-surface-container-high"
            >
              {link.title}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
