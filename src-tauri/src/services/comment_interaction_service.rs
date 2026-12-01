//! The comment-interaction check the app never had: the notifications inbox
//! feed runs on the subscription poll's interval and announces only the
//! replies and likes to the user's own comments it has not seen before. The
//! first non-empty page only seeds the seen set — announcing the whole
//! backlog on first run would spam every interaction the account already
//! carries — and a burst of likes on one comment posts at most
//! [`MAX_COMMENT_NOTIFICATIONS_PER_CHECK`] system notifications per check,
//! the rest landing in the inbox only.
//!
//! There is no background worker on desktop: the check runs only while the
//! app is running, on the poll loop's interval, and on a manual refresh.

use std::collections::HashSet;

use tauri::{AppHandle, Manager};

use crate::api::innertube::extractors::notifications_inbox::{
    CommentInteractionItem, CommentInteractionKind,
};
use crate::db;
use crate::errors::AppResult;
use crate::services::notification_service::{
    KIND_POST_LIKE, KIND_POST_REPLY, KIND_VIDEO_LIKE, KIND_VIDEO_REPLY, PendingNotification,
    deliver,
};
use crate::services::youtube_service::YoutubeService;

/// Seen notification ids kept across checks, so an interaction that drops off
/// the feed page and comes back later is never "fresh" again.
const MAX_SEEN_IDS: usize = 2000;

/// Baseline for the first check after the recency rule lands: only
/// interactions from the last 48 hours count as new. Later checks use the
/// actual last-check time.
const RECENT_WINDOW_MS: i64 = 48 * 3_600_000;

/// One burst of likes on the same comment must not buzz once per like: at
/// most this many fresh interactions post a system notification per check.
/// The rest still land in the inbox, visible without a buzz.
pub const MAX_COMMENT_NOTIFICATIONS_PER_CHECK: usize = 5;

const KEY_MASTER_ENABLED: &str = "notifications_enabled";
const KEY_COMMENT_INTERACTIONS_ENABLED: &str = "notif_comment_interactions_enabled";
const KEY_SEEN_IDS: &str = "comment_interaction_seen_ids";
const KEY_SEEDED: &str = "comment_interaction_check_seeded";
const KEY_LAST_CHECK_MS: &str = "comment_interaction_last_check_ms";

fn now_millis() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// The Comment Activity toggle gates this check, and it defaults OFF — a
/// missing key must not notify. The master switch defaults on, as elsewhere.
async fn comment_interactions_enabled(pool: &sqlx::SqlitePool) -> bool {
    if matches!(
        db::settings::get_setting(pool, KEY_MASTER_ENABLED).await,
        Ok(Some(ref value)) if value == "false"
    ) {
        return false;
    }
    matches!(
        db::settings::get_setting(pool, KEY_COMMENT_INTERACTIONS_ENABLED).await,
        Ok(Some(ref value)) if value == "true"
    )
}

async fn load_seen_ids(pool: &sqlx::SqlitePool) -> HashSet<String> {
    let Ok(Some(json)) = db::settings::get_setting(pool, KEY_SEEN_IDS).await else {
        return HashSet::new();
    };
    serde_json::from_str::<Vec<String>>(&json)
        .unwrap_or_default()
        .into_iter()
        .collect()
}

async fn load_seeded(pool: &sqlx::SqlitePool) -> bool {
    matches!(
        db::settings::get_setting(pool, KEY_SEEDED).await,
        Ok(Some(ref value)) if value == "true"
    )
}

async fn load_last_check_ms(pool: &sqlx::SqlitePool) -> Option<i64> {
    db::settings::get_setting(pool, KEY_LAST_CHECK_MS)
        .await
        .ok()
        .flatten()
        .and_then(|value| value.trim().parse().ok())
}

/// The seen set only grows, capped at [`MAX_SEEN_IDS`]: replacing it with
/// the current page would let an interaction that dropped off the feed and
/// came back look fresh again.
#[must_use]
pub(crate) fn merge_seen_ids(seen: &HashSet<String>, current: &HashSet<String>) -> Vec<String> {
    let mut merged: Vec<String> = seen.union(current).cloned().collect();
    merged.truncate(MAX_SEEN_IDS);
    merged
}

/// The seen set only grows, capped at [`MAX_SEEN_IDS`]; every successful
/// fetch also stamps the last-check time, seed runs included.
async fn save_check_state(
    pool: &sqlx::SqlitePool,
    current_ids: &HashSet<String>,
    seen: &HashSet<String>,
    now_ms: i64,
) -> AppResult<()> {
    let merged = merge_seen_ids(seen, current_ids);
    db::settings::set_setting(pool, KEY_SEEN_IDS, &serde_json::to_string(&merged)?).await?;
    db::settings::set_setting(pool, KEY_SEEDED, "true").await?;
    db::settings::set_setting(pool, KEY_LAST_CHECK_MS, &now_ms.to_string()).await?;
    Ok(())
}

