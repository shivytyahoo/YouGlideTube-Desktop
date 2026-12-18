import { useRef, useState, type ChangeEvent } from "react";
import { SettingItem } from '../SettingItem';
import { SettingsGroup } from '../SettingsGroup';
import { Download, Plus, Upload } from "lucide-react";
import { CustomThemeEditor } from "../../theme/CustomThemeEditor";
import { ThemeFileSection } from "../../theme/ThemeFileSection";
import { ThemePreview } from "../../theme/ThemePreview";
import { Button } from "../../ui/Button";
import { ToggleSwitch } from "../../ui/ToggleSwitch";
import { useBoolPref, usePreference } from "../../../lib/usePreference";
import { NEW_SETTING_DAYS, SETTINGS } from "../../../lib/settings/schema";
import { Select } from "../../ui/Select";
import { confirmAction } from "../../../lib/dialogs";
import { getString } from "../../../lib/i18n/index";
import {
  BUILTIN_THEMES,
  MAX_CUSTOM_THEMES,
  THEME_VARIANTS,
  createCustomTheme,
  type CustomThemeDefinition,
} from "../../../lib/themes";
import { THEME_FILE_ID } from "../../../lib/themeFile";
import { useTheme } from "../../../lib/useTheme";
import { useThemeTransfer } from "../../../lib/useThemeTransfer";
import { IS_LINUX_RUNTIME } from "../../../lib/platform";
import { GraphicsCompatibilitySection } from "../GraphicsCompatibilitySection";
import { MAX_FONT_MB, fontImportMessage, importCustomFont } from "../../../lib/appFont";
import { useUiStore } from "../../../store/useUiStore";
import { formatExactDate } from "../../../lib/publishedDate";
import { FESTIVAL_BACKGROUNDS } from "../../../lib/festival/festivalBackgrounds";

