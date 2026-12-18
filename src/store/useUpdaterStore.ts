import { create } from "zustand";
import { getSetting, setSetting } from "../lib/api/db";
import {
  checkForAppUpdate,
  downloadAndInstallUpdate,
  getUpdateSupport,
  relaunchApp,
  type Update,
} from "../lib/api/updater";
import { getAppMetadata } from "../lib/appMetadata";
import type { UpdateSupport } from "../lib/updateSupport";

const UPDATER_PREFS_KEY = "updater_preferences";

export type UpdaterPhase =
  | "idle"
  | "checking"
  | "available"
  | "downloading"
  | "installed"
  | "error";

interface UpdaterPreferences {
  autoCheck: boolean;
  skippedVersion: string | null;
  /** The version the what's-new dialog has already been shown for, or `null` before the first run. */
  lastSeenVersion: string | null;
}

/**
 * The pending update is a live plugin handle (holds a native resource id and the
 * `downloadAndInstall` method), so it lives outside the reactive store state
 * rather than being spread into it.
 */
let pendingUpdate: Update | null = null;

interface UpdaterState {
  phase: UpdaterPhase;
  dialogOpen: boolean;
  latestVersion: string | null;
  currentVersion: string | null;
  releaseNotes: string | null;
  releaseDate: string | null;
  /** Download progress as a 0..1 fraction, or `null` when indeterminate. */
  progress: number | null;
  errorMessage: string | null;

  autoCheck: boolean;
  skippedVersion: string | null;
  prefsLoaded: boolean;
  /** `null` until the backend has said whether this install updates itself. */
  support: UpdateSupport | null;

  /** The version the what's-new dialog has already been shown for. */
  lastSeenVersion: string | null;
  /** The what's-new dialog is open for this version. */
  whatsNewOpen: boolean;
  whatsNewVersion: string | null;

  loadPreferences: () => Promise<void>;
  loadSupport: () => Promise<UpdateSupport>;
  setAutoCheck: (enabled: boolean) => Promise<void>;
  checkForUpdates: (
    options?: { silent?: boolean },
  ) => Promise<"available" | "uptodate" | "error" | "unsupported">;
  installUpdate: () => Promise<void>;
  skipCurrentVersion: () => Promise<void>;
  dismiss: () => void;
  /**
   * Shows what's new once after an update: when the running version differs from
   * the last one recorded, the dialog opens — except on the very first run, where
   * there is no previous version to have updated from.
   */
  checkWhatsNew: () => Promise<void>;
  dismissWhatsNew: () => void;
}

async function persistPreferences(prefs: UpdaterPreferences) {
  await setSetting(UPDATER_PREFS_KEY, JSON.stringify(prefs));
}

