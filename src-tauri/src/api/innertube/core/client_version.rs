//! The live WEB client version, read from the site instead of frozen.
//!
//! The registry pins WEB to the build that was current when it was written, and
//! a stale client version is one more signal a bot wall reads. The live version
//! is fetched from the site's service worker (`sw.js`, falling back to the
//! homepage's `ytcfg`) and cached for six hours; every read is a cache lookup,
//! so a playback request never waits on the network for it — a missing or stale
//! cache just means the frozen value is presented until the background refresh
//! lands, and a failed fetch leaves the frozen value in place.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tracing::{debug, warn};

use super::clients::WEB;

/// How long a fetched WEB version is trusted.
const VERSION_TTL: Duration = Duration::from_hours(6);
/// How soon a failed fetch may be tried again: a wall or an outage must not
/// turn every request into another fetch attempt.
const RETRY_AFTER: Duration = Duration::from_mins(10);
const FETCH_TIMEOUT: Duration = Duration::from_secs(10);
const SW_JS_URL: &str = "https://www.youtube.com/sw.js";
const HOMEPAGE_URL: &str = "https://www.youtube.com";
/// The consent cookie, so neither fetch is answered with a consent page.
const CONSENT_COOKIE: &str = "SOCS=CAE=";

struct CachedVersion {
    version: &'static str,
    fetched_at: Instant,
}

struct VersionState {
    cached: Option<CachedVersion>,
    last_attempt: Option<Instant>,
}

fn state() -> &'static Mutex<VersionState> {
    static STATE: OnceLock<Mutex<VersionState>> = OnceLock::new();
    STATE.get_or_init(|| {
        Mutex::new(VersionState {
            cached: None,
            last_attempt: None,
        })
    })
}

fn refresh_running() -> &'static AtomicBool {
    static REFRESHING: AtomicBool = AtomicBool::new(false);
    &REFRESHING
}

/// The WEB client version to present right now: the live one while the cache
/// is fresh, else the frozen registry value. Never waits on the network: a
/// stale or missing cache kicks off a background refresh and this call
/// returns the frozen value meanwhile.
#[must_use]
pub fn web_version() -> &'static str {
    refresh_if_stale();
    let Ok(state) = state().lock() else {
        return WEB.version;
    };
    match state.cached.as_ref() {
        Some(cached) if cached.fetched_at.elapsed() < VERSION_TTL => cached.version,
        _ => WEB.version,
    }
}

/// Fetch the live version in the background when the cache is stale, unless a
/// refresh is already running or a recent one just failed. Fire-and-forget:
/// returns immediately and never blocks the caller.
pub(crate) fn refresh_if_stale() {
    let stale = {
        let Ok(mut state) = state().lock() else {
            return;
        };
        let fresh = state
            .cached
            .as_ref()
            .is_some_and(|cached| cached.fetched_at.elapsed() < VERSION_TTL);
        let recently_tried = state
            .last_attempt
            .is_some_and(|attempted| attempted.elapsed() < RETRY_AFTER);
        if fresh || recently_tried {
            false
        } else {
            state.last_attempt = Some(Instant::now());
            true
        }
    };
    if !stale {
        return;
    }
    if refresh_running().swap(true, Ordering::SeqCst) {
        return;
    }
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        refresh_running().store(false, Ordering::SeqCst);
        return;
    };
    // Fire-and-forget: the task owns the refresh; the caller never waits on it.
    let _ = handle.spawn(async move {
        if let Some(version) = fetch_live_web_version().await {
            store(version);
        }
        refresh_running().store(false, Ordering::SeqCst);
    });
}

fn store(version: String) {
    // Leaked once per refresh so readers get a `&'static str` without
    // holding the lock; a few dozen bytes per six hours at most.
    let leaked: &'static str = Box::leak(version.into_boxed_str());
    if let Ok(mut state) = state().lock() {
        state.cached = Some(CachedVersion {
            version: leaked,
            fetched_at: Instant::now(),
        });
    }
    debug!(version = leaked, "Live WEB client version refreshed");
}

/// Drop the cached live WEB version (and the record of the last fetch
/// attempt), so the next read fetches a fresh one in the background. The
/// cached value is identity-independent, so this is freshness hygiene on a
/// heal, not a correctness fix: the frozen registry value serves until the
/// refresh lands.
pub(crate) fn clear_cached_web_version() {
    if let Ok(mut state) = state().lock() {
        state.cached = None;
        state.last_attempt = None;
    }
}

async fn fetch_live_web_version() -> Option<String> {
    let client = crate::api::http::shared_client();
    if let Some(text) = fetch_text(client, SW_JS_URL).await
        && let Some(version) = web_version_in_sw_js(&text)
    {
        return Some(version);
    }
    if let Some(text) = fetch_text(client, HOMEPAGE_URL).await
        && let Some(version) = web_version_in_homepage(&text)
    {
        return Some(version);
    }
    warn!("Could not read a live WEB client version; keeping the frozen one");
    None
}