export function AppearanceTab() {
  const {
    themeId,
    variant,
    customThemes,
    followSystem,
    setTheme,
    setVariant,
    saveCustomThemes,
  } = useTheme();
  const [editingTheme, setEditingTheme] = useState<CustomThemeDefinition | null>(null);
  const [, setFollowSystem] = useBoolPref(SETTINGS.THEME_FOLLOW_SYSTEM, false);
  const [lightThemeId, setLightThemeId] = usePreference(SETTINGS.THEME_LIGHT_ID, "youglidetube");
  const [darkThemeId, setDarkThemeId] = usePreference(SETTINGS.THEME_DARK_ID, "youglidetube");
  const [darkStyle, setDarkStyle] = usePreference(SETTINGS.THEME_DARK_STYLE, "dark");
  const [appFont, setAppFont] = usePreference(SETTINGS.APP_FONT, "inter");
  const [customFontName] = usePreference(SETTINGS.APP_FONT_CUSTOM_NAME, "");
  const fontInputRef = useRef<HTMLInputElement>(null);
  const themeOptions = [...BUILTIN_THEMES, ...customThemes].map((theme) => ({ value: theme.id, label: theme.name }));
  const [expressiveSliders, setExpressiveSliders] = useBoolPref(SETTINGS.EXPRESSIVE_SLIDERS_ENABLED, true);
  const [glassTheme, setGlassTheme] = useBoolPref(SETTINGS.THEME_GLASS, false);
  const [highlightNew, setHighlightNew] = useBoolPref(SETTINGS.HIGHLIGHT_NEW_SETTINGS, false);
  const [highlightDays, setHighlightDays] = usePreference(SETTINGS.HIGHLIGHT_NEW_SETTINGS_DAYS, "7");
  const [dateMode, setDateMode] = usePreference(SETTINGS.DATE_DISPLAY_MODE, "relative");
  const [cardLikeButtons, setCardLikeButtons] = useBoolPref(SETTINGS.CARD_LIKE_BUTTONS, false);
  const [cardMarkWatched, setCardMarkWatched] = useBoolPref(SETTINGS.CARD_MARK_WATCHED, false);
  const [cardFeedbackRow, setCardFeedbackRow] = useBoolPref(SETTINGS.CARD_FEEDBACK_ROW, false);
  const [hoverDim, setHoverDim] = useBoolPref(SETTINGS.HOVER_DIM, false);
  const [hideNavOnScroll, setHideNavOnScroll] = useBoolPref(SETTINGS.HIDE_NAV_ON_SCROLL, false);
  const [animatedBackgrounds, setAnimatedBackgrounds] = useBoolPref(SETTINGS.ANIMATED_BACKGROUNDS, true);
  const [animatedBackground, setAnimatedBackground] = usePreference(SETTINGS.ANIMATED_BACKGROUND, "none");
  const [interfaceMode, setInterfaceMode] = usePreference(SETTINGS.INTERFACE_MODE, "automatic");
  const [dateFormat, setDateFormat] = usePreference(SETTINGS.DATE_FORMAT_STYLE, "system");
  const [dateLists, setDateLists] = usePreference(SETTINGS.DATE_MODE_LISTS, "default");
  const [dateWatch, setDateWatch] = usePreference(SETTINGS.DATE_MODE_WATCH, "default");
  const [dateDescription, setDateDescription] = usePreference(SETTINGS.DATE_MODE_DESCRIPTION, "default");
  // Sample date for the exact-date format dropdown labels.
  const dateSampleMs = Date.now() - 215 * 24 * 60 * 60 * 1000;
  const dateFormatOptions = (["system", "mmm_d_yyyy", "d_mmm_yyyy", "iso", "dmy_slash", "mdy_slash"] as const).map(
    (style) => ({
      value: style,
      label:
        style === "system"
          ? getString("datetime_format_system")
          : style === "iso"
            ? `${formatExactDate(dateSampleMs, style)} (${getString("datetime_format_iso_hint")})`
            : formatExactDate(dateSampleMs, style),
    }),
  );
  const dateModeOptions = [
    { value: "relative", label: getString("datetime_mode_relative") },
    { value: "exact", label: getString("datetime_mode_exact") },
    { value: "both", label: getString("datetime_mode_both") },
  ];
  const dateOverrideOptions = [
    { value: "default", label: getString("datetime_override_default") },
    { value: "relative", label: getString("datetime_override_relative") },
    { value: "exact", label: getString("datetime_override_exact") },
    { value: "both", label: getString("datetime_override_both") },
  ];
  const { exportThemes, importThemes } = useThemeTransfer();
  const importInputRef = useRef<HTMLInputElement>(null);
  const usingThemeFile = themeId === THEME_FILE_ID;

  const handleFontFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    void importCustomFont(file).then((error) => {
      const { showToast } = useUiStore.getState();
      if (error) showToast({ variant: "error", message: fontImportMessage(error) });
      else showToast({ message: getString("font_imported", file.name.replace(/\.(ttf|otf)$/i, "")) });
    });
  };

  const handleImportFile = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) void importThemes(file);
  };

  const createTheme = () => {
    const id = `custom-${crypto.randomUUID()}`;
    setEditingTheme(createCustomTheme(id, getString("theme_new_name")));
  };

  const saveTheme = async (theme: CustomThemeDefinition) => {
    const nextThemes = customThemes.some((item) => item.id === theme.id)
      ? customThemes.map((item) => item.id === theme.id ? theme : item)
      : [...customThemes, theme];
    const saved = await saveCustomThemes(nextThemes);
    if (saved) {
      await setTheme(theme.id);
      setEditingTheme(null);
    }
  };

  const deleteTheme = async (theme: CustomThemeDefinition) => {
    const confirmed = await confirmAction({
      title: getString("settings_custom_theme_delete_title", theme.name),
      message: getString("settings_custom_theme_delete_body"),
      confirmLabel: getString("delete"),
      destructive: true,
    });
    if (!confirmed) return;
    const saved = await saveCustomThemes(customThemes.filter((item) => item.id !== theme.id));
    if (saved && themeId === theme.id) await setTheme("youglidetube");
  };

  return (
    <div className="pb-8">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-3xl font-bold tracking-tight text-chrome-neutral-100">{getString("settings_appearance")}</h1>
          <p className="mt-2 text-sm text-chrome-neutral-400">{getString("theme_page_description")}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" onClick={() => importInputRef.current?.click()} disabled={customThemes.length >= MAX_CUSTOM_THEMES}>
            <Upload size={17} />
            {getString("theme_import")}
          </Button>
          <Button variant="secondary" onClick={() => void exportThemes(customThemes)} disabled={customThemes.length === 0}>
            <Download size={17} />
            {getString("theme_export_all")}
          </Button>
          <Button onClick={createTheme} disabled={customThemes.length >= MAX_CUSTOM_THEMES}>
            <Plus size={17} />
            {getString("theme_create")}
          </Button>
          <input ref={importInputRef} type="file" accept=".json,application/json" onChange={handleImportFile} className="hidden" />
        </div>
      </div>

      <section data-setting-title={getString("theme_variant")} className="mt-8 rounded-2xl border border-chrome-neutral-800 bg-surface-container-low p-5">
        <div>
          <h2 className="text-base font-medium text-chrome-neutral-200">{getString("theme_variant")}</h2>
          <p className="mt-1 text-sm text-chrome-neutral-400">
            {getString(
              usingThemeFile
                ? "theme_variant_from_file"
                : followSystem
                  ? "settings_theme_follow_system_desc"
                  : "theme_variant_description",
            )}
          </p>
        </div>
        <div className="mt-4 flex flex-wrap gap-2">
          {(["system", ...THEME_VARIANTS] as const).map((item) => {
            // System is a mode, not a palette: it follows the OS light/dark
            // preference (Android's "System Default" theme), while a palette
            // pick turns following off again.
            const selected = item === "system" ? followSystem : !followSystem && variant === item;
            return (
              <Button
                key={item}
                variant={selected ? "primary" : "secondary"}
                onClick={() => {
                  if (item === "system") {
                    setFollowSystem(true);
                  } else {
                    setFollowSystem(false);
                    void setVariant(item);
                  }
                }}
                disabled={usingThemeFile}
              >
                {getString(`theme_variant_${item}` as Parameters<typeof getString>[0])}
              </Button>
            );
          })}
        </div>
      </section>

      <div className="mt-8">
        <SettingsGroup>
          <SettingItem title={getString("settings_theme_follow_system")} description={getString("settings_theme_follow_system_desc")}>
            <ToggleSwitch checked={followSystem} onChange={setFollowSystem} />
          </SettingItem>
          {followSystem && (
            <>
              <SettingItem title={getString("settings_theme_light_mode")}>
                <Select value={lightThemeId} onChange={setLightThemeId} options={themeOptions} />
              </SettingItem>
              <SettingItem title={getString("settings_theme_dark_mode")}>
                <Select value={darkThemeId} onChange={setDarkThemeId} options={themeOptions} />
              </SettingItem>
              <SettingItem title={getString("settings_theme_dark_style")}>
                <Select
                  value={darkStyle}
                  onChange={setDarkStyle}
                  options={[
                    { value: "dark", label: getString("theme_variant_dark") },
                    { value: "amoled", label: getString("theme_variant_amoled") },
                  ]}
                />
              </SettingItem>
            </>
          )}
          <SettingItem title={getString("settings_app_font")} description={getString("settings_app_font_desc")}>
            <Select
              value={appFont}
              onChange={setAppFont}
              options={[
                { value: "inter", label: "Inter" },
                { value: "system", label: getString("settings_app_font_system") },
                { value: "condensed", label: getString("settings_app_font_condensed") },
                { value: "serif", label: getString("settings_app_font_serif") },
                ...(customFontName ? [{ value: "custom", label: getString("settings_app_font_custom", customFontName) }] : []),
              ]}
            />
          </SettingItem>
          <SettingItem title={getString("font_choose_file")} description={getString("font_choose_file_summary", MAX_FONT_MB)}>
            <Button variant="secondary" onClick={() => fontInputRef.current?.click()}>
              {getString("font_choose")}
            </Button>
            <input ref={fontInputRef} type="file" accept=".ttf,.otf" className="hidden" onChange={handleFontFile} />
          </SettingItem>
          <SettingItem title={getString("settings_expressive_sliders")} description={getString("settings_expressive_sliders_desc")}>
            <ToggleSwitch checked={expressiveSliders} onChange={setExpressiveSliders} />
          </SettingItem>
          <SettingItem title={getString("settings_glass_theme")} description={getString("settings_glass_theme_desc")}>
            <ToggleSwitch checked={glassTheme} onChange={setGlassTheme} />
          </SettingItem>
          <SettingItem title={getString("settings_highlight_new")} description={getString("settings_highlight_new_desc")}>
            <ToggleSwitch checked={highlightNew} onChange={setHighlightNew} />
          </SettingItem>
          {highlightNew && (
            <SettingItem title={getString("settings_highlight_new_days")}>
              <Select
                value={highlightDays}
                onChange={setHighlightDays}
                options={NEW_SETTING_DAYS.map((days) => ({ value: days, label: getString("settings_highlight_new_days_option", days) }))}
              />
            </SettingItem>
          )}
        </SettingsGroup>

        <SettingsGroup title={getString("settings_group_cards")}>
          <SettingItem title={getString("settings_card_like_buttons")} description={getString("settings_card_like_buttons_desc")}>
            <ToggleSwitch checked={cardLikeButtons} onChange={setCardLikeButtons} />
          </SettingItem>
          <SettingItem title={getString("settings_card_mark_watched")} description={getString("settings_card_mark_watched_desc")}>
            <ToggleSwitch checked={cardMarkWatched} onChange={setCardMarkWatched} />
          </SettingItem>
          <SettingItem title={getString("settings_card_feedback_row")} description={getString("settings_card_feedback_row_desc")}>
            <ToggleSwitch checked={cardFeedbackRow} onChange={setCardFeedbackRow} />
          </SettingItem>
          <SettingItem title={getString("settings_hover_dim")} description={getString("settings_hover_dim_desc")}>
            <ToggleSwitch checked={hoverDim} onChange={setHoverDim} />
          </SettingItem>
        </SettingsGroup>

        <SettingsGroup title={getString("settings_group_interface")}>
          <SettingItem title={getString("settings_hide_nav_on_scroll")} description={getString("settings_hide_nav_on_scroll_desc")}>
            <ToggleSwitch checked={hideNavOnScroll} onChange={setHideNavOnScroll} />
          </SettingItem>
          <SettingItem title={getString("settings_animated_backgrounds")} description={getString("settings_animated_backgrounds_desc")}>
            <ToggleSwitch checked={animatedBackgrounds} onChange={setAnimatedBackgrounds} />
          </SettingItem>
          {animatedBackgrounds && (
            <SettingItem title={getString("settings_animated_background_choice")}>
              <Select
                value={animatedBackground}
                onChange={setAnimatedBackground}
                options={FESTIVAL_BACKGROUNDS.map((background) => ({
                  value: background.id,
                  label: getString(background.nameKey),
                }))}
              />
            </SettingItem>
          )}
          <SettingItem title={getString("settings_interface_mode")} description={getString("settings_interface_mode_desc")}>
            <Select
              value={interfaceMode}
              onChange={setInterfaceMode}
              options={[
                { value: "automatic", label: getString("settings_interface_mode_automatic") },
                { value: "mobile", label: getString("settings_interface_mode_mobile") },
              ]}
            />
          </SettingItem>
        </SettingsGroup>
      </div>

      {IS_LINUX_RUNTIME && <GraphicsCompatibilitySection />}

      <div className="mt-8">
        <SettingsGroup title={getString("datetime_title")}>
          <SettingItem title={getString("datetime_mode_header")}>
            <Select value={dateMode} onChange={setDateMode} options={dateModeOptions} />
          </SettingItem>
          <SettingItem title={getString("datetime_format_header")}>
            <Select value={dateFormat} onChange={setDateFormat} options={dateFormatOptions} />
          </SettingItem>
          <SettingItem title={getString("datetime_context_lists")}>
            <Select value={dateLists} onChange={setDateLists} options={dateOverrideOptions} />
          </SettingItem>
          <SettingItem title={getString("datetime_context_watch")}>
            <Select value={dateWatch} onChange={setDateWatch} options={dateOverrideOptions} />
          </SettingItem>
          <SettingItem title={getString("datetime_context_description")}>
            <Select value={dateDescription} onChange={setDateDescription} options={dateOverrideOptions} />
          </SettingItem>
        </SettingsGroup>
        <p className="mt-2 px-1 text-xs text-chrome-neutral-500">{getString("datetime_overrides_note")}</p>
      </div>

      <ThemeFileSection />

      <section data-setting-title={getString("theme_presets")} className="mt-8">
        <div className="flex items-end justify-between gap-4">
          <div>
            <h2 className="text-base font-medium text-chrome-neutral-200">{getString("theme_presets")}</h2>
            <p className="mt-1 text-sm text-chrome-neutral-400">{getString("theme_presets_description")}</p>
          </div>
          <span className="font-mono text-xs text-chrome-neutral-500">{BUILTIN_THEMES.length}</span>
        </div>
        <div className="mt-4 grid grid-cols-1 gap-3 xl:grid-cols-2">
          {BUILTIN_THEMES.map((theme) => (
            <ThemePreview
              key={theme.id}
              name={theme.name}
              description={getString(theme.descriptionKey)}
              colors={theme.variants[variant]}
              selected={themeId === theme.id}
              selectLabel={getString("theme_select")}
              editLabel={getString("theme_edit")}
              deleteLabel={getString("theme_delete")}
              onSelect={() => void setTheme(theme.id)}
            />
          ))}
        </div>
      </section>

      {customThemes.length > 0 && (
        <section data-setting-title={getString("theme_custom")} className="mt-8">
          <div className="flex items-end justify-between gap-4">
            <div>
              <h2 className="text-base font-medium text-chrome-neutral-200">{getString("theme_custom")}</h2>
              <p className="mt-1 text-sm text-chrome-neutral-400">{getString("theme_custom_description")}</p>
            </div>
            <span className="font-mono text-xs text-chrome-neutral-500">{customThemes.length}/{MAX_CUSTOM_THEMES}</span>
          </div>
          <div className="mt-4 grid grid-cols-1 gap-3 xl:grid-cols-2">
            {customThemes.map((theme) => (
              <ThemePreview
                key={theme.id}
                name={theme.name}
                description={getString("theme_custom_card_description")}
                colors={theme.variants[variant]}
                selected={themeId === theme.id}
                custom
                selectLabel={getString("theme_select")}
                editLabel={getString("theme_edit")}
                deleteLabel={getString("theme_delete")}
                onSelect={() => void setTheme(theme.id)}
                onEdit={() => setEditingTheme(theme)}
                onDelete={() => void deleteTheme(theme)}
              />
            ))}
          </div>
        </section>
      )}

      {editingTheme && (
        <CustomThemeEditor
          theme={editingTheme}
          onCancel={() => setEditingTheme(null)}
          onSave={(theme) => void saveTheme(theme)}
          onExport={(theme) => void exportThemes([theme])}
        />
      )}
    </div>
  );
}
