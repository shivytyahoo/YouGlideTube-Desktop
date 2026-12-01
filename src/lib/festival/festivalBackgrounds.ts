import type { StringKey } from "../i18n/index";

/**
 * Festival animated backgrounds, ported from the Android app's
 * FestivalBackgrounds.kt: the same ids, element specs and palette hexes, so a
 * choice stored on Android means the same background here. One entry per
 * festival plus NONE; the stored setting holds only the id.
 */

export type FestivalShape =
  | "DIYA"
  | "DOT"
  | "PETAL"
  | "STAR"
  | "HEART"
  | "MOON"
  | "LANTERN"
  | "KITE"
  | "BALLOON"
  | "FLAME"
  | "SNOWFLAKE"
  | "PUMPKIN"
  | "BAT"
  | "EGG"
  | "LEAF"
  | "SHAMROCK"
  | "FLOWER"
  | "FIREWORK";

export type FestivalMotion = "RISE" | "FALL" | "FLOAT" | "BURST";

export interface FestivalElement {
  shape: FestivalShape;
  colors: readonly string[];
  count: number;
  sizeDp: number;
  motion: FestivalMotion;
  durationMs: number;
}

export interface FestivalBackground {
  id: string;
  nameKey: StringKey;
  elements: readonly FestivalElement[];
}

/** The shared festival palette from Android's Color.kt. */
export const FESTIVAL_COLORS = {
  pink: "#EC4899",
  green: "#22C55E",
  red: "#EF4444",
  blue: "#3B82F6",
  purple: "#A855F7",
  orange: "#F97316",
  yellow: "#EAB308",
  teal: "#14B8A6",
  white: "#F8FAFC",
  brown: "#92400E",
} as const;

/** Diya palette from Android's Color.kt; the DIYA shape draws from these, not from the element color. */
export const DIYA_COLORS = {
  bowl: "#C05621",
  bowlRim: "#E85D04",
  flameOuter: "#F59E0B",
  flameInner: "#FDE68A",
  ember: "#FBBF24",
} as const;

const { pink, green, red, blue, purple, orange, yellow, teal, white, brown } = FESTIVAL_COLORS;

