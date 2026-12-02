//! Real-browser poToken minter via a hidden Tauri web view.
//!
//! The headless Node sidecar ([`super::botguard`]) mints a valid token, but its
//! attestation is synthetic (a `vm` sandbox + DOM mock). The mobile app mints in
//! a real web view, so this runs the *same* bgutils flow inside a hidden web view
//! ([`super::hidden_webview`]): the proxy serves [`MINT_PAGE_HTML`] at `/potmint`,
//! and the page runs the BotGuard challenge + VM snapshot + `GenerateIT` + mint
//! in the real engine (the WAA endpoints are CORS-permissive, so no Rust round
//! trip) and reports the token back. Without a GUI `mint()` returns `None` and
//! the caller falls back to the Node sidecar.
//!
//! The challenge comes from the youtube.com homepage first (see
//! [`super::homepage_challenge`]): Android measured that tokens minted from the
//! legacy WAA `Create` challenge are refused for WEB/MWEB sessions, so the page
//! tries the homepage challenge, then the tv_config challenge, and only falls
//! back to `Waa/Create` when neither is available.

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use tracing::debug;

use super::homepage_challenge::HomepageChallengeData;

// A successful in-browser mint takes ~1-2s; cap failures so a broken WebView path
// can't stall a stream resolve for long before the Node-sidecar fallback.
const MINT_TIMEOUT: Duration = Duration::from_secs(15);

/// How long one homepage BotGuard challenge serves mints. The challenge
/// (program + interpreter + `ytcfg`) is identity-independent — only the mint
/// callback takes the binding — so one fetch serves every mint until it goes
/// stale. Android keeps the same session until its integrity token expires
/// (~12h); six hours here leaves margin against a rotated program.
const CHALLENGE_TTL: Duration = Duration::from_secs(6 * 3600);

static CHALLENGE_CACHE: OnceLock<Mutex<Option<(HomepageChallengeData, Instant, ChallengeSource)>>> =
    OnceLock::new();

fn challenge_cache() -> &'static Mutex<Option<(HomepageChallengeData, Instant, ChallengeSource)>> {
    CHALLENGE_CACHE.get_or_init(|| Mutex::new(None))
}

/// Which endpoint the cached challenge came from. The mint page reports it
/// back so a refused token can be traced to its challenge source.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChallengeSource {
    Homepage,
    TvConfig,
}

impl ChallengeSource {
    fn as_str(self) -> &'static str {
        match self {
            ChallengeSource::Homepage => "homepage",
            ChallengeSource::TvConfig => "tv_config",
        }
    }
}

/// The cached challenge as the JSON the mint page fetches from
/// `/potchallenge`: `{"challenge": {...}, "ytcfg": "..."|null,
/// "source": "homepage"|"tv_config"}`. `None` when no fresh challenge is
/// cached — the page then falls back to the legacy WAA `Create` challenge.
pub(crate) fn cached_challenge_json() -> Option<String> {
    let cached = challenge_cache().lock().ok()?;
    let (data, fetched_at, source) = cached.as_ref()?;
    if fetched_at.elapsed() > CHALLENGE_TTL {
        return None;
    }
    challenge_response_json(data, *source)
}

/// The `/potchallenge` body for a cached challenge. Pure so the source
/// labelling is unit-tested without a network.
fn challenge_response_json(
    data: &HomepageChallengeData,
    source: ChallengeSource,
) -> Option<String> {
    let challenge: serde_json::Value = serde_json::from_str(&data.challenge_json).ok()?;
    serde_json::to_string(&serde_json::json!({
        "challenge": challenge,
        "ytcfg": data.ytcfg,
        "source": source.as_str(),
    }))
    .ok()
}

fn store_challenge(data: HomepageChallengeData, source: ChallengeSource) {
    if let Ok(mut cached) = challenge_cache().lock() {
        *cached = Some((data, Instant::now(), source));
    }
}

