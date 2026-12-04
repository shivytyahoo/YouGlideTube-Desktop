//! Proven AI-disclosure answers, by video id. A row is a checked answer
//! either way: `is_ai_disclosed = 0` means checked and not disclosed, never
//! "unknown". Unknown ids simply have no row, so the filter keeps them
//! visible and checks them in the background.

use std::collections::HashMap;

use sqlx::SqlitePool;

use crate::errors::AppResult;

/// Answers older than this are rechecked: a disclosure is set by the
/// creator, so it rarely changes, but a stale "not disclosed" must not
/// outlive an edit forever.
const KEEP_MS: i64 = 90 * 86_400_000;
const MAX_IDS: i64 = 20_000;

/// The cached answers among `ids`, keyed by video id.
pub async fn lookup(pool: &SqlitePool, ids: &[String]) -> AppResult<HashMap<String, bool>> {
    let mut answers = HashMap::new();
    if ids.is_empty() {
        return Ok(answers);
    }
    // One query per id keeps the call simple; a feed checks a page at a
    // time, so the batch stays small.
    for id in ids {
        if id.is_empty() {
            continue;
        }
        let row: Option<(i64,)> =
            sqlx::query_as("SELECT is_ai_disclosed FROM ai_disclosure_cache WHERE video_id = ?")
                .bind(id)
                .fetch_optional(pool)
                .await?;
        if let Some((disclosed,)) = row {
            answers.insert(id.clone(), disclosed != 0);
        }
    }
    Ok(answers)
}

/// Stores fresh answers, then lets go of the stale and the oldest past the cap.
pub async fn remember(pool: &SqlitePool, answers: &[(String, bool)], now_ms: i64) -> AppResult<()> {
    if answers.is_empty() {
        return Ok(());
    }
    let mut tx = pool.begin().await?;
    for (id, disclosed) in answers {
        if id.is_empty() {
            continue;
        }
        sqlx::query(
            "INSERT OR REPLACE INTO ai_disclosure_cache (video_id, is_ai_disclosed, checked_at_ms) VALUES (?, ?, ?)",
        )
        .bind(id)
        .bind(i64::from(*disclosed))
        .bind(now_ms)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query("DELETE FROM ai_disclosure_cache WHERE checked_at_ms < ?")
        .bind(now_ms.saturating_sub(KEEP_MS))
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "DELETE FROM ai_disclosure_cache WHERE video_id NOT IN (
             SELECT video_id FROM ai_disclosure_cache ORDER BY checked_at_ms DESC LIMIT ?)",
    )
    .bind(MAX_IDS)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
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

    #[tokio::test]
    async fn cache_round_trip_keeps_both_answers_and_skips_unknown() {
        let pool = pool().await;
        let now = 1_700_000_000_000;
        remember(
            &pool,
            &[
                ("ai_video_001".to_string(), true),
                ("plain_video1".to_string(), false),
            ],
            now,
        )
        .await
        .unwrap();
        let found = lookup(
            &pool,
            &[
                "ai_video_001".to_string(),
                "plain_video1".to_string(),
                "never_checked".to_string(),
            ],
        )
        .await
        .unwrap();
        assert_eq!(found.get("ai_video_001"), Some(&true));
        assert_eq!(found.get("plain_video1"), Some(&false));
        assert!(!found.contains_key("never_checked"));
    }
}
