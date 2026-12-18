import { useCallback, useEffect, useRef, useState } from "react";
import {
  NO_HOME_CHIPS,
  getHomeChipFeed,
  getHomeChips,
  onHomeFeedChanged,
  type HomeCard,
  type HomeChips,
  type HomeMix,
} from "./api/homeFeed";
import type { VideoSummary } from "../types/video";
import { useUiStore } from "../store/useUiStore";

export const ALL_CHIP = "all";
export const NEW_TO_YOU_CHIP = "new";
export const RECENT_CHIP = "recent";
export const MIXES_CHIP = "mixes";
export const LIVE_CHIP = "live";
export const WATCHED_CHIP = "watched";
/**
 * Discover is a navigation chip, not a feed chip: it opens Explore rather
 * than filtering Home. Android shows it for guests; signed-in users get it
 * only if they opt in, which desktop has no setting for yet.
 */
export const DISCOVER_CHIP = "discover";

/** A server home-feed chip, by label: the backend browses the feed with the chip's params. */
export const serverChipKey = (label: string) => `server:${label}`;

/** The backend's shortest mix, which a hidden video can take a mix below. */
const MIX_MIN_VIDEOS = 5;

/** Mixes come from a backend cache that doesn't hear about what was hidden since. */
export function visibleHomeMixes(mixes: HomeMix[], isHidden: (video: VideoSummary) => boolean): HomeMix[] {
  return mixes.flatMap((mix) => {
    if (isHidden(mix.seed)) return [];
    const videos = mix.videos.filter((video) => !isHidden(video));
    return videos.length >= MIX_MIN_VIDEOS ? [{ ...mix, videos }] : [];
  });
}

export type ChipFeedState =
  | { status: "loading" }
  | { status: "ready"; cards: HomeCard[]; mixes: HomeMix[] }
  | { status: "failed" };

/** The order chips appear in, which never changes. Chips with nothing to show stay out, unless chosen. */
export function visibleChipKeys(chips: HomeChips, selected: string, signedIn = false): string[] {
  const empty = new Set(chips.empty);
  const offered = (key: string, available = true) => key === selected || (available && !empty.has(key));
  const server = chips.serverChips
    .filter((chip) => chip.label.trim().toLowerCase() !== "all")
    .map((chip) => serverChipKey(chip.label))
    .filter((key) => offered(key));
  // Signed in, Home is the server feed only: All and the server's topic
  // chips. The locally built chips are guest-only, even if one was chosen
  // before signing in.
  if (signedIn) return [ALL_CHIP, ...server.filter((key) => key !== selected || server.includes(key))];
  return [
    ALL_CHIP,
    ...server,
    ...[NEW_TO_YOU_CHIP, RECENT_CHIP].filter((key) => offered(key)),
    ...(offered(MIXES_CHIP, chips.hasMixes) ? [MIXES_CHIP] : []),
    ...(offered(LIVE_CHIP) ? [LIVE_CHIP] : []),
    ...(offered(WATCHED_CHIP, chips.hasWatched) ? [WATCHED_CHIP] : []),
  ];
}

/** The chip to show again: the one chosen before, unless it has left the chips. */
export function chipToRestore(remembered: string, chips: HomeChips, signedIn = false): string {
  return visibleChipKeys(chips, ALL_CHIP, signedIn).includes(remembered) ? remembered : ALL_CHIP;
}

// The chosen chip outlives the page, as Home itself does, so coming back finds it still chosen.
let rememberedChip = ALL_CHIP;

// The top-bar refresh remounts the page, which destroys this hook: a ref
// cannot tell a refresh-remount from a plain visit. This module-level nonce
// survives the remount, so a mount right after a refresh reloads the chosen
// chip from the server instead of serving its cached feed.
let lastRefreshNonceSeen = 0;

