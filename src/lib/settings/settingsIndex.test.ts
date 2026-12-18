import { describe, expect, it } from "vitest";

import { SETTINGS_INDEX } from "./settingsIndex";

const sources = import.meta.glob("../../components/settings/**/*.tsx", { query: "?raw", eager: true, import: "default" }) as Record<string, string>;
const extraSources = import.meta.glob(
  [
    "../../components/scrobbling/ScrobblingSection.tsx",
    "../../components/theme/ThemeFileSection.tsx",
    "../../pages/ExtensionsPage.tsx",
    "../playerButtons.ts",
    "../librarySections.ts",
  ],
  { query: "?raw", eager: true, import: "default" },
) as Record<string, string>;

const TITLE_PATTERNS: RegExp[] = [
  // Literal SettingItem rows, in Settings and in the sections it embeds.
  /<SettingItem\b[^>]*?title=\{getString\(['"]([a-z0-9_]+)['"]\)\}/gs,
  // Rows that carry their own highlight anchor instead of being SettingItems:
  // theme sections, blocked-keywords headings, About update rows.
  /data-setting-title=\{getString\(['"]([a-z0-9_]+)['"]\)\}/g,
  // About link rows.
  /<LinkRow\b[^>]*?label=\{getString\(['"]([a-z0-9_]+)['"]\)\}/gs,
];
// Player-button rows and library-section rows are built from title tables.
const TABLE_TITLE_PATTERN = /\btitle: "([a-z0-9_]+)"/g;

describe("SETTINGS_INDEX", () => {
  it("has every row the settings tabs show", () => {
    const indexed = new Set<string>(SETTINGS_INDEX.map((entry) => entry.title));
    const missing: string[] = [];
    for (const [file, source] of Object.entries({ ...sources, ...extraSources })) {
      const patterns = file.endsWith("playerButtons.ts") || file.endsWith("librarySections.ts")
        ? [TABLE_TITLE_PATTERN]
        : TITLE_PATTERNS;
      for (const pattern of patterns) {
        for (const match of source.matchAll(pattern)) {
          if (!indexed.has(match[1]!)) missing.push(`${file}: ${match[1]}`);
        }
      }
    }
    expect([...new Set(missing)].sort()).toEqual([]);
  });

  it("gives conditional and signposted rows a parent to highlight", () => {
    const byTitle = new Map(SETTINGS_INDEX.map((entry) => [entry.title, entry]));
    for (const entry of SETTINGS_INDEX) {
      if (entry.parentTitle) expect(byTitle.has(entry.parentTitle)).toBe(true);
    }
    // The rows the audit found unfindable: extensions, scrobbling, blocked
    // keywords/PIN and the last three player buttons.
    for (const title of [
      "extensions_sponsor_block",
      "extensions_de_arrow",
      "discord_title",
      "scrobbling_lastfm",
      "scrobbling_now_playing",
      "settings_blocked_keywords",
      "settings_blocked_pin",
      "settings_button_lock",
      "settings_button_sleep_timer",
      "settings_button_speed_indicator",
    ] as const) {
      expect(byTitle.has(title)).toBe(true);
    }
    expect(byTitle.get("extensions_sponsor_block")?.parentTitle).toBe("settings_integrations_open");
    expect(byTitle.get("settings_integrations_open")?.keywords).toContain("sponsorblock");
  });
});
