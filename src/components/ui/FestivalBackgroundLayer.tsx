import { useId } from "react";

import { useBatterySaver } from "../../lib/useBatterySaver";
import {
  DIYA_COLORS,
  FESTIVAL_COLORS,
  festivalBackgroundById,
  festivalHash,
  type FestivalBackground,
  type FestivalElement,
  type FestivalShape,
} from "../../lib/festival/festivalBackgrounds";
import "./FestivalBackgroundLayer.css";

/**
 * Festival animated backgrounds over the Morphe circles, as on Android:
 * the chosen festival's elements drift over the circles, each placed by a
 * hash of its index (stable across renders) and moved by CSS clocks whose
 * durations come from the spec. Diwali renders Android's dedicated diya
 * layer instead of the generic spec: six lamps with their own widths,
 * rise offsets and sway phases, flickering flames with a glow, and eight
 * embers rising faster between them.
 *
 * Battery saver removes the layer entirely, as on Android. Reduced motion
 * and a covering full-screen surface freeze it in a mid-motion pose instead.
 */

// Android's FestivalShape declaration order; the hash salts on the ordinal.
const SHAPE_ORDER: readonly FestivalShape[] = [
  "DIYA",
  "DOT",
  "PETAL",
  "STAR",
  "HEART",
  "MOON",
  "LANTERN",
  "KITE",
  "BALLOON",
  "FLAME",
  "SNOWFLAKE",
  "PUMPKIN",
  "BAT",
  "EGG",
  "LEAF",
  "SHAMROCK",
  "FLOWER",
  "FIREWORK",
];

/** The three firework centres Android bursts from, as fractions of the layer. */
const BURST_CENTERS: readonly { x: number; y: number }[] = [
  { x: 0.25, y: 0.3 },
  { x: 0.7, y: 0.22 },
  { x: 0.5, y: 0.45 },
];

const SWAY_MS = 4000;
const TWINKLE_MS = 1200;
const BOB_MS = 12000;

/** Android's dedicated Diwali layer (DiwaliDiyasBackground.kt): the six lamps'
 * own widths, rise offsets and sway phases, and the eight embers' positions. */
const DIWALI_LAMPS: readonly { x: number; riseOffset: number; sizeDp: number; phase: number }[] = [
  { x: 0.12, riseOffset: 0.0, sizeDp: 34, phase: 0.0 },
  { x: 0.32, riseOffset: 0.17, sizeDp: 28, phase: 0.13 },
  { x: 0.48, riseOffset: 0.34, sizeDp: 40, phase: 0.29 },
  { x: 0.66, riseOffset: 0.5, sizeDp: 30, phase: 0.47 },
  { x: 0.82, riseOffset: 0.67, sizeDp: 36, phase: 0.61 },
  { x: 0.92, riseOffset: 0.84, sizeDp: 26, phase: 0.83 },
];

const DIWALI_EMBERS: readonly { x: number; offset: number; radiusDp: number }[] = [
  { x: 0.08, offset: 0.0, radiusDp: 2.5 },
  { x: 0.22, offset: 0.31, radiusDp: 2.0 },
  { x: 0.38, offset: 0.58, radiusDp: 3.0 },
  { x: 0.55, offset: 0.14, radiusDp: 2.0 },
  { x: 0.7, offset: 0.76, radiusDp: 2.5 },
  { x: 0.86, offset: 0.42, radiusDp: 3.0 },
  { x: 0.95, offset: 0.88, radiusDp: 2.0 },
  { x: 0.47, offset: 0.93, radiusDp: 2.5 },
];

const DIWALI_RISE_MS = 11000;
const DIWALI_EMBER_MS = 6500;

export function FestivalBackgroundLayer({
  backgroundId,
  animated = true,
}: {
  backgroundId: string;
  animated?: boolean;
}) {
  const batterySaver = useBatterySaver();
  if (batterySaver) return null;
  const background = festivalBackgroundById(backgroundId);
  if (background.id === "none" || background.elements.length === 0) return null;
  return <FestivalBackgroundLayerInner background={background} animated={animated} />;
}

