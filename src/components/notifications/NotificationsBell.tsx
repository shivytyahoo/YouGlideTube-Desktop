import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Bell, BellOff, Clock3, RefreshCw, X } from "lucide-react";
import { IconButton } from "../ui/IconButton";
import { AnchoredPortalMenu, type MenuAnchor } from "../ui/AnchoredPortalMenu";
import { useNotificationStore } from "../../store/useNotificationStore";
import {
  onNewNotifications,
  onNotificationActivated,
  type NotificationRecord,
} from "../../lib/api/notifications";
import { postAuthorChannelId } from "../../lib/api/youtube";
import { useProxiedImageUrl } from "../../lib/useProxiedImageUrl";
import { prefetchStreamInfo } from "../../lib/streamResolution";
import { getString } from "../../lib/i18n/index";
import {
  BUCKET_TITLES,
  groupNotifications,
  notificationKindLabel,
  notificationRoute,
  notificationTimeLabel,
} from "../../lib/notificationGrouping";
import { showSaveFailedToast, showSaveToast } from "../../lib/saveToast";
import { useUiStore } from "../../store/useUiStore";
import { usePlayerStore } from "../../store/usePlayerStore";
import { useUpcomingReminderStore } from "../../store/useUpcomingReminderStore";
import { useWatchLaterStore } from "../../store/useWatchLaterStore";
import type { VideoSummary } from "../../types/video";
import { alignToEnd } from "../../lib/direction";
import { joinIsolated } from "../../lib/direction";

/** The fields opening a notification needs: a full inbox record, or the
 * toast activation's own target when the record is not in the list. */
interface NotificationTarget {
  kind: string;
  videoId: string;
  targetPostId?: string | null;
  targetCommentId?: string | null;
  targetChannelId?: string | null;
}

function NotificationThumbnail({ src, alt }: { src: string | null; alt: string }) {
  const imageSrc = useProxiedImageUrl(src);
  if (!imageSrc) {
    return <div className="h-full w-full bg-surface-container-highest" />;
  }
  return <img src={imageSrc} alt={alt} className="h-full w-full object-cover" loading="lazy" />;
}

function notificationVideo(notification: NotificationRecord): VideoSummary {
  return {
    id: notification.videoId,
    title: notification.title,
    channelName: notification.channelName,
    channelId: notification.channelId,
    thumbnailUrl: notification.thumbnailUrl,
    publishedText: notification.publishedText,
  };
}

function NotificationItem({
  notification,
  onOpen,
  onDismiss,
  onSave,
}: {
  notification: NotificationRecord;
  onOpen: (notification: NotificationRecord) => void;
  onDismiss: (notification: NotificationRecord) => void;
  onSave: (notification: NotificationRecord) => void;
}) {
  const kindLabel = notificationKindLabel(notification.kind);
  // A post interaction has no video to save; the save button stays hidden for it.
  const canSave = notification.kind !== "POST_REPLY" && notification.kind !== "POST_LIKE";
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onOpen(notification)}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          onOpen(notification);
        }
      }}
      className={`group flex cursor-pointer items-start gap-3 px-3 py-2.5 transition-colors duration-200 ease-out hover:bg-surface-container ${
        notification.isRead ? "" : "bg-[var(--color-primary)]/5"
      }`}
    >
      <div className="relative aspect-video w-24 shrink-0 overflow-hidden rounded-lg bg-surface-container-high">
        <NotificationThumbnail src={notification.thumbnailUrl} alt={notification.title} />
      </div>

      <div className="min-w-0 flex-1">
        <p dir="auto"
          className={`line-clamp-2 text-sm text-chrome-neutral-100 ${
            notification.isRead ? "font-normal" : "font-semibold"
          }`}
        >
          {notification.title}
        </p>
        <p className="mt-1 line-clamp-1 text-xs text-chrome-neutral-400">
          {joinIsolated([notification.channelName, kindLabel, notificationTimeLabel(notification.createdAt)])}
        </p>
      </div>

      <div className="flex shrink-0 items-center gap-1.5 self-center">
        {!notification.isRead && (
          <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--color-primary)]" aria-hidden />
        )}
        {canSave && (
          <button
            type="button"
            title={getString("notifications_save_to_watch_later")}
            aria-label={getString("notifications_save_to_watch_later")}
            onClick={(event) => {
              event.stopPropagation();
              onSave(notification);
            }}
            className="grid h-7 w-7 place-items-center rounded-full text-chrome-neutral-500 opacity-0 transition-colors duration-200 ease-out hover:bg-surface-container-highest hover:text-chrome-neutral-200 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary group-hover:opacity-100"
          >
            <Clock3 size={15} />
          </button>
        )}
        <button
          type="button"
          title={getString("notifications_dismiss")}
          aria-label={getString("notifications_dismiss")}
          onClick={(event) => {
            event.stopPropagation();
            onDismiss(notification);
          }}
          className="grid h-7 w-7 place-items-center rounded-full text-chrome-neutral-500 opacity-0 transition-colors duration-200 ease-out hover:bg-surface-container-highest hover:text-chrome-neutral-200 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary group-hover:opacity-100"
        >
          <X size={15} />
        </button>
      </div>
    </div>
  );
}