/// GET `url` as text, with the consent cookie so a consent page is never
/// what comes back. `None` on any failure — the caller falls back.
async fn fetch_text(client: &reqwest::Client, url: &str) -> Option<String> {
    let response = client
        .get(url)
        .header("Cookie", CONSENT_COOKIE)
        .timeout(FETCH_TIMEOUT)
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    response.text().await.ok()
}

/// The WEB version in `sw.js`: its `INNERTUBE_CLIENT_VERSION` first, then a
/// bare `clientVersion` — the worker is the WEB service worker, so either
/// names this client, and the shape check rejects any other client's value.
fn web_version_in_sw_js(source: &str) -> Option<String> {
    version_after_key(source, "INNERTUBE_CLIENT_VERSION")
        .or_else(|| version_after_key(source, "clientVersion"))
}

/// The WEB version in a homepage's `ytcfg`.
fn web_version_in_homepage(html: &str) -> Option<String> {
    version_after_key(html, "INNERTUBE_CLIENT_VERSION")
}

/// The version value after the first `key` in `text`, where the value is a
/// quoted string following `:` or `=` — the page writes the key both plain
/// (`"INNERTUBE_CLIENT_VERSION":"2.…"`) and backslash-escaped
/// (`\"INNERTUBE_CLIENT_VERSION\":\"2.…\"`), and both put the value in the
/// next pair of quotes. `None` when the key is absent or the value is not a
/// WEB version.
fn version_after_key(text: &str, key: &str) -> Option<String> {
    let at = text.find(key)?;
    let mut rest = &text[at + key.len()..];
    // The key's own closing quote, when the page quotes it.
    rest = rest
        .strip_prefix("\\\"")
        .or_else(|| rest.strip_prefix('"'))
        .unwrap_or(rest);
    // Separator: `:` or `=`, with whitespace and stray backslashes around it.
    rest = rest.trim_start_matches(|c| c == ' ' || c == ':' || c == '=' || c == '\\');
    let rest = rest.strip_prefix('"')?;
    let end = rest.find('"')?;
    // The escaped form closes the value with `\"`, so the backslash before
    // the closing quote belongs to the quote, not the value.
    let value = rest[..end].trim_end_matches('\\');
    is_web_version(value).then(|| value.to_string())
}

/// A WEB client version: `2.` plus a date and two more numeric parts
/// (`2.20260710.06.00`). Anything else — another client's version, a player
/// id, a build number — is not this client's.
fn is_web_version(value: &str) -> bool {
    let parts: Vec<&str> = value.split('.').collect();
    parts.len() == 4
        && parts[0] == "2"
        && parts[1].len() == 8
        && parts[1].bytes().all(|b| b.is_ascii_digit())
        && parts[2].len() == 2
        && parts[2].bytes().all(|b| b.is_ascii_digit())
        && parts[3].len() == 2
        && parts[3].bytes().all(|b| b.is_ascii_digit())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_effective_version_is_the_frozen_one_until_a_refresh_lands() {
        // A refresh only runs inside a runtime, so in this sync test the
        // version is either still the frozen one or a live one another test
        // already refreshed to — either way it must be a WEB version.
        let version = web_version();
        assert!(version == WEB.version || is_web_version(version));
    }

    #[test]
    fn reads_the_version_from_sw_js() {
        let sw = r#"var ytcfg={INNERTUBE_CLIENT_VERSION:"2.20261201.01.00",OTHER:1};"#;
        assert_eq!(
            web_version_in_sw_js(sw).as_deref(),
            Some("2.20261201.01.00")
        );
        let bare = r#"self.clientVersion = "2.20261130.05.00";"#;
        assert_eq!(
            web_version_in_sw_js(bare).as_deref(),
            Some("2.20261130.05.00")
        );
    }

    #[test]
    fn reads_the_version_from_an_escaped_homepage_ytcfg() {
        let html =
            r#"ytcfg.set({\"INNERTUBE_CLIENT_VERSION\":\"2.20261201.01.00\",\"EVENT_ID\":\"e\"});"#;
        assert_eq!(
            web_version_in_homepage(html).as_deref(),
            Some("2.20261201.01.00")
        );
        let plain = r#"ytcfg.set({"INNERTUBE_CLIENT_VERSION":"2.20261128.09.00"});"#;
        assert_eq!(
            web_version_in_homepage(plain).as_deref(),
            Some("2.20261128.09.00")
        );
    }

    #[test]
    fn rejects_other_clients_versions_and_junk() {
        assert_eq!(
            web_version_in_sw_js("clientVersion: \"1.20260213.01.00\""),
            None
        );
        assert_eq!(
            web_version_in_sw_js("INNERTUBE_CLIENT_VERSION:\"2.2026121.01.00\""),
            None
        );
        assert_eq!(web_version_in_sw_js("no version here"), None);
        assert_eq!(web_version_in_homepage(""), None);
        assert!(is_web_version("2.20260710.06.00"));
        assert!(!is_web_version("2.2026071.06.00"));
        assert!(!is_web_version("2.20260710.6.00"));
        assert!(!is_web_version("2.20260710.06.00.01"));
        assert!(!is_web_version("1.20260710.06.00"));
    }
}