function FestivalBackgroundLayerInner({
  background,
  animated,
}: {
  background: FestivalBackground;
  animated: boolean;
}) {
  const reducedMotion =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const animating = animated && !reducedMotion;

  return (
    <div
      aria-hidden
      data-testid="festival-background"
      className={`festival-background pointer-events-none absolute inset-0 overflow-hidden${animating ? "" : " festival-background--frozen"}`}
    >
      {background.id === "diwali" ? (
        <>
          {DIWALI_LAMPS.map((lamp) => (
            <DiwaliLamp key={lamp.x} {...lamp} />
          ))}
          {DIWALI_EMBERS.map((ember) => (
            <DiwaliEmber key={ember.x} {...ember} />
          ))}
        </>
      ) : (
        background.elements.flatMap((element) =>
          Array.from({ length: element.count }, (_, index) => (
            <FestivalParticle
              key={`${element.shape}-${index}`}
              element={element}
              index={index}
              color={element.colors[index % element.colors.length]!}
            />
          )),
        )
      )}
    </div>
  );
}

/** One lamp of Android's dedicated Diwali layer: its own width and rise offset,
 * the sway phase shifting its sine, the flame flickering with a glow. */
function DiwaliLamp({
  x,
  riseOffset,
  sizeDp,
  phase,
}: {
  x: number;
  riseOffset: number;
  sizeDp: number;
  phase: number;
}) {
  return (
    <span
      className="festival-particle festival-particle--rise festival-particle--diya"
      data-shape="diya"
      style={{
        left: `${x * 100}%`,
        top: 0,
        marginLeft: -sizeDp / 2,
        animationDuration: `${DIWALI_RISE_MS}ms`,
        animationDelay: `${-riseOffset * DIWALI_RISE_MS}ms`,
      }}
    >
      <span
        className="festival-particle__sway"
        style={{
          animationDuration: `${SWAY_MS}ms`,
          animationDelay: `${-phase * SWAY_MS}ms`,
        }}
      >
        <FestivalShapeSvg shape="DIYA" color={DIYA_COLORS.flameOuter} size={sizeDp} glow flameFlicker />
      </span>
    </span>
  );
}

/** One ember of Android's dedicated Diwali layer: a small glowing dot rising
 * faster than the lamps and fading as it climbs. */
function DiwaliEmber({
  x,
  offset,
  radiusDp,
}: {
  x: number;
  offset: number;
  radiusDp: number;
}) {
  return (
    <span
      className="festival-particle festival-particle--rise festival-particle--ember"
      data-shape="ember"
      style={{
        left: `${x * 100}%`,
        top: 0,
        marginLeft: -radiusDp,
        animationDuration: `${DIWALI_EMBER_MS}ms`,
        animationDelay: `${-offset * DIWALI_EMBER_MS}ms`,
      }}
    >
      <span
        className="festival-ember-dot"
        style={{ width: radiusDp * 2, height: radiusDp * 2, background: DIYA_COLORS.ember }}
      />
    </span>
  );
}

function FestivalParticle({
  element,
  index,
  color,
}: {
  element: FestivalElement;
  index: number;
  color: string;
}) {
  const seed = festivalHash(index, SHAPE_ORDER.indexOf(element.shape));
  const size = element.sizeDp;
  const duration = element.durationMs;

  if (element.motion === "BURST") {
    const center = BURST_CENTERS[index % BURST_CENTERS.length]!;
    return (
      <span
        className="festival-particle festival-particle--burst"
        data-shape="firework"
        style={{ left: `${center.x * 100}%`, top: `${center.y * 100}%` }}
      >
        {Array.from({ length: 10 }, (_, dot) => (
          <span
            key={dot}
            className="festival-burst-dot"
            style={{
              width: size * 0.1 + 2,
              height: size * 0.1 + 2,
              background: color,
              ["--burst-angle" as string]: `${dot * 36}deg`,
              ["--burst-radius" as string]: `${size}px`,
              animationDuration: `${duration}ms`,
              animationDelay: `${-seed * duration}ms`,
            }}
          />
        ))}
        <span
          className="festival-burst-core"
          style={{
            width: size * 0.12,
            height: size * 0.12,
            background: color,
            animationDuration: `${duration}ms`,
            animationDelay: `${-seed * duration}ms`,
          }}
        />
      </span>
    );
  }

  const journey =
    element.motion === "RISE"
      ? "festival-particle--rise"
      : element.motion === "FALL"
        ? "festival-particle--fall"
        : "festival-particle--float";
  const journeyDuration = element.motion === "FLOAT" ? undefined : duration;
  return (
    <span
      className={`festival-particle ${journey}`}
      data-shape={element.shape.toLowerCase()}
      style={{
        left: `${(seed * 0.9 + 0.05) * 100}%`,
        ...(element.motion === "FLOAT"
          ? { top: `${(seed * 0.7 + 0.1) * 100}%` }
          : { top: 0 }),
        ...(journeyDuration !== undefined
          ? {
              animationDuration: `${journeyDuration}ms`,
              animationDelay: `${-seed * journeyDuration}ms`,
            }
          : {}),
      }}
    >
      <span
        className="festival-particle__sway"
        style={{
          animationDuration: `${SWAY_MS}ms`,
          animationDelay: `${-seed * SWAY_MS}ms`,
        }}
      >
        <span
          className={
            element.motion === "FLOAT" ? "festival-particle__bob" : "festival-particle__twinkle"
          }
          style={
            element.motion === "FLOAT"
              ? { animationDuration: `${BOB_MS / 2}ms` }
              : {
                  animationDuration: `${TWINKLE_MS}ms`,
                  animationDelay: `${-seed * TWINKLE_MS}ms`,
                }
          }
        >
          {element.motion === "FLOAT" ? (
            <span
              className="festival-particle__twinkle"
              style={{
                animationDuration: `${TWINKLE_MS}ms`,
                animationDelay: `${-seed * TWINKLE_MS}ms`,
              }}
            >
              <FestivalShapeSvg shape={element.shape} color={color} size={size} />
            </span>
          ) : (
            <FestivalShapeSvg shape={element.shape} color={color} size={size} />
          )}
        </span>
      </span>
    </span>
  );
}

