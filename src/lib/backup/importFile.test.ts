import { beforeEach, describe, expect, it, vi } from "vitest";

const readBackupFile = vi.fn();
const importBackupCollections = vi.fn();
const restoreMasterProfiles = vi.fn();
const runOtherAppImport = vi.fn();
const refreshAfterRestore = vi.fn();
const setSettingValue = vi.fn();
const subscribe = vi.fn();
const showToast = vi.fn();

vi.mock("../api/backup", () => ({ readBackupFile: (...args: unknown[]) => readBackupFile(...args) }));
vi.mock("../api/db", () => ({ getSetting: vi.fn(), setSetting: vi.fn(), addWatchRecordsBulk: vi.fn() }));
vi.mock("../api/youtube", () => ({ parseSubscriptionExport: vi.fn(async () => []) }));
vi.mock("../settings/backup", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../settings/backup")>()),
  importBackupCollections: (...args: unknown[]) => importBackupCollections(...args),
}));
vi.mock("../settings/masterRestore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../settings/masterRestore")>()),
  restoreMasterProfiles: (...args: unknown[]) => restoreMasterProfiles(...args),
}));
vi.mock("../../store/useAppSettingsStore", () => ({ setSettingValue: (...args: unknown[]) => setSettingValue(...args) }));
vi.mock("../../store/useHistoryStore", () => ({ useHistoryStore: { getState: () => ({ load: vi.fn() }) } }));
vi.mock("../../store/useSubscriptionStore", () => ({ useSubscriptionStore: { getState: () => ({ subscribe }) } }));
vi.mock("../../store/useUiStore", () => ({ useUiStore: { getState: () => ({ showToast }) } }));
vi.mock("./otherAppImport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./otherAppImport")>()),
  runOtherAppImport: (...args: unknown[]) => runOtherAppImport(...args),
}));
vi.mock("./refreshAfterRestore", () => ({ refreshAfterRestore: () => refreshAfterRestore() }));

import { IMPORT_EVERYTHING, importFile } from "./importFile";

const COLLECTIONS = {
  watch_history: [{ videoId: "a" }, { videoId: "b" }],
  subscription_channels: [{ channelId: "UC1" }],
  playlists: [{ syncId: "p1" }],
  likes: [{ id: "l1" }],
};

const summaryOf = (collections: Record<string, unknown[]>) => ({
  collections: Object.entries(collections).map(([collection, records]) => ({
    collection,
    added: records.length,
    updated: 0,
    skipped: 0,
    tombstoned: 0,
  })),
});

