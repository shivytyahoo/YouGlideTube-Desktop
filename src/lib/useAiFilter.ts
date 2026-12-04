import { useEffect, useMemo, useRef, useState } from "react";
import { invokeBackend } from "./api/errors";
import { SETTINGS } from "./settings/schema";
import { useBoolPref } from "./usePreference";

/**
 * The AI Filter: when on, videos the creator disclosed as made with AI are
 * hidden from every feed. List feeds carry no AI signal, so disclosure is
 * proven per video through the backend's cache plus a background `/next`
 * check. Unknown videos always stay visible: only a positive answer hides
 * one, and a check never blocks the list rendering.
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
 * The ids among `ids` proven AI-disclosed. The check runs only once the
 * list has rendered (`ready`), after a short delay so a fast scroll past a
 * page spends no `/next` fetches on it, and only for ids not checked yet.
 * A positive answer appears live; anything unproven stays absent, so its
 * video stays visible.
 */
export function useAiDisclosedIds(ids: string[], ready: boolean): ReadonlySet<string> {
  const enabled = useAiFilterEnabled();
  const [disclosed, setDisclosed] = useState<ReadonlySet<string>>(EMPTY_DISCLOSED);
  const checkedRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!enabled || !ready) return;
    const unknown = ids.filter((id) => id && !checkedRef.current.has(id));
    if (unknown.length === 0) return;
    unknown.forEach((id) => checkedRef.current.add(id));
    let cancelled = false;
    const timer = setTimeout(() => {
      checkAiDisclosure(unknown)
        .then((statuses) => {
          if (cancelled) return;
          const found = statuses
            .filter((status) => status.isAiDisclosed)
            .map((status) => status.videoId);
          if (found.length > 0) {
            setDisclosed((current) => new Set([...current, ...found]));
          }
        })
        .catch((error) => console.warn("[ai-filter] disclosure check failed", error));
    }, 400);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [enabled, ready, ids]);
  return enabled ? disclosed : EMPTY_DISCLOSED;
}

/**
 * `items` with AI-disclosed videos removed while the filter is on. The
 * check runs only once the list has rendered (`ready`), after a short
 * delay so a fast scroll past a page spends no `/next` fetches on it, and
 * only for ids this hook has not checked yet. A positive answer removes
 * the video live; anything unproven stays visible.
 */
export function useAiFilteredItems<T extends { id: string }>(items: T[], ready: boolean): T[] {
  const ids = useMemo(() => items.map((item) => item.id), [items]);
  const disclosed = useAiDisclosedIds(ids, ready);
  return useMemo(() => withoutAiDisclosed(items, disclosed), [items, disclosed]);
}