/// Drop the cached BotGuard challenge, so the next mint fetches a fresh one.
/// The challenge is identity-independent, so this is freshness hygiene on a
/// heal: the next mint re-fetches from the homepage, then tv_config.
pub(crate) fn clear_challenge_cache() {
    if let Ok(mut cached) = challenge_cache().lock() {
        *cached = None;
    }
}

/// Fetch a challenge into the cache unless a fresh one is already there:
/// homepage first, tv_config when the homepage has none. Best-effort: a
/// failed fetch just leaves the legacy path in place. Only ever runs from
/// [`mint`], which itself only runs for the web clients on the fallback path
/// — a fast client that already plays never pays for either fetch.
async fn ensure_challenge() {
    let fresh = challenge_cache()
        .lock()
        .map(|cached| {
            matches!(cached.as_ref(), Some((_, fetched_at, _)) if fetched_at.elapsed() <= CHALLENGE_TTL)
        })
        .unwrap_or(false);
    if fresh {
        return;
    }
    if let Some(data) = super::homepage_challenge::fetch_homepage_challenge().await {
        store_challenge(data, ChallengeSource::Homepage);
        return;
    }
    if let Some(data) = super::homepage_challenge::fetch_tv_config_challenge().await {
        store_challenge(data, ChallengeSource::TvConfig);
    }
}

#[derive(Clone)]
pub struct PotResult {
    pub po_token: String,
    pub integrity_token: String,
    pub ttl: u64,
}

/// Mint a poToken bound to `content_binding` (visitor data) in a hidden WebView.
/// Returns `None` if there is no GUI app handle, the proxy isn't up, or the mint
/// times out — the caller then falls back to the headless sidecar.
pub async fn mint(content_binding: &str) -> Option<PotResult> {
    // Warm the BotGuard challenge first: the mint page tries the homepage
    // challenge, then tv_config, then the legacy WAA Create flow. Cached
    // process-wide, so these fetches run at most once per session.
    ensure_challenge().await;
    let result = super::hidden_webview::run(
        "youglidetube-pot-minter",
        "/potmint",
        &[("binding", content_binding)],
        MINT_TIMEOUT,
    )
    .await?;
    let po_token = result
        .get("poToken")
        .filter(|token| !token.is_empty())?
        .clone();
    let ttl = result
        .get("ttl")
        .and_then(|ttl| ttl.parse().ok())
        .unwrap_or(43200);
    let challenge = result
        .get("challenge")
        .map(String::as_str)
        .unwrap_or("legacy");
    debug!(ttl, challenge, "Minted PO token via WebView");
    Some(PotResult {
        po_token,
        integrity_token: String::new(),
        ttl,
    })
}

