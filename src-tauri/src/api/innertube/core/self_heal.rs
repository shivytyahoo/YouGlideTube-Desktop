//! Heals a stale visitor identity and the caches bound to it, so a bad
//! update never needs a reinstall to play fast again.
//!
//! The evidence: after an update, playback went slow — every video fell
//! through to the slow genuine-mint/SABR path — and a fresh install of the
//! same build played fast again. The stale state carried over by the update
//! was a flagged visitor identity and the caches minted under it. The app
//! now heals itself in two ways:
//!
//! - **Update trigger.** On the first launch after the app version changes,
//!   the visitor identity is rotated and the caches bound to it are dropped,
//!   before the first playback of the session. A fresh install records its
//!   version without healing: there is no stale state to drop.
//! - **Degradation trigger.** When bot walls repeat — three all-client walls
//!   within ten minutes — the same rotation and cache drop run, so a
//!   flagged identity does not keep forcing every video down the slow path
//!   for the rest of the session.
//!
//! What is cleared: the visitor identity itself, the cached ladder answers
//! (streams minted under the old identity), the SABR reload tokens, the
//! cached live WEB version, the cached BotGuard challenge, the cached
//! attestation tokens, the client-gate demotions, and the wall address-family
//! flip. What is never touched: sign-in (the auth session files), settings
//! (the SQLite database), downloads, history, or subscriptions — no function
//! in this module opens any of those.
//!
//! Rate limits: the update heal runs at most once per app version. The
//! degradation heal runs at most once an hour, and its rotation goes through
//! the existing re-roll budget (two per six hours, see
//! [`crate::api::innertube::identity::visitor`]) — it never rotates on every
//! launch or every wall, and a spent budget means no rotation, only a log
//! line. The fast path stays fast: no mint or re-extract happens on quality
//! switches, and the SABR upgrade budget on direct wins is untouched.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::api::innertube::InnertubeClient;

/// The file the last version this install launched under is recorded in,
/// next to the visitor identity file. A small JSON file in the app data dir,
/// the same storage pattern the visitor identity already uses.
const MARKER_FILE_NAME: &str = "self_heal_version.json";

/// The visitor identity file, set by `lib.rs` next to the marker. Its
/// presence is what tells a missing marker apart from a fresh install: an
/// install that already has a visitor identity predates this feature, so it
/// heals once; a fresh install has no identity yet and heals nothing.
const VISITOR_FILE_NAME: &str = "visitor_identity.json";

/// Bot walls within this window count towards one degradation heal: a single
/// wall is one video or one network blip, three all-client walls close
/// together mean the identity itself is flagged.
const WALL_THRESHOLD: usize = 3;
const WALL_WINDOW: Duration = Duration::from_mins(10);

/// Minimum gap between degradation heal attempts. The re-roll budget is the
/// hard cap (two rotations per six hours); this keeps a spent budget from
/// being re-probed on every further wall.
const DEGRADATION_COOLDOWN: Duration = Duration::from_hours(1);

#[derive(Serialize, Deserialize)]
struct StoredVersion {
    version: String,
}

/// Whether this launch heals: the version changed since the last launch, or
/// there is no recorded version but an install already exists (an update
/// from before this marker existed — heal once). A fresh install records its
/// version without healing.
fn needs_update_heal(stored: Option<&str>, current: &str, has_prior_state: bool) -> bool {
    match stored {
        Some(seen) => seen != current,
        None => has_prior_state,
    }
}

fn marker_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(MARKER_FILE_NAME)
}

fn read_stored_version(app_data_dir: &Path) -> Option<String> {
    let bytes = std::fs::read(marker_path(app_data_dir)).ok()?;
    serde_json::from_slice::<StoredVersion>(&bytes)
        .ok()
        .map(|stored| stored.version)
}

