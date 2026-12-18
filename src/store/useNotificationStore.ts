import { create } from "zustand";
import { getSetting, setSetting } from "../lib/api/db";
import {
  checkCommentInteractionsNow,
  checkSubscriptionsNow,
  clearNotifications,
  deleteNotification,
  getNotifications,
  getUnreadNotificationCount,
  markAllNotificationsRead,
  markNotificationRead,
  restoreNotification,
  type NotificationRecord,
} from "../lib/api/notifications";

const CHANNEL_NOTIFICATIONS_KEY = "subscription_notifications";
/** Opening the bell refreshes at most this often, as Android does. */
const AUTO_REFRESH_MIN_MS = 5 * 60 * 1000;

/** The master switch and the New Videos toggle gate a check, as Android's refresh does. */
async function notificationsCheckAllowed(): Promise<boolean> {
  const [master, newVideos] = await Promise.all([
    getSetting("notifications_enabled"),
    getSetting("notif_new_videos_enabled"),
  ]);
  return master !== "false" && newVideos !== "false";
}

/** The master switch and the Comment Activity toggle gate a comment check. The
 * toggle defaults off, so a missing key must not run it — unlike the
 * subscription gate above, an unreadable setting here means "no". */
async function commentInteractionsCheckAllowed(): Promise<boolean> {
  const [master, commentInteractions] = await Promise.all([
    getSetting("notifications_enabled"),
    getSetting("notif_comment_interactions_enabled"),
  ]);
  return master !== "false" && commentInteractions === "true";
}

interface NotificationState {
  notifications: NotificationRecord[];
  unreadCount: number;
  loading: boolean;
  loaded: boolean;
  /** Last time a subscription check ran; opening the bell refreshes at most every 5 minutes. */
  lastCheckedAt: number | null;
  checking: boolean;

  channelNotifications: Record<string, boolean>;
  channelPrefsLoaded: boolean;

  loadNotifications: () => Promise<void>;
  refreshUnreadCount: () => Promise<void>;
  prependNotifications: (records: NotificationRecord[]) => void;
  /** Tapping a notification to watch it is what clears its badge. */
  markRead: (id: number) => Promise<void>;
  removeNotification: (id: number) => Promise<void>;
  /** Undoes a removal, in its old place. */
  restoreRemoved: (notification: NotificationRecord) => Promise<void>;
  clearAll: () => Promise<void>;
  markAllRead: () => Promise<void>;
  /** Runs a subscription check now and reloads the inbox; false when it could not run. */
  checkNow: () => Promise<boolean>;
  /** A check on open, at most once per `AUTO_REFRESH_MIN_MS`. */
  refreshIfStale: () => Promise<void>;

  loadChannelPreferences: () => Promise<void>;
  isChannelNotificationEnabled: (channelId: string) => boolean;
  setChannelNotification: (channelId: string, enabled: boolean) => Promise<void>;
}

function cleanChannelId(channelId: string) {
  return channelId.replace("channel:", "");
}

async function persistChannelPreferences(prefs: Record<string, boolean>) {
  await setSetting(CHANNEL_NOTIFICATIONS_KEY, JSON.stringify(prefs));
}