export function NotificationsBell() {
  const navigate = useNavigate();
  const wrapRef = useRef<HTMLDivElement>(null);
  const [anchor, setAnchor] = useState<MenuAnchor | null>(null);

  const notifications = useNotificationStore((state) => state.notifications);
  const notificationsRef = useRef(notifications);
  notificationsRef.current = notifications;
  const unreadCount = useNotificationStore((state) => state.unreadCount);
  const loadNotifications = useNotificationStore((state) => state.loadNotifications);
  const prependNotifications = useNotificationStore((state) => state.prependNotifications);
  const markRead = useNotificationStore((state) => state.markRead);
  const checkNow = useNotificationStore((state) => state.checkNow);
  const refreshIfStale = useNotificationStore((state) => state.refreshIfStale);
  const checking = useNotificationStore((state) => state.checking);
  const removeNotification = useNotificationStore((state) => state.removeNotification);
  const restoreRemoved = useNotificationStore((state) => state.restoreRemoved);
  const clearAll = useNotificationStore((state) => state.clearAll);
  const markAllRead = useNotificationStore((state) => state.markAllRead);
  const showToast = useUiStore((state) => state.showToast);
  const loadReminders = useUpcomingReminderStore((state) => state.load);
  const forgetReminders = useUpcomingReminderStore((state) => state.forget);

  useEffect(() => {
    void loadNotifications();
    void loadReminders();
    let unlisten: (() => void) | undefined;
    let active = true;
    void onNewNotifications((records) => {
      prependNotifications(records);
      forgetReminders(records.filter((record) => record.kind === "UPCOMING_LIVE").map((record) => record.videoId));
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [loadNotifications, loadReminders, forgetReminders, prependNotifications]);

  // Opens what a notification is about: a video (on the comment, for a
  // comment interaction), or a community post's comments. A post's owner
  // channel is resolved at tap time when the record does not carry it; false
  // when the target cannot be opened, and the caller stays put then.
  const openNotification = useCallback(
    async (target: NotificationTarget): Promise<boolean> => {
      if (target.kind === "POST_REPLY" || target.kind === "POST_LIKE") {
        const postId = target.targetPostId;
        if (!postId) return false;
        let channelId = target.targetChannelId ?? null;
        if (!channelId) {
          try {
            channelId = await postAuthorChannelId(postId);
          } catch (error) {
            console.error("Failed to resolve the post's author channel", error);
            return false;
          }
        }
        if (!channelId) return false;
        usePlayerStore.getState().requestPostComments(channelId, postId, target.targetCommentId ?? null);
        navigate(`/channel/${channelId}`);
        return true;
      }
      const route = notificationRoute(target);
      if (route === null || !target.videoId) return false;
      if (target.kind === "VIDEO_REPLY" || target.kind === "VIDEO_LIKE") {
        usePlayerStore.getState().requestCommentsOpen(target.videoId, target.targetCommentId ?? null);
      }
      if (target.videoId) prefetchStreamInfo(target.videoId);
      navigate(route);
      return true;
    },
    [navigate],
  );

  // Clicking a native system toast opens the notification's target in the app;
  // the tap is what clears its badge.
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let active = true;
    void onNotificationActivated((activation) => {
      const notification = notificationsRef.current.find(
        (item) =>
          (activation.entryId !== undefined && item.entryId === activation.entryId) ||
          (activation.videoId !== undefined && item.videoId === activation.videoId),
      );
      if (notification) void markRead(notification.id);
      void openNotification({
        kind: activation.kind ?? notification?.kind ?? "NEW_VIDEO",
        videoId: activation.videoId ?? notification?.videoId ?? "",
        targetPostId: activation.postId ?? notification?.targetPostId ?? null,
        targetCommentId: activation.commentId ?? notification?.targetCommentId ?? null,
        targetChannelId: notification?.targetChannelId ?? null,
      });
    }).then((fn) => {
      if (active) unlisten = fn;
      else fn();
    });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [markRead, openNotification]);

  const open = anchor !== null;

  const closePanel = useCallback(() => {
    setAnchor(null);
  }, []);

  const toggle = useCallback(() => {
    if (open) {
      closePanel();
      return;
    }
    // Opening the bell fetches fresh videos itself, at most every 5 minutes.
    void refreshIfStale();
    const rect = wrapRef.current?.getBoundingClientRect();
    if (rect) setAnchor({ top: rect.bottom + 8, ...alignToEnd(rect) });
  }, [open, closePanel, refreshIfStale]);

  const handleOpen = useCallback(
    (notification: NotificationRecord) => {
      // Tapping a notification to watch it is what clears its badge.
      void markRead(notification.id);
      void openNotification(notification).then((opened) => {
        if (opened) closePanel();
        else showToast({ message: getString("notifications_post_open_failed"), variant: "error" });
      });
    },
    [closePanel, markRead, openNotification, showToast],
  );

  const handleRefresh = useCallback(async () => {
    if (!(await checkNow())) {
      showToast({ message: getString("notifications_refresh_failed"), variant: "error" });
    }
  }, [checkNow, showToast]);

  const handleDismiss = useCallback(
    (notification: NotificationRecord) => {
      void removeNotification(notification.id);
      useUiStore.getState().showToast({
        message: getString("notifications_removed"),
        actions: [{ label: getString("undo"), onSelect: () => void restoreRemoved(notification) }],
      });
    },
    [removeNotification, restoreRemoved],
  );

  const handleSave = useCallback(async (notification: NotificationRecord) => {
    const video = notificationVideo(notification);
    const watchLater = useWatchLaterStore.getState();
    const item = { title: video.title, image: video.thumbnailUrl, shape: "landscape" as const };
    const destination = { kind: "watchLater" as const };
    try {
      await watchLater.add(video);
      showSaveToast({ destination, item, undo: () => watchLater.remove(video.id) });
    } catch (error) {
      console.error("Failed to save the notification's video", error);
      showSaveFailedToast({ destination, item });
    }
  }, []);

  const groups = useMemo(() => groupNotifications(notifications), [notifications]);
  const badge = unreadCount > 9 ? "9+" : String(unreadCount);

  return (
    <>
      <div className="relative" ref={wrapRef}>
        <IconButton
          title={getString("notifications_title")}
          onClick={toggle}
          aria-haspopup="menu"
          aria-expanded={open}
        >
          <Bell />
        </IconButton>
        {unreadCount > 0 && (
          <span className="pointer-events-none absolute end-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--color-primary)] px-1 text-[10px] font-semibold leading-none text-[var(--color-on-primary)]">
            {badge}
          </span>
        )}
      </div>

      {open && anchor && (
        <AnchoredPortalMenu
          anchor={anchor}
          onClose={closePanel}
          closeOnScroll={false}
          className="z-[70] flex max-h-[70vh] w-[22rem] flex-col overflow-hidden rounded-2xl border border-chrome-neutral-800 bg-surface-container-high"
        >
          <div className="flex items-center justify-between border-b border-chrome-neutral-800 px-4 py-3">
            <h2 className="text-base font-medium text-chrome-neutral-200">
              {getString("notifications_title")}
            </h2>
            <div className="flex items-center gap-1">
              <button
                type="button"
                title={getString("notifications_refresh")}
                aria-label={getString("notifications_refresh")}
                onClick={() => void handleRefresh()}
                disabled={checking}
                className="grid h-7 w-7 place-items-center rounded-full text-chrome-neutral-400 transition-colors duration-200 ease-out hover:bg-surface-container-highest hover:text-chrome-neutral-200 disabled:opacity-50"
              >
                <RefreshCw size={15} className={checking ? "animate-spin" : undefined} />
              </button>
              {unreadCount > 0 && (
                <button
                  type="button"
                  onClick={() => void markAllRead()}
                  className="rounded-full px-2 py-1 text-xs font-medium text-chrome-neutral-400 transition-colors duration-200 ease-out hover:bg-surface-container-highest hover:text-chrome-neutral-200"
                >
                  {getString("notifications_mark_all_read")}
                </button>
              )}
              {notifications.length > 0 && (
                <button
                  type="button"
                  onClick={() => void clearAll()}
                  className="rounded-full px-2 py-1 text-xs font-medium text-chrome-neutral-400 transition-colors duration-200 ease-out hover:bg-surface-container-highest hover:text-chrome-neutral-200"
                >
                  {getString("notifications_clear_all")}
                </button>
              )}
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto">
            {notifications.length === 0 ? (
              <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
                <BellOff className="mb-3 text-chrome-neutral-600" size={32} />
                <h3 className="text-sm font-medium text-chrome-neutral-200">
                  {getString("notifications_empty_title")}
                </h3>
                <p className="mt-1 max-w-[16rem] text-xs text-chrome-neutral-400">
                  {getString("notifications_empty_body")}
                </p>
              </div>
            ) : (
              groups.map((group) => (
                <section key={group.key}>
                  <div className="sticky top-0 z-10 bg-surface-container-high px-4 py-2 text-xs font-semibold uppercase tracking-widest text-chrome-neutral-500">
                    {getString(BUCKET_TITLES[group.key])}
                  </div>
                  <div className="divide-y divide-chrome-neutral-800/60">
                    {group.items.map((notification) => (
                      <NotificationItem
                        key={notification.id}
                        notification={notification}
                        onOpen={handleOpen}
                        onDismiss={handleDismiss}
                        onSave={(item) => void handleSave(item)}
                      />
                    ))}
                  </div>
                </section>
              ))
            )}
          </div>
        </AnchoredPortalMenu>
      )}
    </>
  );
}

export default NotificationsBell;
