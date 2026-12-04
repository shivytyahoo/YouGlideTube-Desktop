import { useEffect, useState } from "react";
import type { StreamVariant } from "../../types/video";

/** How long the badge stays fully visible once an HDR stream starts. */
const HDR_BADGE_VISIBLE_MS = 4000;
/** How long the badge takes to fade out once its time is up. */
const HDR_BADGE_FADE_MS = 500;

/**
 * Whether the display can show HDR, from the webview's own media query.
 * Chromium reports an HDR-capable display here; an SDR display never
 * matches, so the badge stays hidden on it. Re-checked when the display
 * changes, e.g. the window moves to another monitor.
 */
export function useHdrDisplayCapable(): boolean {
  const [capable, setCapable] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(dynamic-range: high)").matches,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const query = window.matchMedia("(dynamic-range: high)");
    const update = () => setCapable(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return capable;
}

/**
 * The HDR badge: "HDR", plus "60fps" when the playing stream runs at 60fps.
 * It appears once, briefly, when an HDR stream starts playing on an
 * HDR-capable display — it never sits on the video for the whole watch. A
 * switch to a different HDR stream shows it again briefly; a switch to SDR,
 * a pause, or turning the badge off in Settings hides it at once. It never
 * intercepts input and sits clear of the control bar.
 */
export function HdrBadge({
  variant,
  playing,
  enabled = true,
  className,
}: {
  variant?: StreamVariant | null;
  playing: boolean;
  /** The Settings → Player "Show HDR badge" toggle. Default on. */
  enabled?: boolean;
  className?: string;
}) {
  const capable = useHdrDisplayCapable();
  const eligible = enabled && playing && capable && !!variant?.isHdr;
  const variantId = variant?.id;
  const [phase, setPhase] = useState<"hidden" | "shown" | "fading">("hidden");

  useEffect(() => {
    if (!eligible) {
      setPhase("hidden");
      return;
    }
    setPhase("shown");
    const hideTimer = window.setTimeout(() => setPhase("fading"), HDR_BADGE_VISIBLE_MS);
    return () => window.clearTimeout(hideTimer);
  }, [eligible, variantId]);

  useEffect(() => {
    if (phase !== "fading") return;
    const unmountTimer = window.setTimeout(() => setPhase("hidden"), HDR_BADGE_FADE_MS);
    return () => window.clearTimeout(unmountTimer);
  }, [phase]);

  if (phase === "hidden") return null;
  const highFrameRate = (variant?.fps ?? 0) >= 59;
  return (
    <div
      aria-label={highFrameRate ? "HDR, 60 frames per second" : "HDR"}
      className={`pointer-events-none absolute z-20 rounded-md bg-chrome-black/60 px-2 py-0.5 text-[11px] font-bold tracking-wide text-chrome-white ring-1 ring-chrome-white/20 backdrop-blur-sm transition-opacity duration-500 ${phase === "fading" ? "opacity-0" : "opacity-100"} ${className ?? ""}`}
    >
      HDR{highFrameRate ? " • 60fps" : ""}
    </div>
  );
}
