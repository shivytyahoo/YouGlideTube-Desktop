import { describe, expect, it } from "vitest";

import {
  FESTIVAL_BACKGROUNDS,
  FESTIVAL_BACKGROUND_IDS,
  festivalBackgroundById,
  type FestivalBackground,
} from "./festivalBackgrounds";

/**
 * The full Android spec, copied from FestivalBackgrounds.kt + Color.kt:
 * every entry's shapes, palette hexes, counts, sizes, motions and durations.
 * A drift here is a visible difference from the Android app.
 */
const EXPECTED: readonly {
  id: string;
  elements: readonly {
    shape: FestivalBackground["elements"][number]["shape"];
    colors: readonly string[];
    count: number;
    sizeDp: number;
    motion: FestivalBackground["elements"][number]["motion"];
    durationMs: number;
  }[];
}[] = [
  { id: "none", elements: [] },
  {
    id: "diwali",
    elements: [{ shape: "DIYA", colors: ["#F59E0B"], count: 6, sizeDp: 34, motion: "RISE", durationMs: 11000 }],
  },
  {
    id: "holi",
    elements: [
      { shape: "DOT", colors: ["#EC4899", "#22C55E", "#EAB308", "#3B82F6"], count: 26, sizeDp: 9, motion: "FALL", durationMs: 9000 },
      { shape: "FIREWORK", colors: ["#EC4899", "#EAB308", "#14B8A6"], count: 3, sizeDp: 60, motion: "BURST", durationMs: 4000 },
    ],
  },
  {
    id: "eid_fitr",
    elements: [
      { shape: "MOON", colors: ["#EAB308"], count: 5, sizeDp: 30, motion: "FLOAT", durationMs: 8000 },
      { shape: "STAR", colors: ["#EAB308", "#F8FAFC"], count: 18, sizeDp: 8, motion: "FLOAT", durationMs: 6000 },
    ],
  },
  {
    id: "eid_adha",
    elements: [
      { shape: "LANTERN", colors: ["#EAB308", "#22C55E"], count: 6, sizeDp: 26, motion: "FLOAT", durationMs: 9000 },
      { shape: "MOON", colors: ["#EAB308"], count: 4, sizeDp: 26, motion: "FLOAT", durationMs: 8000 },
    ],
  },
  {
    id: "christmas",
    elements: [
      { shape: "SNOWFLAKE", colors: ["#F8FAFC"], count: 24, sizeDp: 12, motion: "FALL", durationMs: 10000 },
      { shape: "DOT", colors: ["#EF4444", "#22C55E", "#EAB308"], count: 14, sizeDp: 7, motion: "FLOAT", durationMs: 5000 },
    ],
  },
  {
    id: "new_year",
    elements: [
      { shape: "FIREWORK", colors: ["#EAB308", "#EF4444", "#3B82F6", "#EC4899"], count: 5, sizeDp: 70, motion: "BURST", durationMs: 3500 },
      { shape: "DOT", colors: ["#EAB308", "#F8FAFC", "#EC4899"], count: 20, sizeDp: 7, motion: "FALL", durationMs: 8000 },
    ],
  },
  {
    id: "halloween",
    elements: [
      { shape: "PUMPKIN", colors: ["#F97316"], count: 5, sizeDp: 30, motion: "FLOAT", durationMs: 9000 },
      { shape: "BAT", colors: ["#A855F7"], count: 6, sizeDp: 22, motion: "FLOAT", durationMs: 7000 },
    ],
  },
  {
    id: "navratri",
    elements: [
      { shape: "DIYA", colors: ["#F59E0B"], count: 5, sizeDp: 30, motion: "RISE", durationMs: 11000 },
      { shape: "DOT", colors: ["#EC4899", "#F97316", "#EAB308"], count: 18, sizeDp: 8, motion: "FALL", durationMs: 9000 },
    ],
  },
  {
    id: "durga_puja",
    elements: [{ shape: "PETAL", colors: ["#F97316", "#EAB308"], count: 24, sizeDp: 12, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "ganesh_chaturthi",
    elements: [
      { shape: "FLOWER", colors: ["#F97316", "#EAB308"], count: 10, sizeDp: 22, motion: "FLOAT", durationMs: 8000 },
      { shape: "DIYA", colors: ["#F59E0B"], count: 4, sizeDp: 28, motion: "RISE", durationMs: 11000 },
    ],
  },
  {
    id: "raksha_bandhan",
    elements: [{ shape: "FLOWER", colors: ["#EF4444", "#EAB308"], count: 12, sizeDp: 20, motion: "FLOAT", durationMs: 8000 }],
  },
  {
    id: "janmashtami",
    elements: [{ shape: "PETAL", colors: ["#3B82F6", "#14B8A6", "#22C55E"], count: 22, sizeDp: 12, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "makar_sankranti",
    elements: [{ shape: "KITE", colors: ["#EC4899", "#3B82F6", "#EAB308", "#22C55E"], count: 8, sizeDp: 30, motion: "FLOAT", durationMs: 9000 }],
  },
  {
    id: "pongal",
    elements: [{ shape: "FLOWER", colors: ["#EAB308", "#F97316"], count: 14, sizeDp: 18, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "baisakhi",
    elements: [{ shape: "FLOWER", colors: ["#EAB308", "#22C55E"], count: 16, sizeDp: 18, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "onam",
    elements: [{ shape: "FLOWER", colors: ["#F8FAFC", "#EAB308", "#F97316"], count: 14, sizeDp: 20, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "dussehra",
    elements: [
      { shape: "FLAME", colors: ["#F97316", "#EF4444"], count: 7, sizeDp: 26, motion: "RISE", durationMs: 6000 },
      { shape: "DOT", colors: ["#F97316", "#EAB308"], count: 12, sizeDp: 6, motion: "RISE", durationMs: 7000 },
    ],
  },
  {
    id: "karva_chauth",
    elements: [
      { shape: "MOON", colors: ["#F8FAFC"], count: 4, sizeDp: 30, motion: "FLOAT", durationMs: 8000 },
      { shape: "STAR", colors: ["#F8FAFC", "#EAB308"], count: 16, sizeDp: 7, motion: "FLOAT", durationMs: 6000 },
    ],
  },
  {
    id: "guru_nanak_jayanti",
    elements: [
      { shape: "DIYA", colors: ["#F59E0B"], count: 5, sizeDp: 30, motion: "RISE", durationMs: 11000 },
      { shape: "DOT", colors: ["#EAB308", "#F8FAFC"], count: 12, sizeDp: 7, motion: "FLOAT", durationMs: 6000 },
    ],
  },
  {
    id: "mahashivratri",
    elements: [{ shape: "LEAF", colors: ["#22C55E", "#F8FAFC"], count: 18, sizeDp: 13, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "independence_day",
    elements: [{ shape: "BALLOON", colors: ["#F97316", "#F8FAFC", "#22C55E"], count: 8, sizeDp: 28, motion: "RISE", durationMs: 10000 }],
  },
  {
    id: "republic_day",
    elements: [
      { shape: "BALLOON", colors: ["#F97316", "#F8FAFC", "#22C55E"], count: 5, sizeDp: 26, motion: "RISE", durationMs: 10000 },
      { shape: "DOT", colors: ["#F97316", "#F8FAFC", "#22C55E"], count: 20, sizeDp: 7, motion: "FALL", durationMs: 8000 },
    ],
  },
  {
    id: "lohri",
    elements: [{ shape: "FLAME", colors: ["#F97316", "#EF4444", "#EAB308"], count: 8, sizeDp: 30, motion: "RISE", durationMs: 5000 }],
  },
  {
    id: "ram_navami",
    elements: [{ shape: "FLOWER", colors: ["#EC4899", "#F8FAFC"], count: 14, sizeDp: 18, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "valentines_day",
    elements: [{ shape: "HEART", colors: ["#EF4444", "#EC4899"], count: 12, sizeDp: 20, motion: "RISE", durationMs: 8000 }],
  },
  {
    id: "easter",
    elements: [
      { shape: "EGG", colors: ["#EC4899", "#EAB308", "#3B82F6"], count: 8, sizeDp: 24, motion: "FLOAT", durationMs: 8000 },
      { shape: "DOT", colors: ["#EC4899", "#EAB308", "#14B8A6"], count: 14, sizeDp: 7, motion: "FLOAT", durationMs: 6000 },
    ],
  },
  {
    id: "thanksgiving",
    elements: [{ shape: "LEAF", colors: ["#F97316", "#92400E", "#EAB308"], count: 20, sizeDp: 13, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "st_patricks_day",
    elements: [{ shape: "SHAMROCK", colors: ["#22C55E", "#EAB308"], count: 12, sizeDp: 22, motion: "FALL", durationMs: 9000 }],
  },
  {
    id: "chinese_new_year",
    elements: [{ shape: "LANTERN", colors: ["#EF4444", "#EAB308"], count: 7, sizeDp: 28, motion: "FLOAT", durationMs: 9000 }],
  },
  {
    id: "earth_day",
    elements: [
      { shape: "LEAF", colors: ["#22C55E", "#14B8A6"], count: 16, sizeDp: 13, motion: "FALL", durationMs: 9000 },
      { shape: "DOT", colors: ["#22C55E", "#3B82F6"], count: 12, sizeDp: 7, motion: "FLOAT", durationMs: 6000 },
    ],
  },
];

describe("festivalBackgrounds", () => {
  it("has all 31 backgrounds: none plus 30 festivals", () => {
    expect(FESTIVAL_BACKGROUNDS).toHaveLength(31);
    expect(FESTIVAL_BACKGROUND_IDS).toEqual(EXPECTED.map((entry) => entry.id));
  });

  it("matches the Android spec for every background", () => {
    for (const expected of EXPECTED) {
      const actual = festivalBackgroundById(expected.id);
      expect(actual.elements, expected.id).toEqual(expected.elements);
    }
  });

  it("returns NONE for an unknown id", () => {
    expect(festivalBackgroundById("not-a-festival").id).toBe("none");
    expect(festivalBackgroundById("").id).toBe("none");
    expect(festivalBackgroundById(null).id).toBe("none");
    expect(festivalBackgroundById(undefined).id).toBe("none");
  });

  it("returns the known background for a valid id", () => {
    expect(festivalBackgroundById("diwali").elements).toHaveLength(1);
    expect(festivalBackgroundById("diwali").elements[0]!.shape).toBe("DIYA");
  });
});