/// The mint page served by the proxy at `/potmint`. Runs the full bgutils flow in
/// real Chromium (real DOM/crypto — no mock needed) and reports the token back to
/// the proxy. Its `<meta>` CSP permits `eval` (BotGuard is an interpreter) and the
/// CORS-permissive WAA endpoints. The challenge comes from the youtube.com
/// homepage first (`/potchallenge`, served from Rust): its `ytcfg` is injected
/// as `yt.config_` so BotGuard sees the `EVENT_ID`; when no homepage challenge
/// is cached the same endpoint serves the tv_config challenge instead, and only
/// when neither is available does the page fall back to the legacy `Waa/Create`
/// challenge (whose tokens YouTube refuses for WEB/MWEB sessions).
pub const MINT_PAGE_HTML: &str = r#"<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; connect-src https://jnn-pa.googleapis.com http://127.0.0.1:* http://localhost:*;">
</head><body><script>
(function () {
  'use strict';
  var REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo';
  var API_KEY = 'AIzaSyDyT5W0Jh49F30Pqqtyfdf7pDLFKLJoAnw';
  var CREATE = 'https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/Create';
  var GENERATE_IT = 'https://jnn-pa.googleapis.com/$rpc/google.internal.waa.v1.Waa/GenerateIT';
  var params = new URLSearchParams(location.search);
  var id = params.get('id');
  var visitorData = params.get('binding');

  function report(query) { try { fetch('/webviewresult?' + query); } catch (e) {} }
  function ok(po, ttl, challenge) { report('id=' + encodeURIComponent(id) + '&poToken=' + encodeURIComponent(po) + '&ttl=' + ttl + '&challenge=' + encodeURIComponent(challenge || 'legacy')); }
  function fail(msg) { report('id=' + encodeURIComponent(id) + '&error=' + encodeURIComponent(msg || 'error')); }

  function b64ToU8(b64) {
    var m = b64;
    if (/[-_.]/.test(b64)) { m = b64.replace(/[-_.]/g, function (c) { return { '-': '+', '_': '/', '.': '=' }[c]; }); }
    var raw = atob(m); var u = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) u[i] = raw.charCodeAt(i);
    return u;
  }
  function u8ToB64url(u8) {
    var s = ''; for (var i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_');
  }

  // Shared tail of both challenge paths: run the BotGuard VM, snapshot,
  // GenerateIT, and mint one token bound to `visitorData` (the content
  // binding: a video id for the player token, a visitor ID for the streaming
  // token). Mirrors Android's po_token2.html runBotGuard/loadBotGuard.
  async function runVm(interpreterJs, program, globalName) {
    (0, eval)(interpreterJs);
    var vm = window[globalName];
    if (!vm || typeof vm.a !== 'function') throw new Error('vm init missing');
    var fns = await new Promise(function (res) { vm.a(program, function (as) { res({ as: as }); }, true, undefined, function () {}, [[], []]); });
    if (!fns.as) throw new Error('no async snapshot');
    var webPo = [];
    var bgResp = await new Promise(function (res, rej) {
      var t = setTimeout(function () { rej(new Error('snapshot timeout')); }, 10000);
      fns.as(function (resp) { clearTimeout(t); res(resp); }, [undefined, undefined, webPo, true]);
    });
    var it = await fetch(GENERATE_IT, { method: 'POST', headers: { 'Content-Type': 'application/json+protobuf', 'X-Goog-Api-Key': API_KEY, 'X-User-Agent': 'grpc-web-javascript/0.1' }, body: JSON.stringify([REQUEST_KEY, bgResp]) });
    if (!it.ok) throw new Error('GenerateIT ' + it.status);
    var itj = await it.json();
    var integrityToken = itj[0], ttl = itj[1] || 43200;
    var getMinter = webPo[0];
    if (!getMinter) throw new Error('no minter');
    var mintCb = await getMinter(b64ToU8(integrityToken));
    if (typeof mintCb !== 'function') throw new Error('mint callback');
    var rawPo = await mintCb(new TextEncoder().encode(visitorData));
    if (!rawPo || rawPo.constructor.name !== 'Uint8Array') throw new Error('raw token');
    return { po: u8ToB64url(rawPo), ttl: ttl };
  }

  // The homepage challenge (see homepage_challenge.rs), or the tv_config
  // challenge when the homepage had none: the challenge the page's ytcfg
  // came with, so BotGuard sees the EVENT_ID it reads from yt.config_.
  // One attempt only — a stale challenge will not heal by retrying, and the
  // legacy flow below is the fallback. Null when no challenge is cached.
  // The challenge source rides along so the token can be traced to it.
  async function v4attempt() {
    var r = await fetch('/potchallenge');
    if (!r.ok) return null;
    var ch = await r.json();
    var cd = ch.challenge;
    if (!cd || !cd.program || !cd.globalName) throw new Error('bad challenge');
    var interp = cd.interpreterJavascript && cd.interpreterJavascript.privateDoNotAccessOrElseSafeScriptWrappedValue;
    if (!interp) throw new Error('no interpreter');
    if (ch.ytcfg) { window.yt = { config_: JSON.parse(ch.ytcfg) }; }
    var res = await runVm(interp, cd.program, cd.globalName);
    res.source = ch.source || 'homepage';
    return res;
  }

  async function legacyAttempt() {
    var r = await fetch(CREATE, { method: 'POST', headers: { 'Content-Type': 'application/json+protobuf', 'X-Goog-Api-Key': API_KEY, 'X-User-Agent': 'sap/waa/1' }, body: JSON.stringify([REQUEST_KEY, visitorData]) });
    if (!r.ok) throw new Error('Create ' + r.status);
    var raw = await r.json();
    if (!Array.isArray(raw) || typeof raw[1] !== 'string') throw new Error('bad challenge');
    var scrambled = raw[1]; var pad = scrambled.length % 4; if (pad) scrambled += '===='.slice(pad);
    var buf = b64ToU8(scrambled); var out = new Uint8Array(buf.length);
    for (var i = 0; i < buf.length; i++) out[i] = (buf[i] + 97) & 255;
    var challenge = JSON.parse(new TextDecoder().decode(out));
    var wrapped = challenge[1], program = challenge[4], globalName = challenge[5];
    var interp = null;
    if (Array.isArray(wrapped)) {
      for (var j = 0; j < wrapped.length; j++) {
        var v = wrapped[j];
        if (typeof v === 'string' && (v.indexOf('function') >= 0 || v.indexOf('window') >= 0 || v.indexOf('eval') >= 0)) { interp = v; break; }
      }
    }
    if (!interp) throw new Error('no interpreter');
    return runVm(interp, program, globalName);
  }

  (async function () {
    if (!id || !visitorData) { fail('missing params'); return; }
    try { var v4 = await v4attempt(); if (v4) { ok(v4.po, v4.ttl, v4.source || 'homepage'); return; } } catch (e) { /* fall through to legacy */ }
    for (var k = 0; k < 5; k++) {
      try { var res = await legacyAttempt(); ok(res.po, res.ttl, 'legacy'); return; } catch (e) { /* fresh challenge next loop */ }
    }
    fail('all attempts failed');
  })();
})();
</script></body></html>"#;

