import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UpdateSupport } from "../lib/updateSupport";

const checkForAppUpdate = vi.fn();
const getUpdateSupport = vi.fn<() => Promise<UpdateSupport>>();
const getSetting = vi.fn();
const setSetting = vi.fn();
const getAppMetadata = vi.fn();

vi.mock("../lib/api/updater", () => ({
  checkForAppUpdate: (...args: unknown[]) => checkForAppUpdate(...args),
  getUpdateSupport: () => getUpdateSupport(),
  downloadAndInstallUpdate: vi.fn(),
  relaunchApp: vi.fn(),
}));

vi.mock("../lib/api/db", () => ({
  getSetting: (...args: unknown[]) => getSetting(...args),
  setSetting: (...args: unknown[]) => setSetting(...args),
}));

vi.mock("../lib/appMetadata", () => ({
  getAppMetadata: (...args: unknown[]) => getAppMetadata(...args),
}));

const { useUpdaterStore } = await import("./useUpdaterStore");

describe("useUpdaterStore.checkForUpdates", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSetting.mockResolvedValue(null);
    useUpdaterStore.setState({ phase: "idle", support: null });
  });

  it("never asks the updater when the install can't update itself", async () => {
    getUpdateSupport.mockResolvedValue({ supported: false, reason: "flatpak" });

    await expect(useUpdaterStore.getState().checkForUpdates({ silent: true })).resolves.toBe(
      "unsupported",
    );
    expect(checkForAppUpdate).not.toHaveBeenCalled();
    expect(useUpdaterStore.getState().support).toEqual({ supported: false, reason: "flatpak" });
    expect(useUpdaterStore.getState().phase).toBe("idle");
  });

  it("does not auto-check while the master notifications switch is off", async () => {
    getSetting.mockImplementation(async (key: string) =>
      key === "notifications_enabled" ? "false" : null,
    );
    getUpdateSupport.mockResolvedValue({ supported: true, reason: null });

    await expect(useUpdaterStore.getState().checkForUpdates({ silent: true })).resolves.toBe(
      "uptodate",
    );
    expect(checkForAppUpdate).not.toHaveBeenCalled();

    // A check the user pressed for still runs.
    checkForAppUpdate.mockResolvedValue(null);
    await expect(useUpdaterStore.getState().checkForUpdates({ silent: false })).resolves.toBe(
      "uptodate",
    );
    expect(checkForAppUpdate).toHaveBeenCalledTimes(1);
  });

  it("checks normally when updates are supported", async () => {
    getUpdateSupport.mockResolvedValue({ supported: true, reason: null });
    checkForAppUpdate.mockResolvedValue(null);

    await expect(useUpdaterStore.getState().checkForUpdates()).resolves.toBe("uptodate");
    expect(checkForAppUpdate).toHaveBeenCalledTimes(1);
  });
});

describe("useUpdaterStore.checkWhatsNew", () => {
  const running = (version: string) =>
    getAppMetadata.mockResolvedValue({
      version,
      name: "YouGlideTube",
      identifier: "io.github.shivytyahoo.glidetube.desktop",
      tauriVersion: "2",
      bundleType: "nsis",
      source: "tauri",
    });

  beforeEach(() => {
    vi.clearAllMocks();
    running("1.0.5");
    useUpdaterStore.setState({
      phase: "idle",
      dialogOpen: false,
      autoCheck: true,
      skippedVersion: null,
      lastSeenVersion: null,
      whatsNewOpen: false,
      whatsNewVersion: null,
      prefsLoaded: true,
    });
  });

  it("shows what's new once when the version changed", async () => {
    useUpdaterStore.setState({ lastSeenVersion: "1.0.4" });

    await useUpdaterStore.getState().checkWhatsNew();

    expect(useUpdaterStore.getState().whatsNewOpen).toBe(true);
    expect(useUpdaterStore.getState().whatsNewVersion).toBe("1.0.5");
    expect(useUpdaterStore.getState().lastSeenVersion).toBe("1.0.5");
    expect(setSetting).toHaveBeenCalledWith(
      "updater_preferences",
      expect.stringContaining('"lastSeenVersion":"1.0.5"'),
    );

    useUpdaterStore.getState().dismissWhatsNew();
    await useUpdaterStore.getState().checkWhatsNew();
    expect(useUpdaterStore.getState().whatsNewOpen).toBe(false);
  });

  it("stays quiet on the first run and records the version", async () => {
    await useUpdaterStore.getState().checkWhatsNew();

    expect(useUpdaterStore.getState().whatsNewOpen).toBe(false);
    expect(useUpdaterStore.getState().lastSeenVersion).toBe("1.0.5");
  });

  it("stays quiet when the version is unchanged", async () => {
    useUpdaterStore.setState({ lastSeenVersion: "1.0.5" });

    await useUpdaterStore.getState().checkWhatsNew();

    expect(useUpdaterStore.getState().whatsNewOpen).toBe(false);
  });

  it("records the version but does not cover the update dialog", async () => {
    useUpdaterStore.setState({ lastSeenVersion: "1.0.4", dialogOpen: true });

    await useUpdaterStore.getState().checkWhatsNew();

    expect(useUpdaterStore.getState().whatsNewOpen).toBe(false);
    expect(useUpdaterStore.getState().lastSeenVersion).toBe("1.0.5");
  });

  it("dismissWhatsNew closes the dialog", () => {
    useUpdaterStore.setState({ whatsNewOpen: true, whatsNewVersion: "1.0.5" });

    useUpdaterStore.getState().dismissWhatsNew();

    expect(useUpdaterStore.getState().whatsNewOpen).toBe(false);
    expect(useUpdaterStore.getState().whatsNewVersion).toBeNull();
  });
});