describe("importFile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    importBackupCollections.mockImplementation(async (collections: Record<string, unknown[]>) => summaryOf(collections));
    setSettingValue.mockResolvedValue(true);
  });

  it("restores every collection of a YouGlideTube backup, not only its subscriptions", async () => {
    readBackupFile.mockResolvedValue({ type: "backup", data: { schemaVersion: 2, settings: {}, collections: COLLECTIONS } });

    const result = await importFile("backup.zip", IMPORT_EVERYTHING, () => {});

    expect(importBackupCollections).toHaveBeenCalledWith(COLLECTIONS);
    expect(refreshAfterRestore).toHaveBeenCalledTimes(1);
    expect(subscribe).not.toHaveBeenCalled();
    expect(result).toEqual({
      type: "done",
      counts: { subscriptions: 1, playlists: 1, history: 2, likes: 1, settings: 0 },
    });
  });

  it("restores the Default part of a profiles-era master backup", async () => {
    const backup = { manifest: { format: "flow-master", defaultId: "p0" }, settings: {}, collections: {} };
    readBackupFile.mockResolvedValue({ type: "backup", data: backup });
    restoreMasterProfiles.mockReturnValue({ running: { settings: {}, collections: COLLECTIONS }, skippedProfiles: 1 });

    const result = await importFile("master.zip", IMPORT_EVERYTHING, () => {});

    expect(restoreMasterProfiles).toHaveBeenCalledWith(backup);
    expect(importBackupCollections).toHaveBeenCalledWith(COLLECTIONS);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(result.type === "done" && result.counts.history).toBe(2);
  });

  it("leaves out what the selection turns off", async () => {
    readBackupFile.mockResolvedValue({ type: "backup", data: { schemaVersion: 2, settings: {}, collections: COLLECTIONS } });
    const onlySubscriptions = {
      settings: false,
      subscriptions: true,
      playlists: false,
      history: false,
      likes: false,
      notes: false,
    };

    await importFile("backup.zip", onlySubscriptions, () => {});

    expect(importBackupCollections).toHaveBeenCalledWith({ subscription_channels: COLLECTIONS.subscription_channels });
  });

  it("restores a BRAIN-only backup instead of calling it unrecognized", async () => {
    const brains = {
      flow_neuro_brain: [{ id: "brain" }],
      music_brain: [{ id: "music" }],
    };
    readBackupFile.mockResolvedValue({ type: "backup", data: { schemaVersion: 2, settings: {}, collections: brains } });

    const result = await importFile("brain.zip", IMPORT_EVERYTHING, () => {});

    expect(importBackupCollections).toHaveBeenCalledWith(brains);
    expect(result.type).toBe("done");
  });

  it("restores subscribed_channels under the subscriptions selection", async () => {
    const collections = { subscribed_channels: [{ channelId: "UC1" }, { channelId: "UC2" }] };
    readBackupFile.mockResolvedValue({ type: "backup", data: { schemaVersion: 2, settings: {}, collections } });

    const result = await importFile("backup.zip", IMPORT_EVERYTHING, () => {});

    expect(importBackupCollections).toHaveBeenCalledWith(collections);
    expect(result.type === "done" && result.counts.subscriptions).toBe(2);
  });

  it("leaves the brains out when neither history nor settings is selected", async () => {
    const collections = {
      flow_neuro_brain: [{ id: "brain" }],
      subscribed_channels: [{ channelId: "UC1" }],
    };
    readBackupFile.mockResolvedValue({ type: "backup", data: { schemaVersion: 2, settings: {}, collections } });
    const onlySubscriptions = {
      settings: false,
      subscriptions: true,
      playlists: false,
      history: false,
      likes: false,
      notes: false,
    };

    await importFile("backup.zip", onlySubscriptions, () => {});

    expect(importBackupCollections).toHaveBeenCalledWith({
      subscribed_channels: collections.subscribed_channels,
    });
  });

  it("hands another app's export to that app's import", async () => {
    readBackupFile.mockResolvedValue({ type: "external", kind: "TAKEOUT" });
    runOtherAppImport.mockResolvedValue({
      type: "done",
      report: { subscriptions: 3, history: 4, playlists: 1, playlistVideos: 2, musicPlaylists: 0, musicLibrary: 0, likes: 5, adsRemoved: 0 },
    });

    const result = await importFile("takeout.zip", IMPORT_EVERYTHING, () => {});

    expect(runOtherAppImport).toHaveBeenCalledWith("TAKEOUT", ["takeout.zip"]);
    expect(result).toEqual({
      type: "done",
      counts: { subscriptions: 3, playlists: 1, history: 4, likes: 5, settings: 0 },
    });
  });

  it("explains a file it can't read", async () => {
    readBackupFile.mockResolvedValue({ type: "unreadable", reason: "no_backup" });

    await expect(importFile("other.zip", IMPORT_EVERYTHING, () => {})).rejects.toThrow("This archive doesn't hold a YouGlideTube backup.");
  });

  it("reports its stages in order", async () => {
    readBackupFile.mockResolvedValue({ type: "backup", data: { schemaVersion: 2, settings: {}, collections: COLLECTIONS } });
    const stages: string[] = [];

    await importFile("backup.zip", IMPORT_EVERYTHING, ({ stage }) => {
      if (stages[stages.length - 1] !== stage) stages.push(stage);
    });

    expect(stages).toEqual(["reading", "parsing", "saving"]);
  });
});