#[cfg(test)]
mod tests {
    use super::*;

    fn challenge_data(ytcfg: Option<&str>) -> HomepageChallengeData {
        HomepageChallengeData {
            challenge_json: r#"{"program":"p1","globalName":"g1"}"#.to_string(),
            ytcfg: ytcfg.map(str::to_string),
        }
    }

    #[test]
    fn challenge_response_labels_its_source() {
        // The mint page reports the source back with the token, so a refused
        // token can be traced to homepage, tv_config, or legacy.
        let homepage = challenge_response_json(
            &challenge_data(Some(r#"{"EVENT_ID":"evt1"}"#)),
            ChallengeSource::Homepage,
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_str(&homepage).unwrap();
        assert_eq!(value["source"].as_str(), Some("homepage"));
        assert_eq!(value["challenge"]["program"].as_str(), Some("p1"));
        assert!(value["ytcfg"].as_str().unwrap().contains("evt1"));

        let tv_config =
            challenge_response_json(&challenge_data(None), ChallengeSource::TvConfig).unwrap();
        let value: serde_json::Value = serde_json::from_str(&tv_config).unwrap();
        assert_eq!(value["source"].as_str(), Some("tv_config"));
        assert_eq!(value["challenge"]["globalName"].as_str(), Some("g1"));
        assert!(value["ytcfg"].is_null());
    }

    #[test]
    fn challenge_response_rejects_a_broken_challenge() {
        let broken = HomepageChallengeData {
            challenge_json: "not json".to_string(),
            ytcfg: None,
        };
        assert_eq!(
            challenge_response_json(&broken, ChallengeSource::Homepage),
            None
        );
    }
}