/// Parses the feed's relative send time ("2 hours ago", "3 days ago",
/// "Streamed 1 week ago") into an approximate epoch; anything unrecognised
/// falls back to now, so it stays fresh — only a provably old interaction is
/// filtered out.
#[must_use]
pub(crate) fn parse_relative_published_time(text: &str, now_ms: i64) -> i64 {
    let trimmed = text.trim();
    let trimmed = trimmed
        .strip_prefix("Streamed ")
        .unwrap_or(trimmed)
        .trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("just now") {
        return now_ms;
    }
    let mut parts = trimmed.split_whitespace();
    let Some(amount) = parts.next().and_then(|amount| amount.parse::<i64>().ok()) else {
        return now_ms;
    };
    let Some(unit) = parts.next().map(str::to_lowercase) else {
        return now_ms;
    };
    let unit = unit.strip_suffix('s').unwrap_or(&unit);
    if parts.next() != Some("ago") {
        return now_ms;
    }
    let unit_ms = match unit {
        "second" => 1_000,
        "minute" => 60_000,
        "hour" => 3_600_000,
        "day" => 86_400_000,
        "week" => 7 * 86_400_000,
        "month" => 30 * 86_400_000,
        "year" => 365 * 86_400_000,
        _ => return now_ms,
    };
    (now_ms - amount * unit_ms).max(0)
}

/// The fresh interactions of a page: never seen, and sent since the last
/// successful check.
#[must_use]
pub(crate) fn select_fresh_items<'a>(
    items: &'a [CommentInteractionItem],
    seen: &HashSet<String>,
    last_check_ms: i64,
    now_ms: i64,
) -> Vec<&'a CommentInteractionItem> {
    items
        .iter()
        .filter(|item| !seen.contains(&item.notification_id))
        .filter(|item| {
            parse_relative_published_time(item.sent_text.as_deref().unwrap_or(""), now_ms)
                >= last_check_ms
        })
        .collect()
}

fn to_pending(item: &CommentInteractionItem) -> PendingNotification {
    let kind = match item.kind {
        CommentInteractionKind::VideoReply => KIND_VIDEO_REPLY,
        CommentInteractionKind::VideoLike => KIND_VIDEO_LIKE,
        CommentInteractionKind::PostReply => KIND_POST_REPLY,
        CommentInteractionKind::PostLike => KIND_POST_LIKE,
    };
    PendingNotification {
        // A post interaction has no video; `video_id` stays populated with
        // the target video id, or empty for posts.
        video_id: item.target_video_id.clone().unwrap_or_default(),
        title: item.message.clone(),
        channel_id: None,
        channel_name: item.actor_name.clone(),
        thumbnail_url: item
            .target_video_id
            .as_ref()
            .map(|video_id| format!("https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"))
            .or_else(|| item.actor_avatar_url.clone()),
        published_text: item.sent_text.clone(),
        kind,
        entry_id: Some(item.notification_id.clone()),
        actor_name: Some(item.actor_name.clone()),
        message: Some(item.message.clone()),
        target_video_id: item.target_video_id.clone(),
        target_post_id: item.target_post_id.clone(),
        target_comment_id: item.target_comment_id.clone(),
        // The post owner's channel is resolved at tap time, not here.
        target_channel_id: None,
        actor_avatar_url: item.actor_avatar_url.clone(),
    }
}

/// The one comment-interaction check, shared by the poll loop and the manual
/// refresh: it runs the notifications inbox feed and returns the fresh
/// interactions as pending inbox entries. Posting the system notifications
/// stays with the caller — a manual refresh must not buzz — and the first
/// non-empty page only seeds the seen set, so neither caller can spam the
/// whole backlog. Only items the parser fully described (actor, action,
/// target) can be fresh at all; anything else never reaches this list.
/// Signed out, a failed feed or an empty page all return an empty list and
/// leave the state untouched; the next cycle retries.
pub async fn collect_fresh_comment_interactions(
    app: &AppHandle,
    pool: &sqlx::SqlitePool,
) -> AppResult<Vec<PendingNotification>> {
    let yt = app.state::<YoutubeService>();
    if !yt.is_signed_in() {
        tracing::info!("Signed out, skipping comment interaction check");
        return Ok(Vec::new());
    }
    let page = match yt.browse_notifications().await {
        Ok(page) => page,
        Err(error) => {
            tracing::warn!(%error, "Notifications feed failed, next cycle retries");
            return Ok(Vec::new());
        }
    };
    let now = now_millis();
    let current_ids: HashSet<String> = page
        .items
        .iter()
        .map(|item| item.notification_id.clone())
        .collect();
    if current_ids.is_empty() {
        tracing::info!("Notifications feed empty, leaving state untouched");
        return Ok(Vec::new());
    }
    let seen = load_seen_ids(pool).await;
    if !load_seeded(pool).await {
        save_check_state(pool, &current_ids, &seen, now).await?;
        tracing::info!(
            count = current_ids.len(),
            "Seeded comment interaction seen set, not notifying"
        );
        return Ok(Vec::new());
    }
    let last_check = load_last_check_ms(pool)
        .await
        .filter(|last_check| *last_check > 0)
        .unwrap_or(now - RECENT_WINDOW_MS);
    let fresh = select_fresh_items(&page.items, &seen, last_check, now);
    let pending: Vec<PendingNotification> = fresh.iter().map(|item| to_pending(item)).collect();
    // Save state even when nothing is fresh: the check ran, so the next one
    // must not re-announce what this page already showed.
    save_check_state(pool, &current_ids, &seen, now).await?;
    tracing::info!(
        fresh = pending.len(),
        total = page.items.len(),
        "Fresh comment interactions"
    );
    Ok(pending)
}