export const useNotificationStore = create<NotificationState>((set, get) => ({
  notifications: [],
  unreadCount: 0,
  loading: false,
  loaded: false,
  lastCheckedAt: null,
  checking: false,
  channelNotifications: {},
  channelPrefsLoaded: false,

  loadNotifications: async () => {
    set({ loading: true });
    try {
      const [notifications, unreadCount] = await Promise.all([
        getNotifications(),
        getUnreadNotificationCount(),
      ]);
      set({ notifications, unreadCount, loading: false, loaded: true });
    } catch (error) {
      console.error("Failed to load notifications", error);
      set({ loading: false, loaded: true });
    }
  },

  refreshUnreadCount: async () => {
    try {
      const unreadCount = await getUnreadNotificationCount();
      set({ unreadCount });
    } catch (error) {
      console.error("Failed to refresh unread notification count", error);
    }
  },

  prependNotifications: (records) => {
    if (records.length === 0) return;
    const { notifications } = get();
    const existingIds = new Set(notifications.map((item) => item.id));
    const fresh = records.filter((record) => !existingIds.has(record.id));
    if (fresh.length === 0) return;
    set({
      notifications: [...fresh, ...notifications],
      unreadCount: get().unreadCount + fresh.filter((record) => !record.isRead).length,
    });
  },

  markRead: async (id) => {
    const target = get().notifications.find((item) => item.id === id);
    if (!target || target.isRead) return;
    set({
      notifications: get().notifications.map((item) =>
        item.id === id ? { ...item, isRead: true } : item,
      ),
      unreadCount: Math.max(0, get().unreadCount - 1),
    });
    try {
      await markNotificationRead(id);
    } catch (error) {
      console.error("Failed to mark notification read", error);
      await get().loadNotifications();
    }
  },

  checkNow: async () => {
    if (get().checking) return false;
    const [subscriptionsAllowed, commentsAllowed] = await Promise.all([
      notificationsCheckAllowed().catch(() => true),
      commentInteractionsCheckAllowed().catch(() => false),
    ]);
    if (!subscriptionsAllowed && !commentsAllowed) return false;
    set({ checking: true });
    try {
      // The two checks run on their own gates: a comment check never rides
      // on the subscription gate, and neither blocks the other.
      if (subscriptionsAllowed) await checkSubscriptionsNow();
      if (commentsAllowed) await checkCommentInteractionsNow();
      await get().loadNotifications();
      set({ lastCheckedAt: Date.now() });
      return true;
    } catch (error) {
      console.error("Failed to check subscriptions", error);
      return false;
    } finally {
      set({ checking: false });
    }
  },

  refreshIfStale: async () => {
    const lastCheckedAt = get().lastCheckedAt;
    if (lastCheckedAt !== null && Date.now() - lastCheckedAt < AUTO_REFRESH_MIN_MS) return;
    await get().checkNow();
  },

  removeNotification: async (id) => {
    const previous = get().notifications;
    const target = previous.find((item) => item.id === id);
    set({
      notifications: previous.filter((item) => item.id !== id),
      unreadCount: target && !target.isRead ? Math.max(0, get().unreadCount - 1) : get().unreadCount,
    });
    try {
      await deleteNotification(id);
    } catch (error) {
      console.error("Failed to delete notification", error);
      set({ notifications: previous });
      await get().refreshUnreadCount();
    }
  },

  restoreRemoved: async (notification) => {
    const previous = get().notifications;
    if (previous.some((item) => item.id === notification.id)) return;
    set({
      notifications: [...previous, notification].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id),
      unreadCount: get().unreadCount + (notification.isRead ? 0 : 1),
    });
    try {
      await restoreNotification(notification);
    } catch (error) {
      console.error("Failed to restore notification", error);
      set({ notifications: previous });
      await get().refreshUnreadCount();
    }
  },

  markAllRead: async () => {
    const previous = get().notifications;
    const previousUnread = get().unreadCount;
    set({
      notifications: previous.map((item) => (item.isRead ? item : { ...item, isRead: true })),
      unreadCount: 0,
    });
    try {
      await markAllNotificationsRead();
    } catch (error) {
      console.error("Failed to mark all notifications read", error);
      set({ notifications: previous, unreadCount: previousUnread });
    }
  },

  clearAll: async () => {
    const previous = get().notifications;
    set({ notifications: [], unreadCount: 0 });
    try {
      await clearNotifications();
    } catch (error) {
      console.error("Failed to clear notifications", error);
      set({ notifications: previous });
      await get().refreshUnreadCount();
    }
  },

  loadChannelPreferences: async () => {
    try {
      const json = await getSetting(CHANNEL_NOTIFICATIONS_KEY);
      const prefs = json ? (JSON.parse(json) as Record<string, boolean>) : {};
      set({ channelNotifications: prefs, channelPrefsLoaded: true });
    } catch (error) {
      console.error("Failed to load channel notification preferences", error);
      set({ channelNotifications: {}, channelPrefsLoaded: true });
    }
  },

  isChannelNotificationEnabled: (channelId) => {
    return get().channelNotifications[cleanChannelId(channelId)] !== false;
  },

  setChannelNotification: async (channelId, enabled) => {
    // Writing before the saved prefs load would persist a map missing every
    // other channel's choice.
    if (!get().channelPrefsLoaded) await get().loadChannelPreferences();
    const previous = get().channelNotifications;
    const cleanId = cleanChannelId(channelId);
    const next = { ...previous };
    if (enabled) {
      delete next[cleanId];
    } else {
      next[cleanId] = false;
    }
    set({ channelNotifications: next });
    try {
      await persistChannelPreferences(next);
    } catch (error) {
      console.error("Failed to persist channel notification preference", error);
      set({ channelNotifications: previous });
    }
  },
}));