/**
 * One festival shape as a small inline SVG, drawn from the same paths Android's
 * Canvas renderer uses (a crescent moon is a masked circle instead of two arcs;
 * the pumpkin's smile is a quadratic instead of an arc). Lines keep a fixed
 * 2px stroke at any size, as on Android.
 */
function FestivalShapeSvg({
  shape,
  color,
  size,
  glow = false,
  flameFlicker = false,
}: {
  shape: FestivalShape;
  color: string;
  size: number;
  /** Diwali's dedicated lamps only: the radial glow behind the flame. */
  glow?: boolean;
  /** Diwali's dedicated lamps only: the flame flickers instead of twinkling. */
  flameFlicker?: boolean;
}) {
  const maskId = useId();
  const glowId = useId();
  const stroke = { stroke: color, strokeWidth: 2, vectorEffect: "non-scaling-stroke" as const };
  return (
    <svg
      className="festival-shape"
      width={size}
      height={size}
      viewBox="0 0 100 100"
      aria-hidden
    >
      {shape === "DOT" && <circle cx="50" cy="50" r="50" fill={color} />}
      {shape === "PETAL" && (
        <ellipse cx="50" cy="50" rx="20" ry="50" fill={color} transform="rotate(30 50 50)" />
      )}
      {shape === "LEAF" && (
        <>
          <ellipse cx="50" cy="50" rx="25" ry="50" fill={color} transform="rotate(45 50 50)" />
          <line x1="50" y1="50" x2="50" y2="100" {...stroke} />
        </>
      )}
      {shape === "STAR" && (
        <path
          d="M50 0 L59.9 40.1 L100 50 L59.9 59.9 L50 100 L40.1 59.9 L0 50 L40.1 40.1 Z"
          fill={color}
        />
      )}
      {shape === "HEART" && (
        <path d="M50 95 C-10 50 20 0 50 32.5 C80 0 110 50 50 95 Z" fill={color} />
      )}
      {shape === "MOON" && (
        <>
          <mask id={maskId}>
            <rect width="100" height="100" fill="white" />
            <circle cx="66" cy="38" r="44" fill="black" />
          </mask>
          <circle cx="50" cy="50" r="50" fill={color} mask={`url(#${maskId})`} />
        </>
      )}
      {shape === "LANTERN" && (
        <>
          <rect x="22.5" y="10" width="55" height="80" rx="18" fill={color} />
          <line x1="22.5" y1="38" x2="77.5" y2="38" stroke={FESTIVAL_COLORS.yellow} strokeWidth={2} vectorEffect="non-scaling-stroke" />
          <line x1="22.5" y1="62" x2="77.5" y2="62" stroke={FESTIVAL_COLORS.yellow} strokeWidth={2} vectorEffect="non-scaling-stroke" />
          <line x1="50" y1="90" x2="50" y2="100" stroke={FESTIVAL_COLORS.yellow} strokeWidth={2} vectorEffect="non-scaling-stroke" />
        </>
      )}
      {shape === "KITE" && (
        <>
          <path d="M50 0 L85 50 L50 100 L15 50 Z" fill={color} />
          <line x1="50" y1="100" x2="65" y2="130" stroke={color} strokeWidth={2} vectorEffect="non-scaling-stroke" opacity={0.7} />
        </>
      )}
      {shape === "BALLOON" && (
        <>
          <circle cx="50" cy="40" r="42" fill={color} />
          <path d="M41 78 L59 78 L50 92 Z" fill={color} />
          <line x1="50" y1="92" x2="50" y2="130" {...stroke} opacity={0.6} />
        </>
      )}
      {shape === "FLAME" && (
        <>
          <path d="M50 0 C82 40 78 78 50 82 C22 78 18 40 50 0 Z" fill={color} />
          <circle cx="50" cy="62" r="14" fill={DIYA_COLORS.flameInner} />
        </>
      )}
      {shape === "SNOWFLAKE" && (
        <>
          <line x1="0" y1="50" x2="100" y2="50" {...stroke} />
          <line x1="25" y1="6.7" x2="75" y2="93.3" {...stroke} />
          <line x1="75" y1="6.7" x2="25" y2="93.3" {...stroke} />
        </>
      )}
      {shape === "PUMPKIN" && (
        <>
          <circle cx="50" cy="50" r="42" fill={color} />
          <line x1="50" y1="10" x2="56" y2="-2" stroke={FESTIVAL_COLORS.green} strokeWidth={2} vectorEffect="non-scaling-stroke" />
          <circle cx="35.3" cy="43.7" r="5.9" fill="black" opacity={0.55} />
          <circle cx="64.7" cy="43.7" r="5.9" fill="black" opacity={0.55} />
          <path d="M36 52 Q50 70 64 52" fill="none" stroke="black" strokeWidth={2} vectorEffect="non-scaling-stroke" opacity={0.55} />
        </>
      )}
      {shape === "BAT" && (
        <path
          d="M0 50 Q25 15 50 42.5 Q75 15 100 50 Q75 75 50 62.5 Q25 75 0 50 Z"
          fill={color}
        />
      )}
      {shape === "EGG" && <ellipse cx="50" cy="50" rx="35" ry="50" fill={color} />}
      {shape === "SHAMROCK" && (
        <>
          <circle cx="50" cy="30.2" r="22" fill={color} />
          <circle cx="30.2" cy="56.6" r="22" fill={color} />
          <circle cx="69.8" cy="56.6" r="22" fill={color} />
          <line x1="50" y1="61" x2="56.6" y2="85.2" {...stroke} />
        </>
      )}
      {shape === "FLOWER" && (
        <>
          <circle cx="50" cy="20" r="28" fill={color} />
          <circle cx="78.5" cy="40.7" r="28" fill={color} />
          <circle cx="67.6" cy="74.3" r="28" fill={color} />
          <circle cx="32.4" cy="74.3" r="28" fill={color} />
          <circle cx="21.5" cy="40.7" r="28" fill={color} />
          <circle cx="50" cy="50" r="16" fill={FESTIVAL_COLORS.yellow} />
        </>
      )}
      {shape === "DIYA" && (
        <>
          {glow && (
            <>
              <defs>
                <radialGradient id={glowId}>
                  <stop offset="0%" stopColor={DIYA_COLORS.flameOuter} stopOpacity={0.16} />
                  <stop offset="100%" stopColor={DIYA_COLORS.flameOuter} stopOpacity={0} />
                </radialGradient>
              </defs>
              <circle cx="50" cy="32" r="160" fill={`url(#${glowId})`} />
            </>
          )}
          <g className={flameFlicker ? "festival-diya-flame" : undefined}>
            <path d="M50 15 C66 35 63 52 50 55 C37 52 34 35 50 15 Z" fill={DIYA_COLORS.flameOuter} />
            <path d="M50 30 C58 40 56 50 50 52 C44 50 42 40 50 30 Z" fill={DIYA_COLORS.flameInner} />
          </g>
          <path d="M10 60 A40 20 0 0 0 90 60 Z" fill={DIYA_COLORS.bowl} />
          <ellipse cx="50" cy="58" rx="40" ry="4" fill={DIYA_COLORS.bowlRim} />
        </>
      )}
      {shape === "FIREWORK" && <circle cx="50" cy="50" r="50" fill={color} />}
    </svg>
  );
}