/// One poll-loop pass: gates on the master switch and the Comment Activity
/// toggle, then delivers the fresh interactions with at most five native
/// toasts; the rest land in the inbox only.
pub async fn check_comment_interactions(
    app: &AppHandle,
    pool: &sqlx::SqlitePool,
) -> AppResult<usize> {
    if !comment_interactions_enabled(pool).await {
        return Ok(0);
    }
    let pending = collect_fresh_comment_interactions(app, pool).await?;
    deliver(
        app,
        pool,
        &pending,
        Some(MAX_COMMENT_NOTIFICATIONS_PER_CHECK),
    )
    .await
}

/// The manual refresh: the same check, inbox-only — it never posts a native toast.
pub async fn check_comment_interactions_inbox_only(
    app: &AppHandle,
    pool: &sqlx::SqlitePool,
) -> AppResult<usize> {
    if !comment_interactions_enabled(pool).await {
        return Ok(0);
    }
    let pending = collect_fresh_comment_interactions(app, pool).await?;
    deliver(app, pool, &pending, None).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::innertube::extractors::notifications_inbox::CommentInteractionItem;

    const NOW: i64 = 1_800_000_000_000;

    fn item(id: &str, sent_text: &str) -> CommentInteractionItem {
        CommentInteractionItem {
            notification_id: id.to_string(),
            kind: CommentInteractionKind::VideoReply,
            actor_name: "Alice".to_string(),
            message: "Alice replied to your comment".to_string(),
            target_video_id: Some("v1".to_string()),
            target_post_id: None,
            target_comment_id: None,
            target_title: None,
            actor_avatar_url: None,
            sent_text: Some(sent_text.to_string()),
        }
    }

    #[test]
    fn relative_times_parse_to_approximate_epochs() {
        assert_eq!(
            parse_relative_published_time("2 hours ago", NOW),
            NOW - 2 * 3_600_000
        );
        assert_eq!(
            parse_relative_published_time("Streamed 1 week ago", NOW),
            NOW - 7 * 86_400_000
        );
        assert_eq!(parse_relative_published_time("just now", NOW), NOW);
        assert_eq!(parse_relative_published_time("", NOW), NOW);
        assert_eq!(parse_relative_published_time("yesterday", NOW), NOW);
        assert_eq!(
            parse_relative_published_time("3 months ago", NOW),
            NOW - 3 * 30 * 86_400_000
        );
    }

    #[test]
    fn fresh_means_unseen_and_sent_since_the_last_check() {
        let items = [
            item("new", "1 hour ago"),
            item("seen", "1 hour ago"),
            item("old", "3 days ago"),
        ];
        let seen = HashSet::from(["seen".to_string()]);
        let fresh = select_fresh_items(&items, &seen, NOW - 48 * 3_600_000, NOW);
        assert_eq!(
            fresh
                .iter()
                .map(|item| item.notification_id.as_str())
                .collect::<Vec<_>>(),
            ["new"]
        );
    }

    #[test]
    fn an_unparseable_send_time_stays_fresh() {
        let items = [item("mystery", "some time")];
        let fresh = select_fresh_items(&items, &HashSet::new(), NOW - 1_000, NOW);
        assert_eq!(fresh.len(), 1);
    }

    #[test]
    fn the_seen_set_only_grows_and_is_capped() {
        let seen: HashSet<String> = ["a".to_string(), "b".to_string()].into_iter().collect();
        let current: HashSet<String> = ["b".to_string(), "c".to_string()].into_iter().collect();
        let mut merged = merge_seen_ids(&seen, &current);
        merged.sort();
        assert_eq!(merged, ["a", "b", "c"]);

        let seen: HashSet<String> = (0..MAX_SEEN_IDS).map(|i| format!("old-{i}")).collect();
        let current: HashSet<String> = ["new".to_string()].into_iter().collect();
        assert_eq!(merge_seen_ids(&seen, &current).len(), MAX_SEEN_IDS);
    }
}