export const useUpdaterStore = create<UpdaterState>((set, get) => ({
  phase: "idle",
  dialogOpen: false,
  latestVersion: null,
  currentVersion: null,
  releaseNotes: null,
  releaseDate: null,
  progress: null,
  errorMessage: null,

  autoCheck: true,
  skippedVersion: null,
  prefsLoaded: false,
  support: null,

  lastSeenVersion: null,
  whatsNewOpen: false,
  whatsNewVersion: null,

  loadPreferences: async () => {
    if (get().prefsLoaded) return;
    try {
      const json = await getSetting(UPDATER_PREFS_KEY);
      const prefs = json ? (JSON.parse(json) as Partial<UpdaterPreferences>) : {};
      set({
        autoCheck: prefs.autoCheck !== false,
        skippedVersion: prefs.skippedVersion ?? null,
        lastSeenVersion: prefs.lastSeenVersion ?? null,
        prefsLoaded: true,
      });
    } catch (error) {
      console.error("Failed to load updater preferences", error);
      set({ autoCheck: true, skippedVersion: null, lastSeenVersion: null, prefsLoaded: true });
    }
  },

  loadSupport: async () => {
    const support = await getUpdateSupport();
    set({ support });
    return support;
  },

  setAutoCheck: async (enabled) => {
    set({ autoCheck: enabled });
    try {
      await persistPreferences({
        autoCheck: enabled,
        skippedVersion: get().skippedVersion,
        lastSeenVersion: get().lastSeenVersion,
      });
    } catch (error) {
      console.error("Failed to persist auto-check preference", error);
    }
  },

  checkForUpdates: async (options) => {
    const silent = options?.silent ?? false;
    // The master notifications switch silences the automatic check; a check
    // the user pressed for always runs.
    if (silent) {
      const master = await getSetting("notifications_enabled").catch(() => null);
      if (master === "false") return "uptodate";
    }
    const phase = get().phase;
    if (phase === "checking" || phase === "downloading") return "error";
    if (!(await get().loadSupport()).supported) return "unsupported";

    set({ phase: "checking", errorMessage: null });
    try {
      const update = await checkForAppUpdate();
      if (!update) {
        set({ phase: "idle" });
        return "uptodate";
      }

      pendingUpdate = update;

      // A silent startup check honours a version the user chose to skip; an
      // explicit manual check always surfaces the dialog.
      if (silent && get().skippedVersion === update.version) {
        set({ phase: "idle" });
        return "available";
      }

      set({
        phase: "available",
        dialogOpen: true,
        latestVersion: update.version,
        currentVersion: update.currentVersion,
        releaseNotes: update.body ?? null,
        releaseDate: update.date ?? null,
        progress: null,
        errorMessage: null,
      });
      return "available";
    } catch (error) {
      console.error("Update check failed", error);
      pendingUpdate = null;
      // Leave the dialog closed; the manual caller surfaces its own toast.
      set({ phase: "idle" });
      return "error";
    }
  },

  installUpdate: async () => {
    if (!pendingUpdate) return;
    set({ phase: "downloading", progress: null, errorMessage: null });
    try {
      await downloadAndInstallUpdate(pendingUpdate, (fraction) => set({ progress: fraction }));
      set({ phase: "installed", progress: 1 });
      // On Windows the installer closes the app itself; elsewhere we relaunch.
      await relaunchApp();
    } catch (error) {
      console.error("Update install failed", error);
      set({ phase: "error", errorMessage: String(error) });
    }
  },

  skipCurrentVersion: async () => {
    const version = get().latestVersion;
    pendingUpdate = null;
    set({ dialogOpen: false, phase: "idle", skippedVersion: version });
    try {
      await persistPreferences({
        autoCheck: get().autoCheck,
        skippedVersion: version,
        lastSeenVersion: get().lastSeenVersion,
      });
    } catch (error) {
      console.error("Failed to persist skipped version", error);
    }
  },

  dismiss: () => {
    // Never tear the dialog down mid-install.
    if (get().phase === "downloading") return;
    set({ dialogOpen: false, phase: "idle" });
  },

  checkWhatsNew: async () => {
    let version: string;
    try {
      version = (await getAppMetadata()).version;
    } catch {
      return;
    }
    const lastSeen = get().lastSeenVersion;
    // Record first, so the dialog opens at most once per version.
    if (lastSeen !== version) {
      set({ lastSeenVersion: version });
      try {
        await persistPreferences({
          autoCheck: get().autoCheck,
          skippedVersion: get().skippedVersion,
          lastSeenVersion: version,
        });
      } catch (error) {
        console.error("Failed to persist seen version", error);
      }
    }
    if (lastSeen === null || lastSeen === version) return;
    // An update dialog owns the screen; the notes stay readable in Settings → About.
    if (get().dialogOpen || get().phase === "downloading" || get().phase === "installed") return;
    set({ whatsNewOpen: true, whatsNewVersion: version });
  },

  dismissWhatsNew: () => {
    set({ whatsNewOpen: false, whatsNewVersion: null });
  },
}));