export const FESTIVAL_BACKGROUNDS: readonly FestivalBackground[] = [
  { id: "none", nameKey: "animated_background_none", elements: [] },
  {
    id: "diwali",
    nameKey: "festival_diwali",
    elements: [{ shape: "DIYA", colors: [DIYA_COLORS.flameOuter], count: 6, sizeDp: 34, motion: "RISE", durationMs: 11000 }],
  },
  {
    id: "holi",
    nameKey: "festival_holi",
    elements: [
      { shape: "DOT", colors: [pink, green, yellow, blue], count: 26, sizeDp: 9, motion: "FALL", durationMs: 9000 },
      { shape: "FIREWORK", colors: [pink, yellow, teal], count: 3, sizeDp: 60, motion: "BURST", durationMs: 4000 },
    ],
  },
  {
    id: "eid_fitr",
    nameKey: "festival_eid_fitr",
    elements: [
      { shape: "MOON", colors: [yellow], count: 5, sizeDp: 30, motion: "FLOAT", durationMs: 8000 },
      { shape: "STAR", colors: [yellow, white], count: 18, sizeDp: 8, motion: "FLOAT", durationMs: 6000 },
    ],
  },
  {
    id: "eid_adha",
    nameKey: "festival_eid_adha",
    elements: [
      { shape: "LANTERN", colors: [yellow, green], count: 6, sizeDp: 26, motion: "FLOAT", durationMs: 9000 },
      { shape: "MOON", colors: [yellow], count: 4, sizeDp: 26, motion: "FLOAT", durationMs: 8000 },
    ],
  },
  {
    id: "christmas",
    nameKey: "festival_christmas",
    elements: [
      { shape: "SNOWFLAKE", colors: [white], count: 24, sizeDp: 12, motion: "FALL", durationMs: 10000 },
      { shape: "DOT", colors: [red, green, yellow], count: 14, sizeDp: 7, motion: "FLOAT", durationMs: 5000 },
    ],
  },
  {
    id: "new_year",
    nameKey: "festival_new_year",
    elements: [
      { shape: "FIREWORK", colors: [yellow, red, blue, pink], count: 5, sizeDp: 70, motion: "BURST", durationMs: 3500 },
      { shape: "DOT", colors: [yellow, white, pink], count: 20, sizeDp: 7, motion: "FALL", durationMs: 8000 },
    ],
  },
  {
    id: "halloween",
    nameKey: "festival_halloween",
    elements: [
      { shape: "PUMPKIN", colors: [orange], count: 5, sizeDp: 30, motion: "FLOAT", durationMs: 9000 },
      { shape: "BAT", colors: [purple], count: 6, sizeDp: 22, motion: "FLOAT", durationMs: 7000 },
    ],
  },
  {
    id: "navratri",
    nameKey: "festival_navratri",
    elements: [
      { shape: "DIYA", colors: [DIYA_COLORS.flameOuter], count: 5, sizeDp: 30, motion: "RISE", durationMs: 11000 },
      { shape: "DOT", colors: [pink, orange, yellow], count: 18, sizeDp: 8, motion: "FALL", durationMs: 9000 },
    ],
  },
  {
    id: "durga_puja",
    nameKey: "festival_durga_puja",
    elements: [{ shape: "PETAL", colors: [orange, yellow], count: 24, sizeDp: 12, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "ganesh_chaturthi",
    nameKey: "festival_ganesh_chaturthi",
    elements: [
      { shape: "FLOWER", colors: [orange, yellow], count: 10, sizeDp: 22, motion: "FLOAT", durationMs: 8000 },
      { shape: "DIYA", colors: [DIYA_COLORS.flameOuter], count: 4, sizeDp: 28, motion: "RISE", durationMs: 11000 },
    ],
  },
  {
    id: "raksha_bandhan",
    nameKey: "festival_raksha_bandhan",
    elements: [{ shape: "FLOWER", colors: [red, yellow], count: 12, sizeDp: 20, motion: "FLOAT", durationMs: 8000 }],
  },
  {
    id: "janmashtami",
    nameKey: "festival_janmashtami",
    elements: [{ shape: "PETAL", colors: [blue, teal, green], count: 22, sizeDp: 12, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "makar_sankranti",
    nameKey: "festival_makar_sankranti",
    elements: [{ shape: "KITE", colors: [pink, blue, yellow, green], count: 8, sizeDp: 30, motion: "FLOAT", durationMs: 9000 }],
  },
  {
    id: "pongal",
    nameKey: "festival_pongal",
    elements: [{ shape: "FLOWER", colors: [yellow, orange], count: 14, sizeDp: 18, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "baisakhi",
    nameKey: "festival_baisakhi",
    elements: [{ shape: "FLOWER", colors: [yellow, green], count: 16, sizeDp: 18, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "onam",
    nameKey: "festival_onam",
    elements: [{ shape: "FLOWER", colors: [white, yellow, orange], count: 14, sizeDp: 20, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "dussehra",
    nameKey: "festival_dussehra",
    elements: [
      { shape: "FLAME", colors: [orange, red], count: 7, sizeDp: 26, motion: "RISE", durationMs: 6000 },
      { shape: "DOT", colors: [orange, yellow], count: 12, sizeDp: 6, motion: "RISE", durationMs: 7000 },
    ],
  },
  {
    id: "karva_chauth",
    nameKey: "festival_karva_chauth",
    elements: [
      { shape: "MOON", colors: [white], count: 4, sizeDp: 30, motion: "FLOAT", durationMs: 8000 },
      { shape: "STAR", colors: [white, yellow], count: 16, sizeDp: 7, motion: "FLOAT", durationMs: 6000 },
    ],
  },
  {
    id: "guru_nanak_jayanti",
    nameKey: "festival_guru_nanak_jayanti",
    elements: [
      { shape: "DIYA", colors: [DIYA_COLORS.flameOuter], count: 5, sizeDp: 30, motion: "RISE", durationMs: 11000 },
      { shape: "DOT", colors: [yellow, white], count: 12, sizeDp: 7, motion: "FLOAT", durationMs: 6000 },
    ],
  },
  {
    id: "mahashivratri",
    nameKey: "festival_mahashivratri",
    elements: [{ shape: "LEAF", colors: [green, white], count: 18, sizeDp: 13, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "independence_day",
    nameKey: "festival_independence_day",
    elements: [{ shape: "BALLOON", colors: [orange, white, green], count: 8, sizeDp: 28, motion: "RISE", durationMs: 10000 }],
  },
  {
    id: "republic_day",
    nameKey: "festival_republic_day",
    elements: [
      { shape: "BALLOON", colors: [orange, white, green], count: 5, sizeDp: 26, motion: "RISE", durationMs: 10000 },
      { shape: "DOT", colors: [orange, white, green], count: 20, sizeDp: 7, motion: "FALL", durationMs: 8000 },
    ],
  },
  {
    id: "lohri",
    nameKey: "festival_lohri",
    elements: [{ shape: "FLAME", colors: [orange, red, yellow], count: 8, sizeDp: 30, motion: "RISE", durationMs: 5000 }],
  },
  {
    id: "ram_navami",
    nameKey: "festival_ram_navami",
    elements: [{ shape: "FLOWER", colors: [pink, white], count: 14, sizeDp: 18, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "valentines_day",
    nameKey: "festival_valentines_day",
    elements: [{ shape: "HEART", colors: [red, pink], count: 12, sizeDp: 20, motion: "RISE", durationMs: 8000 }],
  },
  {
    id: "easter",
    nameKey: "festival_easter",
    elements: [
      { shape: "EGG", colors: [pink, yellow, blue], count: 8, sizeDp: 24, motion: "FLOAT", durationMs: 8000 },
      { shape: "DOT", colors: [pink, yellow, teal], count: 14, sizeDp: 7, motion: "FLOAT", durationMs: 6000 },
    ],
  },
  {
    id: "thanksgiving",
    nameKey: "festival_thanksgiving",
    elements: [{ shape: "LEAF", colors: [orange, brown, yellow], count: 20, sizeDp: 13, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "st_patricks_day",
    nameKey: "festival_st_patricks_day",
    elements: [{ shape: "SHAMROCK", colors: [green, yellow], count: 12, sizeDp: 22, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "chinese_new_year",
    nameKey: "festival_chinese_new_year",
    elements: [{ shape: "LANTERN", colors: [red, yellow], count: 7, sizeDp: 28, motion: "FLOAT", durationMs: 9000 }],
  },
  {
    id: "earth_day",
    nameKey: "festival_earth_day",
    elements: [
      { shape: "LEAF", colors: [green, teal], count: 16, sizeDp: 13, motion: "FALL", durationMs: 9000 },
      { shape: "DOT", colors: [green, blue], count: 12, sizeDp: 7, motion: "FLOAT", durationMs: 6000 },
    ],
  },
];

export const FESTIVAL_BACKGROUND_IDS: readonly string[] = FESTIVAL_BACKGROUNDS.map((background) => background.id);

export const FESTIVAL_BACKGROUND_NONE: FestivalBackground = FESTIVAL_BACKGROUNDS[0]!;

/** Unknown ids fall back to NONE, as on Android. */
export function festivalBackgroundById(id: string | null | undefined): FestivalBackground {
  return FESTIVAL_BACKGROUNDS.find((background) => background.id === id) ?? FESTIVAL_BACKGROUND_NONE;
}

/**
 * A deterministic 0..1 value from a particle index, stable across renders —
 * the same hash Android's renderer uses, so placement matches it.
 */
export function festivalHash(index: number, salt: number): number {
  const value = (index * 2654435761 + salt * 40503) % 1000;
  return (value < 0 ? value + 1000 : value) / 1000;
}