fn store_version(app_data_dir: &Path, version: &str) {
    let Ok(bytes) = serde_json::to_vec(&StoredVersion {
        version: version.to_string(),
    }) else {
        return;
    };
    if let Err(error) = std::fs::write(marker_path(app_data_dir), bytes) {
        tracing::warn!(%error, "could not record the app version for self-heal");
    }
}

fn has_prior_state(app_data_dir: &Path) -> bool {
    app_data_dir.join(VISITOR_FILE_NAME).is_file()
}

/// Drop every cache bound to the visitor identity being replaced. The ladder
/// answers and SABR reload tokens are the correctness fix — their streams
/// were issued to the old identity. The live WEB version, the BotGuard
/// challenge and the attestation tokens are identity-independent, so dropping
/// them is freshness hygiene: the next read re-fetches or re-mints on
/// demand, and the token cache has no eviction of its own. The gate
/// demotions are googlevideo's verdict on the old identity, and the wall
/// flip armed the retry for it; both go with it.
pub(crate) async fn clear_stale_caches() {
    crate::api::innertube::extractors::player::clear_player_response_cache();
    crate::api::innertube::core::client_version::clear_cached_web_version();
    crate::api::innertube::core::webview_pot::clear_challenge_cache();
    crate::api::innertube::core::botguard::clear_token_cache().await;
    crate::api::innertube::core::playback_session::clear_reload_tokens();
    crate::api::innertube::core::gate_tracker::forget_gates();
    crate::api::ip_family::clear_wall_flip();
}

/// Heal on the first launch after an app update, before the first playback
/// of the session: rotate the visitor identity and drop the caches bound to
/// it, then record this version so the next launch is a no-op. The fresh
/// identity itself is minted lazily by the next request (the startup
/// warm-up), so this never waits on the network. Returns whether it healed.
pub(crate) async fn heal_on_update(
    client: &InnertubeClient,
    app_data_dir: &Path,
    current_version: &str,
) -> bool {
    let stored = read_stored_version(app_data_dir);
    let heal = needs_update_heal(
        stored.as_deref(),
        current_version,
        has_prior_state(app_data_dir),
    );
    if heal {
        tracing::info!(
            from = stored.as_deref().unwrap_or("<none>"),
            to = current_version,
            "First launch after an update; rotating the visitor identity and clearing the stale playback caches"
        );
        client.reset_visitor_identity();
        clear_stale_caches().await;
    }
    if stored.as_deref() != Some(current_version) {
        store_version(app_data_dir, current_version);
    }
    heal
}

struct DegradationState {
    walls: VecDeque<Instant>,
    last_heal_attempt: Option<Instant>,
}

fn degradation_state() -> &'static Mutex<DegradationState> {
    static STATE: OnceLock<Mutex<DegradationState>> = OnceLock::new();
    STATE.get_or_init(|| {
        Mutex::new(DegradationState {
            walls: VecDeque::new(),
            last_heal_attempt: None,
        })
    })
}

fn prune_walls(state: &mut DegradationState, now: Instant) {
    while state
        .walls
        .front()
        .is_some_and(|at| now.saturating_duration_since(*at) >= WALL_WINDOW)
    {
        state.walls.pop_front();
    }
}

/// Whether a degradation heal may be attempted right now: enough walls close
/// together, and no attempt so recently that it would only re-probe a spent
/// budget.
fn should_attempt_heal(
    walls_in_window: usize,
    last_attempt: Option<Instant>,
    now: Instant,
) -> bool {
    if walls_in_window < WALL_THRESHOLD {
        return false;
    }
    last_attempt
        .is_none_or(|attempted| now.saturating_duration_since(attempted) >= DEGRADATION_COOLDOWN)
}

/// Record one all-client bot wall: a ladder pass every client refused, or a
/// googlevideo refusal that walled the visitor identity.
pub(crate) fn note_wall() {
    if let Ok(mut state) = degradation_state().lock() {
        let now = Instant::now();
        prune_walls(&mut state, now);
        state.walls.push_back(now);
    }
}

