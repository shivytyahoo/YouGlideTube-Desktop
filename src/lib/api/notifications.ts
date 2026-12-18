import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { isTauriEnv } from "./env";
import { invokeBackend } from "./errors";

export interface NotificationRecord {
  id: number;
  videoId: string;
  title: string;
  channelId: string | null;
  channelName: string;
  thumbnailUrl: string | null;
  publishedText: string | null;
  kind: string;
  isRead: boolean;
  /** Unix epoch milliseconds. */
  createdAt: number;
  /** Stable entry id: the video id for uploads, the notification id for comment interactions. */
  entryId?: string | null;
  /** Who replied or liked, for comment interactions. */
  actorName?: string | null;
  /** The feed's short message, for comment interactions. */
  message?: string | null;
  /** The video the interaction is on, for video comment interactions. */
  targetVideoId?: string | null;
  /** The community post the interaction is on, for post comment interactions. */
  targetPostId?: string | null;
  /** The comment the interaction is on, when the feed names it. */
  targetCommentId?: string | null;
  /** The post owner's channel, resolved at tap time for post interactions. */
  targetChannelId?: string | null;
  /** The actor's avatar, for comment interactions. */
  actorAvatarUrl?: string | null;
}

/** What a native toast tap carries: the notification's target, as a JSON object. */
export interface NotificationActivation {
  videoId?: string;
  postId?: string;
  commentId?: string;
  entryId?: string;
  kind?: string;
}

/** Event name emitted by the Rust poll worker when new notifications land. */
const NEW_NOTIFICATIONS_EVENT = "notifications://new";
/** Emitted with a JSON activation object when the user clicks a native system toast. */
const ACTIVATE_NOTIFICATION_EVENT = "notifications://activate";

export async function getNotifications(limit = 200): Promise<NotificationRecord[]> {
  if (!(await isTauriEnv())) return [];
  return invokeBackend<NotificationRecord[]>("get_notifications", { limit });
}

export async function getUnreadNotificationCount(): Promise<number> {
  if (!(await isTauriEnv())) return 0;
  return invokeBackend<number>("get_unread_notification_count");
}

/** Marks the one notification the user tapped as read. */
export async function markNotificationRead(id: number): Promise<void> {
  if (!(await isTauriEnv())) return;
  return invokeBackend<void>("mark_notification_read", { id });
}

export async function markAllNotificationsRead(): Promise<void> {
  if (!(await isTauriEnv())) return;
  return invokeBackend<void>("mark_all_notifications_read");
}

export async function deleteNotification(id: number): Promise<void> {
  if (!(await isTauriEnv())) return;
  return invokeBackend<void>("delete_notification", { id });
}

/** Puts a removed notification back, for Undo. */
export async function restoreNotification(notification: NotificationRecord): Promise<void> {
  if (!(await isTauriEnv())) return;
  return invokeBackend<void>("restore_notification", { notification });
}

/** "Remind me" on an upcoming video; lands in the inbox when the video starts. */
export interface UpcomingReminder {
  videoId: string;
  releaseTimeMs: number;
  title: string;
  channelName: string;
  channelId: string | null;
  thumbnailUrl: string | null;
}

export async function getUpcomingReminders(): Promise<UpcomingReminder[]> {
  if (!(await isTauriEnv())) return [];
  return invokeBackend<UpcomingReminder[]>("get_upcoming_reminders");
}

export async function setUpcomingReminder(reminder: UpcomingReminder): Promise<void> {
  if (!(await isTauriEnv())) return;
  return invokeBackend<void>("set_upcoming_reminder", { reminder });
}

export async function cancelUpcomingReminder(videoId: string): Promise<void> {
  if (!(await isTauriEnv())) return;
  return invokeBackend<void>("cancel_upcoming_reminder", { videoId });
}

export async function clearNotifications(): Promise<void> {
  if (!(await isTauriEnv())) return;
  return invokeBackend<void>("clear_notifications");
}

/** Manually triggers a subscription check; resolves with the count created. */
export async function checkSubscriptionsNow(): Promise<number> {
  if (!(await isTauriEnv())) return 0;
  return invokeBackend<number>("check_subscriptions_now");
}

/** Manually triggers a comment-interaction check; inbox-only, never a native toast. */
export async function checkCommentInteractionsNow(): Promise<number> {
  if (!(await isTauriEnv())) return 0;
  return invokeBackend<number>("check_comment_interactions_now");
}


export async function onNewNotifications(
  callback: (notifications: NotificationRecord[]) => void,
): Promise<UnlistenFn> {
  if (!(await isTauriEnv())) return () => {};
  return listen<NotificationRecord[]>(NEW_NOTIFICATIONS_EVENT, (event) => {
    callback(event.payload ?? []);
  });
}

/** Fires when the user clicks a native system toast; the payload names the tap target. */
export async function onNotificationActivated(
  callback: (activation: NotificationActivation) => void,
): Promise<UnlistenFn> {
  if (!(await isTauriEnv())) return () => {};
  return listen<string>(ACTIVATE_NOTIFICATION_EVENT, (event) => {
    const payload = event.payload ?? "";
    if (!payload) return;
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(payload);
    } catch {
      // A toast from before the JSON payload still carries a plain video id.
    }
    if (parsed && typeof parsed === "object") {
      callback(parsed as NotificationActivation);
    } else {
      callback({ videoId: payload });
    }
  });
}
