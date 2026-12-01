import { useBatterySaver } from "../../lib/useBatterySaver";
import "./AmbientCircles.css";

/**
 * The drifting circles behind every screen, as on Android: six small, faint,
 * solid circles in the theme's primary and secondary, drifting on slow sine
 * legs of 7.5–9.5 s. The radii are tens of pixels and the alphas around 0.04,
 * so the layer stays a quiet texture behind the content instead of loud
 * gradient blobs.
 *
 * This theme system has no tertiary token, so the two tertiary slots mix
 * primary and secondary half and half. The layer paints in the positioned
 * layer above the shell's opaque background — the shell has to paint its
 * background or the glass chain has nothing to frost over — so at 0.04 alpha
 * it tints what sits under it by a few percent rather than sitting strictly
 * behind it; that is invisible in practice and the only placement the shell
 * allows.
 *
 * Battery saver removes the layer entirely, as on Android. Reduced motion
 * and a covering full-screen surface freeze it in a mid-drift pose instead.
 */

interface AmbientCircleSpec {
  id: string;
  /** Base position, as a fraction of the layer. */
  x: number;
  y: number;
  /** Drift amplitude, in viewport units — the layer fills the window. */
  driftX: string;
  driftY: string;
  radius: number;
  durationMs: number;
  color: string;
  alpha: number;
}

const PRIMARY = "var(--color-primary)";
const SECONDARY = "var(--color-secondary)";
const TERTIARY = `color-mix(in srgb, ${PRIMARY} 50%, ${SECONDARY})`;

const CIRCLES: readonly AmbientCircleSpec[] = [
  { id: "drift-1", x: 0.2, y: 0.225, driftX: "5vw", driftY: "2.5vh", radius: 133, durationMs: 8000, color: PRIMARY, alpha: 0.05 },
  { id: "drift-2", x: 0.85, y: 0.185, driftX: "3vw", driftY: "3.5vh", radius: 93, durationMs: 9000, color: TERTIARY, alpha: 0.035 },
  { id: "drift-3", x: 0.715, y: 0.44, driftX: "3.5vw", driftY: "4vh", radius: 67, durationMs: 7500, color: TERTIARY, alpha: 0.04 },
  { id: "drift-4", x: 0.815, y: 0.785, driftX: "3.5vw", driftY: "3.5vh", radius: 107, durationMs: 9500, color: SECONDARY, alpha: 0.035 },
  { id: "drift-5", x: 0.24, y: 0.765, driftX: "4vw", driftY: "3.5vh", radius: 60, durationMs: 8200, color: PRIMARY, alpha: 0.04 },
  { id: "drift-6", x: 0.525, y: 0.895, driftX: "2.5vw", driftY: "2.5vh", radius: 73, durationMs: 8800, color: SECONDARY, alpha: 0.04 },
];

function circleBackground(color: string, alpha: number): string {
  return `color-mix(in srgb, ${color} ${Math.round(alpha * 100)}%, transparent)`;
}

export function AmbientCircles({ animated = true }: { animated?: boolean }) {
  const batterySaver = useBatterySaver();
  // Battery saver: no decorative layer at all — not even a frozen pose.
  if (batterySaver) return null;
  const reducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const drifting = animated && !reducedMotion;

  return (
    <div
      aria-hidden
      data-testid="ambient-circles"
      className={`ambient-circles pointer-events-none absolute inset-0 overflow-hidden${drifting ? "" : " ambient-circles--frozen"}`}
    >
      {CIRCLES.map((circle) => (
        <span
          key={circle.id}
          data-testid={`ambient-circle-${circle.id}`}
          className="ambient-circle"
          style={{
            left: `${circle.x * 100}%`,
            top: `${circle.y * 100}%`,
            width: circle.radius * 2,
            height: circle.radius * 2,
            marginLeft: -circle.radius,
            marginTop: -circle.radius,
            background: circleBackground(circle.color, circle.alpha),
            ["--drift-x" as string]: circle.driftX,
            ["--drift-y" as string]: circle.driftY,
            ["--drift-duration" as string]: `${circle.durationMs}ms`,
          }}
        />
      ))}
    </div>
  );
}