/// Rotate the visitor identity and drop the caches bound to it when walls
/// keep repeating, within the re-roll budget. Callers run this before their
/// own wall re-roll: when the heal rotates first, that re-roll reuses the
/// healed identity for free instead of spending budget on a re-roll of its
/// own. Returns whether the identity was rotated. No rotation happens
/// without a current identity to replace, or when the budget is spent.
pub(crate) async fn maybe_heal_after_walls(client: &InnertubeClient) -> bool {
    note_wall();
    {
        let Ok(mut state) = degradation_state().lock() else {
            return false;
        };
        let now = Instant::now();
        prune_walls(&mut state, now);
        if !should_attempt_heal(state.walls.len(), state.last_heal_attempt, now) {
            return false;
        }
        // Spend the attempt now, so concurrent walls cannot each mint one.
        state.walls.clear();
        state.last_heal_attempt = Some(now);
    }
    let Some(walled) = client.current_visitor_data() else {
        return false;
    };
    match client.refresh_visitor_data(Some(&walled)).await {
        Some(fresh) if fresh != walled => {
            clear_stale_caches().await;
            tracing::info!(
                "Repeated bot walls; rotated the visitor identity and cleared the stale playback caches"
            );
            true
        }
        Some(_) => {
            // The mint handed back the same identity: nothing changed, so the
            // caches bound to it stay.
            false
        }
        None => {
            tracing::info!(
                "Repeated bot walls but the re-roll budget is spent; keeping the identity"
            );
            false
        }
    }
}

#[cfg(test)]
pub(crate) fn reset_degradation_state() {
    if let Ok(mut state) = degradation_state().lock() {
        state.walls.clear();
        state.last_heal_attempt = None;
    }
}

