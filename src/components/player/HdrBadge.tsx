import { useEffect, useState } from "react";
import type { StreamVariant } from "../../types/video";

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
 * It renders only for the playing HDR stream on an HDR-capable display, so a
 * video change to SDR, a pause, or a quality switch to SDR hides it on its
 * own. It never intercepts input and sits clear of the control bar.
 */
export function HdrBadge({
  variant,
  playing,
  className,
}: {
  variant?: StreamVariant | null;
  playing: boolean;
  className?: string;
}) {
  const capable = useHdrDisplayCapable();
  if (!playing || !capable || !variant?.isHdr) return null;
  const highFrameRate = (variant.fps ?? 0) >= 59;
  return (
    <div
      aria-label={highFrameRate ? "HDR, 60 frames per second" : "HDR"}
      className={`pointer-events-none absolute z-20 rounded-md bg-chrome-black/60 px-2 py-0.5 text-[11px] font-bold tracking-wide text-chrome-white ring-1 ring-chrome-white/20 backdrop-blur-sm ${className ?? ""}`}
    >
      HDR{highFrameRate ? " • 60fps" : ""}
    </div>
  );
}
