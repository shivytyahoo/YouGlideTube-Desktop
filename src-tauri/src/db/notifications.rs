use crate::errors::{AppError, AppResult};
use sqlx::{Row, SqlitePool};

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationRecord {
    pub id: i64,
    pub video_id: String,
    pub title: String,
    pub channel_id: Option<String>,
    pub channel_name: String,
    pub thumbnail_url: Option<String>,
    pub published_text: Option<String>,
    pub kind: String,
    pub is_read: bool,
    pub created_at: i64,
    /// Stable entry id: the video id for uploads, the notification id for comment interactions.
    #[serde(default)]
    pub entry_id: Option<String>,
    /// Who replied or liked, for comment interactions.
    #[serde(default)]
    pub actor_name: Option<String>,
    /// The feed's short message, for comment interactions.
    #[serde(default)]
    pub message: Option<String>,
    /// The video the interaction is on, for video comment interactions.
    #[serde(default)]
    pub target_video_id: Option<String>,
    /// The community post the interaction is on, for post comment interactions.
    #[serde(default)]
    pub target_post_id: Option<String>,
    /// The comment the interaction is on, when the feed names it.
    #[serde(default)]
    pub target_comment_id: Option<String>,
    /// The post owner's channel, resolved at tap time for post interactions.
    #[serde(default)]
    pub target_channel_id: Option<String>,
    /// The actor's avatar, for comment interactions.
    #[serde(default)]
    pub actor_avatar_url: Option<String>,
}

pub struct NewNotification {
    pub video_id: String,
    pub title: String,
    pub channel_id: Option<String>,
    pub channel_name: String,
    pub thumbnail_url: Option<String>,
    pub published_text: Option<String>,
    pub kind: &'static str,
    pub created_at: i64,
    pub entry_id: Option<String>,
    pub actor_name: Option<String>,
    pub message: Option<String>,
    pub target_video_id: Option<String>,
    pub target_post_id: Option<String>,
    pub target_comment_id: Option<String>,
    pub target_channel_id: Option<String>,
    pub actor_avatar_url: Option<String>,
}

/// The inbox never grows past this: Android's `MAX_INBOX_ENTRIES`, trimmed
/// on insert so the oldest rows leave as new ones arrive.
pub const MAX_INBOX_ENTRIES: i64 = 100;