#[cfg(test)]
fn wall_count() -> usize {
    degradation_state()
        .lock()
        .map(|mut state| {
            prune_walls(&mut state, Instant::now());
            state.walls.len()
        })
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::SystemTime;

    /// The wall history is process-wide, so tests that touch it take turns.
    fn serial() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: Mutex<()> = Mutex::new(());
        LOCK.lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn temp_dir(name: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_nanos());
        let dir = std::env::temp_dir().join(format!("youglidetube-self-heal-{name}-{nanos}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn update_detected_when_the_stored_version_differs() {
        assert!(needs_update_heal(Some("1.0.4"), "1.0.5", true));
        assert!(needs_update_heal(Some("1.0.5"), "1.0.6", false));
    }

    #[test]
    fn same_version_is_a_no_op() {
        assert!(!needs_update_heal(Some("1.0.5"), "1.0.5", true));
    }

    #[test]
    fn fresh_install_without_prior_state_does_not_heal() {
        assert!(!needs_update_heal(None, "1.0.5", false));
    }

    #[test]
    fn missing_marker_with_prior_state_heals_once() {
        // An update from before this marker existed: no recorded version,
        // but a visitor identity is already on disk.
        assert!(needs_update_heal(None, "1.0.5", true));
    }

    #[test]
    fn degradation_heal_needs_three_walls_close_together() {
        let now = Instant::now();
        assert!(!should_attempt_heal(0, None, now));
        assert!(!should_attempt_heal(2, None, now));
        assert!(should_attempt_heal(3, None, now));
        assert!(should_attempt_heal(10, None, now));
    }

    #[test]
    fn degradation_heal_is_cooled_down_for_an_hour() {
        let now = Instant::now();
        assert!(!should_attempt_heal(
            3,
            Some(now - Duration::from_mins(30)),
            now
        ));
        assert!(!should_attempt_heal(
            3,
            Some(now - DEGRADATION_COOLDOWN + Duration::from_secs(1)),
            now
        ));
        assert!(should_attempt_heal(
            3,
            Some(now - DEGRADATION_COOLDOWN),
            now
        ));
        assert!(should_attempt_heal(
            3,
            Some(now - Duration::from_hours(2)),
            now
        ));
    }

    #[test]
    fn walls_are_counted_and_pruned_by_window() {
        let _turn = serial();
        reset_degradation_state();
        assert_eq!(wall_count(), 0);
        note_wall();
        note_wall();
        assert_eq!(wall_count(), 2);
        note_wall();
        assert_eq!(wall_count(), 3);
        reset_degradation_state();
        assert_eq!(wall_count(), 0);
    }

    #[tokio::test]
    async fn fresh_install_records_its_version_without_healing() {
        let dir = temp_dir("fresh");
        let client = InnertubeClient::new();
        assert!(!heal_on_update(&client, &dir, "1.0.5").await);
        assert_eq!(read_stored_version(&dir).as_deref(), Some("1.0.5"));
        assert!(!dir.join(VISITOR_FILE_NAME).exists());
        // The next launch on the same version is a no-op.
        assert!(!heal_on_update(&client, &dir, "1.0.5").await);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn heal_on_update_rotates_the_identity_and_leaves_everything_else_alone() {
        let dir = temp_dir("update");
        let now_ms = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .map_or(0, |elapsed| elapsed.as_millis());
        // The state a 1.0.5 install carries: a saved visitor identity, a
        // signed-in session, the settings/history database, a download.
        // The visitor file uses the identity module's own stored shape.
        std::fs::write(
            dir.join(VISITOR_FILE_NAME),
            format!(r#"{{"value":"old-visitor-data","savedAtMs":{now_ms}}}"#),
        )
        .unwrap();
        let sentinels = [
            ("account.json", "signed-in account"),
            ("active.json", "active account"),
            ("google-account.json", "legacy account"),
            ("youglidetube.sqlite", "settings and history"),
        ];
        for (name, contents) in sentinels {
            std::fs::write(dir.join(name), contents).unwrap();
        }
        std::fs::create_dir_all(dir.join("downloads")).unwrap();
        std::fs::write(dir.join("downloads").join("video.mp4"), "downloaded video").unwrap();
        // An install from before this feature has no version marker.
        assert_eq!(read_stored_version(&dir), None);

        let client = InnertubeClient::new();
        client.keep_identity_in(dir.join(VISITOR_FILE_NAME));
        assert_eq!(
            client.current_visitor_data().as_deref(),
            Some("old-visitor-data")
        );

        assert!(heal_on_update(&client, &dir, "1.0.6").await);

        // The identity is gone, in memory and on disk; the next request
        // mints a fresh one.
        assert_eq!(client.current_visitor_data(), None);
        assert!(!dir.join(VISITOR_FILE_NAME).exists());
        // This version is recorded, so the heal runs exactly once.
        assert_eq!(read_stored_version(&dir).as_deref(), Some("1.0.6"));
        assert!(!heal_on_update(&client, &dir, "1.0.6").await);
        // Sign-in, settings, history and downloads are byte-identical.
        for (name, contents) in sentinels {
            assert_eq!(
                std::fs::read_to_string(dir.join(name)).unwrap(),
                contents,
                "{name} must survive the heal untouched"
            );
        }
        assert_eq!(
            std::fs::read_to_string(dir.join("downloads").join("video.mp4")).unwrap(),
            "downloaded video"
        );
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn degradation_heal_without_an_identity_does_nothing() {
        let _turn = serial();
        reset_degradation_state();
        let client = InnertubeClient::new();
        assert_eq!(client.current_visitor_data(), None);
        note_wall();
        note_wall();
        // The third wall reaches the threshold, but there is no identity to
        // replace — and no mint is attempted, so this never touches the
        // network.
        assert!(!maybe_heal_after_walls(&client).await);
        // The attempt was spent: the next walls must build up again.
        assert_eq!(wall_count(), 0);
        reset_degradation_state();
    }
}
