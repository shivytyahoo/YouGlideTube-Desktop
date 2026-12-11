import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { invokeBackend } from "./api/errors";
import { SETTINGS } from "./settings/schema";
import { useBoolPref } from "./usePreference";

/**
 * The AI Filter: when on, videos the creator disclosed as made with AI are
 * hidden from every feed. List feeds carry no AI signal, so disclosure is
 * proven per video through the backend's cache plus a live `/next` check.
 * Unknown videos always stay visible: only a positive answer hides one.
 *
 * A list the viewer has never seen waits for its first check before it
 * paints, so a proven AI video never flashes on a first visit. The wait is
 * bounded (see AI_FILTER_FIRST_PAINT_TIMEOUT_MS): if the check is still
 * running then, the unproven videos show and any late positive answer
 * removes its video live, as before. A list that only extends one already
 * shown (load-more) never waits: only its new videos are checked, in the
 * background.
 */

export interface AiDisclosureStatus {
  videoId: string;
  isAiDisclosed: boolean;
}

/** Proven answers for `videoIds`; videos whose check failed are absent. */
export async function checkAiDisclosure(videoIds: string[]): Promise<AiDisclosureStatus[]> {
  if (videoIds.length === 0) return [];
  return invokeBackend<AiDisclosureStatus[]>("check_ai_disclosure", { videoIds });
}

/** Drops videos proven AI-disclosed; unknown and non-AI videos stay. */
export function withoutAiDisclosed<T extends { id: string }>(
  items: T[],
  disclosed: ReadonlySet<string>,
): T[] {
  if (disclosed.size === 0) return items;
  return items.filter((item) => !disclosed.has(item.id));
}

const EMPTY_DISCLOSED: ReadonlySet<string> = new Set();

/** Whether the AI Filter toggle is on (default off). */
export function useAiFilterEnabled(): boolean {
  const [enabled] = useBoolPref(SETTINGS.AI_FILTER, false);
  return enabled;
}

/**
 * How long a never-shown list waits for its disclosure check before its
 * unproven videos paint anyway. Long enough for the backend's SQLite cache
 * lookup (tens of milliseconds) to answer, short enough that a cold check
 * still running its live `/next` fetches never stalls the feed: the
 * skeletons already on screen stay up for at most this long past the feed
 * itself loading.
 */
export const AI_FILTER_FIRST_PAINT_TIMEOUT_MS = 1000;

/** The disclosure answers for a list, plus whether its first paint is held. */
export interface AiDisclosureCheck {
  /** Ids proven AI-disclosed so far; empty while the filter is off. */
  disclosed: ReadonlySet<string>;
  /**
   * True while a never-shown list's first check is still outstanding: the
   * caller should keep its skeletons up instead of painting the list.
   * False while the filter is off, while the list is still loading, and
   * once the check has answered or the first-paint timeout has fired.
   */
  pending: boolean;
}

/**
 * The ids among `ids` proven AI-disclosed, plus whether a first paint is
 * being held for them. The check starts as soon as the list is ready: at
 * once for a list the viewer has never seen, so its first paint can wait
 * on it, and after a short delay for videos appended to a list already
 * shown, so a fast scroll past a page spends no `/next` fetches on it.
 * Only ids not checked yet are asked for. A positive answer appears live;
 * anything unproven stays visible.
 *
 * The hold is set in a layout effect so the skeletons stay up through the
 * first paint: a plain effect would paint one frame of the unfiltered list
 * before the hold engaged.
 */
export function useAiDisclosedIds(
  ids: string[],
  ready: boolean,
  options?: { gateFirstPaint?: boolean },
): AiDisclosureCheck {
  const enabled = useAiFilterEnabled();
  const [disclosed, setDisclosed] = useState<ReadonlySet<string>>(EMPTY_DISCLOSED);
  const [pending, setPending] = useState(false);
  const checkedRef = useRef<Set<string>>(new Set());
  const shownRef = useRef<Set<string>>(new Set());
  // Off for callers whose page cannot hold its skeletons up while a check
  // runs: they keep the old background check and live removal instead.
  const gateFirstPaint = options?.gateFirstPaint ?? true;

  useLayoutEffect(() => {
    if (!enabled || !ready) return;
    const unknown = ids.filter((id) => id && !checkedRef.current.has(id));
    if (unknown.length === 0) return;
    unknown.forEach((id) => checkedRef.current.add(id));
    // A list none of whose videos has been shown yet is a first paint: hold
    // it behind the check. A list that extends one already shown (load-more)
    // keeps showing while only its new videos are checked in the background.
    const firstPaint = gateFirstPaint && !ids.some((id) => shownRef.current.has(id));
    let cancelled = false;
    let settled = false;
    const merge = (statuses: AiDisclosureStatus[]) => {
      const found = statuses
        .filter((status) => status.isAiDisclosed)
        .map((status) => status.videoId);
      if (found.length > 0) {
        setDisclosed((current) => new Set([...current, ...found]));
      }
    };
    if (!firstPaint) {
      unknown.forEach((id) => shownRef.current.add(id));
      const timer = setTimeout(() => {
        checkAiDisclosure(unknown)
          .then((statuses) => {
            settled = true;
            if (!cancelled) merge(statuses);
          })
          .catch((error) => {
            settled = true;
            if (!cancelled) console.warn("[ai-filter] disclosure check failed", error);
          });
      }, 400);
      return () => {
        cancelled = true;
        clearTimeout(timer);
        // A round that never ran leaves its ids checkable on a later visit.
        if (!settled) unknown.forEach((id) => checkedRef.current.delete(id));
      };
    }
    setPending(true);
    const openGate = () => {
      if (settled) return;
      settled = true;
      unknown.forEach((id) => shownRef.current.add(id));
      if (!cancelled) setPending(false);
    };
    const timer = setTimeout(openGate, AI_FILTER_FIRST_PAINT_TIMEOUT_MS);
    checkAiDisclosure(unknown)
      .then((statuses) => {
        if (cancelled) return;
        merge(statuses);
        openGate();
      })
      .catch((error) => {
        console.warn("[ai-filter] disclosure check failed", error);
        if (!cancelled) openGate();
      });
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (!settled) {
        unknown.forEach((id) => checkedRef.current.delete(id));
        setPending(false);
      }
    };
  }, [enabled, ready, ids, gateFirstPaint]);

  return useMemo(
    () => ({ disclosed: enabled ? disclosed : EMPTY_DISCLOSED, pending: enabled && pending }),
    [disclosed, enabled, pending],
  );
}

/**
 * `items` with AI-disclosed videos removed while the filter is on, plus
 * whether the list's first paint is being held for its disclosure check.
 * While held, `items` is empty so the caller keeps its skeletons up
 * instead of painting videos the check may still hide; once the check
 * answers or the first-paint timeout fires, the filtered list appears. A
 * positive answer for a video appended later removes it live; anything
 * unproven stays visible.
 */
export function useAiFilteredItems<T extends { id: string }>(
  items: T[],
  ready: boolean,
): { items: T[]; pending: boolean } {
  const ids = useMemo(() => items.map((item) => item.id), [items]);
  const { disclosed, pending } = useAiDisclosedIds(ids, ready);
  const filtered = useMemo(() => withoutAiDisclosed(items, disclosed), [items, disclosed]);
  return useMemo(() => ({ items: pending ? [] : filtered, pending }), [filtered, pending]);
}