/** Home's chips: the chosen one and its videos. */
export function useHomeChips(enabled: boolean, signedIn: boolean | null = null) {
  const [chips, setChips] = useState<HomeChips>(NO_HOME_CHIPS);
  const [selected, setSelected] = useState(rememberedChip);
  const [feed, setFeed] = useState<ChipFeedState | null>(null);
  // Bumps when a refresh of a shown chip list fails and the old list stays.
  const [refreshFailedAt, setRefreshFailedAt] = useState(0);
  const requestRef = useRef(0);
  const signedInRef = useRef(signedIn);
  signedInRef.current = signedIn;

  const load = useCallback(async (key: string, refresh: boolean) => {
    const request = ++requestRef.current;
    if (key === ALL_CHIP) {
      setFeed(null);
      return;
    }
    let hadReady = false;
    setFeed((current) => {
      hadReady = refresh && current?.status === "ready";
      return hadReady ? current : { status: "loading" };
    });
    try {
      const result = await getHomeChipFeed(key, refresh);
      if (request !== requestRef.current) return;
      if (result.failed && hadReady) {
        // A failed refresh keeps the list on screen; the page toasts.
        setRefreshFailedAt(Date.now());
        return;
      }
      setFeed(result.failed ? { status: "failed" } : { status: "ready", cards: result.cards, mixes: result.mixes });
    } catch (error) {
      console.error("Home chip failed to load", error);
      if (request !== requestRef.current) return;
      if (hadReady) setRefreshFailedAt(Date.now());
      else setFeed({ status: "failed" });
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    // A refresh-remount reloads the chosen chip like its own reload button;
    // a plain visit opens the cached chip feed. Read once here: the remount
    // destroys this hook, so a subscription would never see the change.
    const refreshNonce = useUiStore.getState().pageRefreshNonce;
    const isRefreshRemount = refreshNonce !== lastRefreshNonceSeen;
    lastRefreshNonceSeen = refreshNonce;
    void getHomeChips()
      .then((next) => {
        if (disposed) return;
        // A settled feed may already have brought newer server chips; keep those.
        setChips((current) => (current.serverChips.length > 0 ? { ...next, serverChips: current.serverChips } : next));
        const key = chipToRestore(rememberedChip, next, signedInRef.current === true);
        rememberedChip = key;
        setSelected(key);
        void load(key, isRefreshRemount);
      })
      .catch((error) => console.error("Home chips failed to load", error));
    return () => {
      disposed = true;
    };
  }, [enabled, load]);

  // The server chips arrive with the first feed page, after the chips
  // above were fetched: refresh the row when a feed settles, and fall
  // back to All when the chosen chip has left the row.
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let stop: (() => void) | undefined;
    void onHomeFeedChanged((snapshot) => {
      if (disposed || snapshot.loading) return;
      void getHomeChips()
        .then((next) => {
          if (disposed) return;
          setChips(next);
          const key = chipToRestore(rememberedChip, next, signedInRef.current === true);
          if (key === rememberedChip) return;
          rememberedChip = key;
          setSelected(key);
          void load(key, false);
        })
        .catch((error) => console.error("Home chips failed to load", error));
    }).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }, [enabled, load]);

  // Sign-in, sign-out and account switches change which chips exist:
  // refetch the row and fall back to All when the chosen chip is gone
  // (a guest chip chosen before signing in, above all).
  const prevSignedInRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (!enabled || signedIn === null) return;
    if (prevSignedInRef.current === signedIn) return;
    const first = prevSignedInRef.current === null;
    prevSignedInRef.current = signedIn;
    if (first && signedIn === false) return;
    let disposed = false;
    void getHomeChips()
      .then((next) => {
        if (disposed) return;
        setChips(next);
        const key = chipToRestore(rememberedChip, next, signedIn);
        rememberedChip = key;
        setSelected(key);
        void load(key, true);
      })
      .catch((error) => console.error("Home chips failed to load", error));
    return () => {
      disposed = true;
    };
  }, [enabled, signedIn, load]);

  const select = useCallback(
    (key: string) => {
      rememberedChip = key;
      setSelected(key);
      void load(key, false);
    },
    [load],
  );

  const reload = useCallback(() => {
    void load(rememberedChip, true);
  }, [load]);

  return { chips, selected, feed, select, reload, refreshFailedAt };
}