pub async fn insert_notification(
    pool: &SqlitePool,
    notification: &NewNotification,
) -> AppResult<i64> {
    let result = sqlx::query(
        "INSERT INTO notifications
            (video_id, title, channel_id, channel_name, thumbnail_url, published_text, kind, is_read, created_at,
             entry_id, actor_name, message, target_video_id, target_post_id, target_comment_id, target_channel_id, actor_avatar_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&notification.video_id)
    .bind(&notification.title)
    .bind(&notification.channel_id)
    .bind(&notification.channel_name)
    .bind(&notification.thumbnail_url)
    .bind(&notification.published_text)
    .bind(notification.kind)
    .bind(notification.created_at)
    .bind(&notification.entry_id)
    .bind(&notification.actor_name)
    .bind(&notification.message)
    .bind(&notification.target_video_id)
    .bind(&notification.target_post_id)
    .bind(&notification.target_comment_id)
    .bind(&notification.target_channel_id)
    .bind(&notification.actor_avatar_url)
    .execute(pool)
    .await
    .map_err(AppError::from)?;

    // Trimming after the insert keeps the newest entries even when several
    // arrive in one burst with the same timestamp.
    sqlx::query(
        "DELETE FROM notifications
         WHERE id NOT IN (
            SELECT id FROM notifications
            ORDER BY created_at DESC, id DESC
            LIMIT ?
         )",
    )
    .bind(MAX_INBOX_ENTRIES)
    .execute(pool)
    .await
    .map_err(AppError::from)?;

    Ok(result.last_insert_rowid())
}

pub async fn list_notifications(
    pool: &SqlitePool,
    limit: i64,
) -> AppResult<Vec<NotificationRecord>> {
    let rows = sqlx::query(
        "SELECT id, video_id, title, channel_id, channel_name, thumbnail_url, published_text, kind, is_read, created_at,
                entry_id, actor_name, message, target_video_id, target_post_id, target_comment_id, target_channel_id, actor_avatar_url
         FROM notifications
         ORDER BY created_at DESC, id DESC
         LIMIT ?",
    )
    .bind(limit)
    .fetch_all(pool)
    .await
    .map_err(AppError::from)?;

    Ok(rows
        .into_iter()
        .map(|r| NotificationRecord {
            id: r.get::<i64, _>("id"),
            video_id: r.get::<String, _>("video_id"),
            title: r.get::<String, _>("title"),
            channel_id: r.get::<Option<String>, _>("channel_id"),
            channel_name: r.get::<String, _>("channel_name"),
            thumbnail_url: r.get::<Option<String>, _>("thumbnail_url"),
            published_text: r.get::<Option<String>, _>("published_text"),
            kind: r.get::<String, _>("kind"),
            is_read: r.get::<i64, _>("is_read") != 0,
            created_at: r.get::<i64, _>("created_at"),
            entry_id: r.get::<Option<String>, _>("entry_id"),
            actor_name: r.get::<Option<String>, _>("actor_name"),
            message: r.get::<Option<String>, _>("message"),
            target_video_id: r.get::<Option<String>, _>("target_video_id"),
            target_post_id: r.get::<Option<String>, _>("target_post_id"),
            target_comment_id: r.get::<Option<String>, _>("target_comment_id"),
            target_channel_id: r.get::<Option<String>, _>("target_channel_id"),
            actor_avatar_url: r.get::<Option<String>, _>("actor_avatar_url"),
        })
        .collect())
}

pub async fn unread_count(pool: &SqlitePool) -> AppResult<i64> {
    let row = sqlx::query("SELECT COUNT(*) AS count FROM notifications WHERE is_read = 0")
        .fetch_one(pool)
        .await
        .map_err(AppError::from)?;
    Ok(row.get::<i64, _>("count"))
}

/// Marks one notification read: tapping it to watch is what clears its
/// badge — opening the inbox does not.
pub async fn mark_read(pool: &SqlitePool, id: i64) -> AppResult<()> {
    sqlx::query("UPDATE notifications SET is_read = 1 WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await
        .map_err(AppError::from)?;
    Ok(())
}

pub async fn mark_all_read(pool: &SqlitePool) -> AppResult<()> {
    sqlx::query("UPDATE notifications SET is_read = 1 WHERE is_read = 0")
        .execute(pool)
        .await
        .map_err(AppError::from)?;
    Ok(())
}

pub async fn delete_notification(pool: &SqlitePool, id: i64) -> AppResult<()> {
    sqlx::query("DELETE FROM notifications WHERE id = ?")
        .bind(id)
        .execute(pool)
        .await
        .map_err(AppError::from)?;
    Ok(())
}

/// Puts a removed notification back as it was, for Undo.
pub async fn restore_notification(pool: &SqlitePool, record: &NotificationRecord) -> AppResult<()> {
    sqlx::query(
        "INSERT OR REPLACE INTO notifications
            (id, video_id, title, channel_id, channel_name, thumbnail_url, published_text, kind, is_read, created_at,
             entry_id, actor_name, message, target_video_id, target_post_id, target_comment_id, target_channel_id, actor_avatar_url)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(record.id)
    .bind(&record.video_id)
    .bind(&record.title)
    .bind(&record.channel_id)
    .bind(&record.channel_name)
    .bind(&record.thumbnail_url)
    .bind(&record.published_text)
    .bind(&record.kind)
    .bind(record.is_read)
    .bind(record.created_at)
    .bind(&record.entry_id)
    .bind(&record.actor_name)
    .bind(&record.message)
    .bind(&record.target_video_id)
    .bind(&record.target_post_id)
    .bind(&record.target_comment_id)
    .bind(&record.target_channel_id)
    .bind(&record.actor_avatar_url)
    .execute(pool)
    .await
    .map_err(AppError::from)?;
    Ok(())
}

pub async fn clear_notifications(pool: &SqlitePool) -> AppResult<()> {
    sqlx::query("DELETE FROM notifications")
        .execute(pool)
        .await
        .map_err(AppError::from)?;
    Ok(())
}

/// The per-channel watermark: the last-seen latest video id. `None` means the
/// channel has never been checked (first-ever check must stay silent).
pub async fn get_watermark(pool: &SqlitePool, channel_id: &str) -> AppResult<Option<String>> {
    let row = sqlx::query(
        "SELECT last_video_id FROM subscription_watermarks WHERE channel_id = ? LIMIT 1",
    )
    .bind(channel_id)
    .fetch_optional(pool)
    .await
    .map_err(AppError::from)?;

    Ok(row.and_then(|r| r.get::<Option<String>, _>("last_video_id")))
}

pub async fn set_watermark(
    pool: &SqlitePool,
    channel_id: &str,
    latest_video_id: &str,
    checked_at: i64,
) -> AppResult<()> {
    sqlx::query(
        "INSERT INTO subscription_watermarks (channel_id, last_video_id, last_check_time)
         VALUES (?, ?, ?)
         ON CONFLICT(channel_id) DO UPDATE SET
            last_video_id = excluded.last_video_id,
            last_check_time = excluded.last_check_time",
    )
    .bind(channel_id)
    .bind(latest_video_id)
    .bind(checked_at)
    .execute(pool)
    .await
    .map_err(AppError::from)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn pool() -> SqlitePool {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        pool
    }

    fn notification(video_id: &str, created_at: i64) -> NewNotification {
        NewNotification {
            video_id: video_id.to_string(),
            title: video_id.to_string(),
            channel_id: None,
            channel_name: "Channel".to_string(),
            thumbnail_url: None,
            published_text: None,
            kind: "NEW_VIDEO",
            created_at,
            entry_id: None,
            actor_name: None,
            message: None,
            target_video_id: None,
            target_post_id: None,
            target_comment_id: None,
            target_channel_id: None,
            actor_avatar_url: None,
        }
    }

    #[tokio::test]
    async fn insert_trims_the_inbox_to_one_hundred_entries() {
        let pool = pool().await;
        for index in 0..MAX_INBOX_ENTRIES + 5 {
            insert_notification(&pool, &notification(&format!("v{index}"), index))
                .await
                .unwrap();
        }
        let kept = list_notifications(&pool, MAX_INBOX_ENTRIES + 10)
            .await
            .unwrap();
        assert_eq!(kept.len() as i64, MAX_INBOX_ENTRIES);
        assert_eq!(
            kept.first().map(|record| record.video_id.as_str()),
            Some("v104")
        );
        assert!(!kept.iter().any(|record| record.video_id == "v0"));
    }
}
