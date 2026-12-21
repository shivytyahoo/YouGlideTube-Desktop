use crate::api::innertube::InnertubeClient;
use crate::api::innertube::core::botguard::{generate_po_token, gvs_binding};
use crate::api::innertube::core::clients;
use crate::api::innertube::core::gate_tracker::{self, is_gated};
use crate::api::innertube::core::playback_session::{
    new_cpn, take_reload_token, with_session_params,
};
use crate::api::innertube::core::player_js;
use crate::api::innertube::core::player_requests::{PlaybackPriority, PlayerFlights};
use crate::api::innertube::core::remote_decoder;
use crate::api::innertube::core::utils::watch_next_body;
use crate::api::innertube::extractors::playability::{
    LadderReport, Refusal, check_playability_status, ends_the_ladder, is_better_report,
    is_bot_wall, map_playability_error,
};
use crate::api::innertube::extractors::watch_next;
use crate::api::innertube::json::loudness::loudness_db;
use crate::api::innertube::json::text::text_of;
use crate::api::innertube::json::thumbnail::thumbnail_url_from_array;
use crate::api::innertube::json::xtags::decode_xtags;
use crate::errors::{AppError, AppResult};
use crate::models::video::{
    AudioTrack, CaptionTrack, RelatedPage, SabrStreamInfo, StreamInfo, StreamVariant, VideoBasics,
    VideoDetails,
};
use crate::streaming::codec::VideoCodecFamily;
use crate::streaming::sabr::engine::decode_b64_loose;
use crate::streaming::sabr::selector::{CodecSupport, SabrFormat, select_formats};
use crate::streaming::sabr::{ClientProfile, SabrSessionDescriptor};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};
use tracing::{debug, info, warn};

/// How long any single client gets before the ladder moves on. A stuck client
/// must not hold up first frame when the next one down would have answered.
const PER_CLIENT_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(6000);

/// How long a resolved `player` response stays reusable.
///
/// Opening one video asks for the same response more than once: playback
/// resolves it, the metadata around the player asks again, and the prefetch
/// fired on click makes a third. The URLs it carries stay valid for hours, so a
/// window this short only ever collapses the requests belonging to a single
/// open — it is not a content cache.
const PLAYER_RESPONSE_TTL: Duration = Duration::from_secs(120);

/// Cap on retained responses. A player response is a large JSON document and
/// nothing beyond the few videos currently in flight is ever asked for again.
const PLAYER_RESPONSE_CACHE_CAPACITY: usize = 12;

/// How long video details wait for the `next` response (likes, views, publish
/// date) before returning without them.

/// Web clients mint a PO token and solve `n` before their SABR session can
/// start, so they get the longer budget the Android app gives them.
const WEB_PLAYER_TIMEOUT: Duration = Duration::from_secs(10);

/// Client ladder for playback. The fast path is the Lite player's exact
/// three-client sequential ladder — no auth, no PO token on any of them:
///
/// 1. `VISIONOS`: direct URLs with neither a PO token nor an `n` parameter, so it
///    reaches first frame fastest. It needs `visitorData` on the request; without
///    it the answer is a bot wall.
/// 2. `IOS_PRODUCER`: the same plain direct links, H.264 and AAC only (up to
///    1080p). It serves videos VISIONOS refuses, so it goes right after it.
/// 3. `ANDROID_VR` 1.65.10: Lite's third rung, asked before any attested or
///    token-minting client is touched.
///
/// Only when all three refuse do the silent healing fallbacks run, in order:
/// `ANDROID_KIDS` as an explicit step (label and kids videos the app clients
/// refuse), `MWEB`/`WEB` SABR racing `TV_TIZEN`, the older `ANDROID_VR`
/// builds, and `ANDROID` last — it usually answers with ciphered formats
/// only, which the playability check below skips without paying for them.
const PLAYER_CLIENT_LADDER: &[&clients::YouTubeClient] = &[
    &clients::VISIONOS,
    &clients::IOS_PRODUCER,
    &clients::ANDROID_VR_1_65_10,
    &clients::MWEB,
    &clients::WEB,
    // Past the walls the gated clients below stop at a minute, and the source
    // for label and kids videos the app clients refuse (the Android app #921, #1292).
    &clients::TV_TIZEN,
    &clients::ANDROID_VR,
    &clients::ANDROID_VR_NO_AUTH,
    &clients::ANDROID_VR_1_43_32,
    &clients::ANDROID,
];

/// The clients one forced playback method tries, and nothing else. A forced
/// method never walks the ladder: it asks only its own clients, in this
/// order, and reports the refusal when none of them plays the video.
///
/// `ANDROID_VR` is the 1.61.48 build, so the VR list is the gated set newest
/// first: 1.65.10, 1.61.48, no-auth, 1.43.32. `MOBILE` needs no entry of its
/// own: it is the same identity as `ANDROID` (client 3, 21.03.38), which
/// already closes the ladder as the last resort.
const FORCED_VISIONOS: &[&clients::YouTubeClient] = &[&clients::VISIONOS];
const FORCED_IOS_PRODUCER: &[&clients::YouTubeClient] = &[&clients::IOS_PRODUCER];
const FORCED_ANDROID_VR: &[&clients::YouTubeClient] = &[
    &clients::ANDROID_VR_1_65_10,
    &clients::ANDROID_VR_1_61_48,
    &clients::ANDROID_VR_NO_AUTH,
    &clients::ANDROID_VR_1_43_32,
];
const FORCED_KIDS: &[&clients::YouTubeClient] = &[&clients::ANDROID_KIDS];
const FORCED_SABR: &[&clients::YouTubeClient] = &[&clients::MWEB, &clients::WEB];
const FORCED_TV: &[&clients::YouTubeClient] = &[&clients::TV_TIZEN];

/// The clients a forced method name asks, or `None` for Auto and anything
/// unrecognised: both walk the full ladder.
fn forced_method_clients(method: &str) -> Option<&'static [&'static clients::YouTubeClient]> {
    match method {
        "visionos" => Some(FORCED_VISIONOS),
        "ios_producer" => Some(FORCED_IOS_PRODUCER),
        "android_vr" => Some(FORCED_ANDROID_VR),
        "kids" => Some(FORCED_KIDS),
        "sabr" => Some(FORCED_SABR),
        "tv" => Some(FORCED_TV),
        _ => None,
    }
}

/// The order to ask `ladder`'s clients in: demoted clients last. With VISIONOS demoted the
/// visitor is walled, and the web clients' SABR sessions stop at the same minute, so `TV_TIZEN`,
/// the measured way past that wall, goes first (the Android app #921).
fn walk_order(
    ladder: &[&'static clients::YouTubeClient],
    gated: impl Fn(&str) -> bool,
) -> Vec<&'static clients::YouTubeClient> {
    type Client = &'static clients::YouTubeClient;
    let (open, demoted): (Vec<Client>, Vec<Client>) = ladder
        .iter()
        .copied()
        .partition(|client| !gated(client.name));
    let mut order: Vec<Client> = open.into_iter().chain(demoted).collect();
    if gated(clients::VISIONOS.name)
        && let Some(index) = order
            .iter()
            .position(|client| client.name == clients::TV_TIZEN.name && !gated(client.name))
    {
        let tizen = order.remove(index);
        order.insert(0, tizen);
    }
    order
}

/// Keep the refusal that tells the user most, once the ladder is exhausted:
/// a bot wall is only reported when nothing else was said.
fn record_refusal(
    deferred_restriction: &mut Option<LadderReport>,
    refusal: Refusal,
    fresh_identity_walled: bool,
) {
    if is_better_report(
        deferred_restriction.as_ref().map(|report| &report.refusal),
        &refusal,
    ) {
        *deferred_restriction = Some(LadderReport {
            refusal,
            fresh_identity_walled,
        });
    }
}

/// Whether the Kids fallback runs before the next client in `remaining`:
/// every fast direct client has already been tried (none open ahead) and Kids
/// itself is not demoted. It is not a rung of the ladder array — it must
/// never run before the fast clients — and the live-manifest walk never
/// reaches it: that walk asks only for a manifest, which Kids never carries.
fn kids_step_due(
    remaining: &[&'static clients::YouTubeClient],
    gated: impl Fn(&str) -> bool,
    full_ladder: bool,
) -> bool {
    full_ladder && !gated(clients::ANDROID_KIDS.name) && !has_open_fast_client(remaining, &gated)
}

/// Whether an exhausted walk earns one re-roll and a second pass: every
/// refusal was a bot wall, so the identity — not the video — is the suspect.
/// A walk with no refusals at all (timeouts, missing tokens) earns none.
/// Shared with the music ladder, which follows the same re-roll-last rule.
pub(crate) fn earns_reroll(refusals: usize, wall_refusals: usize) -> bool {
    refusals > 0 && wall_refusals == refusals
}

/// Whether `client` may be asked with `po_token`: a web client is never sent
/// unattested, so a mint failure skips it instead of falling back to a bare
/// request.
fn may_attempt(client: &clients::YouTubeClient, po_token: Option<&str>) -> bool {
    !client.is_web_sabr() || po_token.is_some_and(|token| !token.is_empty())
}

/// Whether the response answers for the video asked for: the server
/// occasionally answers for a different video, and its streams must never
/// play as a win for the one requested. A response with no video id says
/// nothing either way, so it passes.
fn answers_requested_video(response: &Value, video_id: &str) -> bool {
    response["videoDetails"]["videoId"]
        .as_str()
        .is_none_or(|answered| answered == video_id)
}

/// Lite's fast ladder: the three direct clients that answer with plain URLs,
/// no auth and no attestation, asked sequentially in this order. The healing
/// steps behind them (Kids, the SABR-vs-Tizen race) pay a PO-token mint plus a
/// 10s budget per web client, so they wait until all three have refused — a
/// video VISIONOS calls unplayable is often one IOS_PRODUCER or ANDROID_VR
/// serves. The VR rung is the 1.65.10 build specifically; the older VR builds
/// further down the ladder are healing fallbacks, not fast clients, so they
/// must not hold the race up.
fn is_fast_direct_client(client: &clients::YouTubeClient) -> bool {
    matches!(client.name, "VISIONOS" | "IOS_PRODUCER")
        || (client.name == "ANDROID_VR" && client.version == clients::ANDROID_VR_1_65_10.version)
}

/// Whether an untried, un-gated fast client is still ahead in the walk. A
/// gated one sits at the end of the order and must not hold the race up.
fn has_open_fast_client(
    remaining: &[&'static clients::YouTubeClient],
    gated: impl Fn(&str) -> bool,
) -> bool {
    remaining
        .iter()
        .any(|client| is_fast_direct_client(client) && !gated(client.name))
}

/// A content refusal the clients agree on: the video itself is refused, not
/// the viewer — so SABR or Tizen is its only source. Live streams are
/// excluded: a refused live video is a premiere or an offline slate, which
/// ends the ladder on its own.
fn is_unplayable_refusal(refusal: &Refusal) -> bool {
    let status = refusal.playability["status"].as_str().unwrap_or_default();
    status.eq_ignore_ascii_case("UNPLAYABLE")
        && !refusal.playability["liveStreamability"].is_object()
}

/// The two sides of the SABR-vs-Tizen race, from the clients the walk has
/// not tried yet: the un-demoted web clients and an un-demoted Tizen. None
/// when either side is missing — a race with one side is just the walk, and
/// a demoted client stays demoted instead of being pulled forward.
fn race_participants(
    remaining: &[&'static clients::YouTubeClient],
    gated: impl Fn(&str) -> bool,
) -> Option<(
    Vec<&'static clients::YouTubeClient>,
    &'static clients::YouTubeClient,
)> {
    // Clients are `const`s, so each `&clients::X` is a fresh promotion with
    // its own address — identity is the name, as in `walk_order`, never the
    // pointer.
    let web: Vec<&'static clients::YouTubeClient> = remaining
        .iter()
        .copied()
        .filter(|client| {
            SABR_UPGRADE_CLIENTS
                .iter()
                .any(|web| client.name == web.name)
                && !gated(client.name)
        })
        .collect();
    let tizen = remaining
        .iter()
        .copied()
        .find(|client| client.name == clients::TV_TIZEN.name && !gated(client.name))?;
    if web.is_empty() {
        return None;
    }
    Some((web, tizen))
}

#[cfg(test)]
mod unplayable_race_tests {
    use super::*;
    use serde_json::json;

    fn refusal(status: &str, live: bool) -> Refusal {
        let mut playability = json!({ "status": status, "reason": "This video is not available" });
        if live {
            playability["liveStreamability"] = json!({});
        }
        Refusal {
            playability,
            has_video_details: true,
        }
    }

    #[test]
    fn unplayable_with_details_is_a_race_trigger() {
        assert!(is_unplayable_refusal(&refusal("UNPLAYABLE", false)));
        assert!(is_unplayable_refusal(&refusal("unplayable", false)));
    }

    #[test]
    fn walls_premieres_and_live_streams_are_not() {
        assert!(!is_unplayable_refusal(&refusal("LOGIN_REQUIRED", false)));
        assert!(!is_unplayable_refusal(&refusal(
            "LIVE_STREAM_OFFLINE",
            true
        )));
        assert!(!is_unplayable_refusal(&refusal("UNPLAYABLE", true)));
    }

    #[test]
    fn the_race_needs_an_open_web_client_and_an_open_tizen() {
        let remaining = [&clients::MWEB, &clients::WEB, &clients::TV_TIZEN];
        let (web, tizen) = race_participants(&remaining, |_| false).expect("both sides open");
        assert_eq!(web.len(), 2);
        assert_eq!(tizen.name, clients::TV_TIZEN.name);
    }

    #[test]
    fn the_race_waits_for_an_open_fast_client() {
        let remaining = [
            &clients::IOS_PRODUCER,
            &clients::MWEB,
            &clients::WEB,
            &clients::TV_TIZEN,
        ];
        assert!(has_open_fast_client(&remaining, |_| false));
        assert!(!has_open_fast_client(&remaining, |name| {
            name == "IOS_PRODUCER"
        }));
        assert!(!has_open_fast_client(
            &[&clients::MWEB, &clients::WEB, &clients::TV_TIZEN],
            |_| false
        ));
    }

    #[test]
    fn the_race_does_not_run_without_tizen_or_without_a_web_client() {
        assert!(race_participants(&[&clients::MWEB, &clients::WEB], |_| false).is_none());
        assert!(race_participants(&[&clients::TV_TIZEN], |_| false).is_none());
        assert!(race_participants(LIVE_MANIFEST_CLIENTS, |_| false).is_none());
    }

    #[test]
    fn the_fast_ladder_is_lites_three_clients_in_order() {
        let fast: Vec<(&str, &str)> = PLAYER_CLIENT_LADDER[..3]
            .iter()
            .map(|client| (client.name, client.version))
            .collect();
        assert_eq!(
            fast,
            [
                ("VISIONOS", "1.02"),
                ("IOS_PRODUCER", "0.147.945"),
                ("ANDROID_VR", "1.65.10"),
            ]
        );
        // No auth, no PO token on the fast path.
        for client in &PLAYER_CLIENT_LADDER[..3] {
            assert!(!client.login_supported, "{}", client.name);
            assert!(!client.use_web_po_tokens, "{}", client.name);
            assert!(is_fast_direct_client(client), "{}", client.name);
        }
        // The older VR builds are healing fallbacks, not fast clients.
        assert!(!is_fast_direct_client(&clients::ANDROID_VR));
        assert!(!is_fast_direct_client(&clients::ANDROID_VR_1_43_32));
        assert!(has_open_fast_client(
            &[&clients::ANDROID_VR_1_65_10, &clients::MWEB],
            |_| false
        ));
        assert!(!has_open_fast_client(
            &[&clients::ANDROID_VR, &clients::MWEB],
            |_| false
        ));
    }

    #[test]
    fn demoted_clients_stay_out_of_the_race() {
        let remaining = [&clients::MWEB, &clients::WEB, &clients::TV_TIZEN];
        assert!(race_participants(&remaining, |name| matches!(name, "MWEB" | "WEB")).is_none());
        assert!(race_participants(&remaining, |name| name == "TVHTML5").is_none());
    }
}

#[cfg(test)]
mod forced_method_tests {
    use super::*;

    fn client_names(clients: &[&clients::YouTubeClient]) -> Vec<&'static str> {
        clients.iter().map(|client| client.name).collect()
    }

    #[test]
    fn every_method_maps_to_its_clients_and_nothing_else() {
        assert_eq!(
            client_names(forced_method_clients("visionos").expect("visionos maps")),
            ["VISIONOS"]
        );
        assert_eq!(
            client_names(forced_method_clients("ios_producer").expect("ios_producer maps")),
            ["IOS_PRODUCER"]
        );
        assert_eq!(
            client_names(forced_method_clients("kids").expect("kids maps")),
            ["ANDROID_KIDS"]
        );
        assert_eq!(
            client_names(forced_method_clients("sabr").expect("sabr maps")),
            ["MWEB", "WEB"]
        );
        assert_eq!(
            client_names(forced_method_clients("tv").expect("tv maps")),
            ["TVHTML5"]
        );
    }

    #[test]
    fn android_vr_lists_the_gated_builds_newest_first() {
        let clients = forced_method_clients("android_vr").expect("android_vr maps");
        assert_eq!(
            clients
                .iter()
                .map(|client| client.version)
                .collect::<Vec<_>>(),
            ["1.65.10", "1.61.48", "1.61.48", "1.43.32"]
        );
        // The two 1.61.48 entries are different requests: the no-auth build
        // sends the Oculus-prefixed device string.
        assert_ne!(clients[1].user_agent, clients[2].user_agent);
        // The named 1.61.48 entry is the base VR build, not a second copy.
        assert_eq!(
            clients::ANDROID_VR_1_61_48.user_agent,
            clients::ANDROID_VR.user_agent
        );
    }

    #[test]
    fn auto_and_unknown_methods_walk_the_ladder() {
        assert!(forced_method_clients("auto").is_none());
        assert!(forced_method_clients("").is_none());
        assert!(forced_method_clients("dash").is_none());
    }

    #[tokio::test]
    async fn an_empty_forced_list_resolves_nothing() {
        let client = InnertubeClient::new();
        let mut restriction = None;
        assert!(
            client
                .try_forced_method("dQw4w9WgXcQ", &[], None, &mut restriction)
                .await
                .is_none()
        );
    }
}

/// A direct ladder that tops out below this height likely has its higher rungs
/// served only over SABR, so the web clients are asked too (the Android app's
/// `SabrRoutingPolicy`).
const SABR_UPGRADE_FLOOR: u64 = 720;
/// The longest a portrait or square upload runs and is still made a Short.
const SHORT_FRAME_MAX_SECONDS: u64 = 180;
/// How long a playable direct answer waits on that upgrade before it is used
/// as it is: the upgrade mints a token and may fetch the player script first.
const SABR_UPGRADE_BUDGET: Duration = Duration::from_secs(3);
const SABR_UPGRADE_CLIENTS: &[&clients::YouTubeClient] = &[&clients::MWEB, &clients::WEB];

/// Clients asked for a live broadcast's HLS/DASH manifest when the winning
/// client returned none. A live stream plays from its manifest, so this only
/// needs a client that exposes one, not one with a usable direct ladder.
const LIVE_MANIFEST_CLIENTS: &[&clients::YouTubeClient] =
    &[&clients::ANDROID_VR_1_65_10, &clients::VISIONOS];

/// The winning client of a ladder walk, plus what it was attested with.
#[derive(Clone)]
struct PlayerAttempt {
    response: Value,
    client: &'static clients::YouTubeClient,
    po_token: Option<String>,
    /// The visitor identity the response was issued to; a SABR session must
    /// present the same one.
    visitor_data: Option<String>,
}

struct CachedPlayerAttempt {
    attempt: PlayerAttempt,
    resolved_at: Instant,
}

pub(crate) fn playback_priority() -> &'static PlaybackPriority {
    static PRIORITY: OnceLock<PlaybackPriority> = OnceLock::new();
    PRIORITY.get_or_init(PlaybackPriority::default)
}

/// Successful ladder walks, keyed by video id. Only an `OK` response is stored,
/// so a restricted or unplayable video always walks the ladder again and keeps
/// reporting its own `AppError` variant rather than a cached generic failure.
fn player_response_cache() -> &'static Mutex<HashMap<String, CachedPlayerAttempt>> {
    static CACHE: OnceLock<Mutex<HashMap<String, CachedPlayerAttempt>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cached_player_attempt(video_id: &str) -> Option<PlayerAttempt> {
    let mut cache = player_response_cache().lock().ok()?;
    let entry = cache.get(video_id)?;
    if entry.resolved_at.elapsed() >= PLAYER_RESPONSE_TTL {
        cache.remove(video_id);
        return None;
    }
    Some(entry.attempt.clone())
}

fn store_player_attempt(video_id: &str, attempt: &PlayerAttempt) {
    let Ok(mut cache) = player_response_cache().lock() else {
        return;
    };
    cache.retain(|_, entry| entry.resolved_at.elapsed() < PLAYER_RESPONSE_TTL);
    if cache.len() >= PLAYER_RESPONSE_CACHE_CAPACITY {
        if let Some(oldest) = cache
            .iter()
            .min_by_key(|(_, entry)| entry.resolved_at)
            .map(|(key, _)| key.clone())
        {
            cache.remove(&oldest);
        }
    }
    cache.insert(
        video_id.to_string(),
        CachedPlayerAttempt {
            attempt: attempt.clone(),
            resolved_at: Instant::now(),
        },
    );
}

fn invalidate_player_response(video_id: &str) {
    if let Ok(mut cache) = player_response_cache().lock() {
        cache.remove(video_id);
    }
}

/// Drop every cached ladder answer. Each entry carries the streams (and the
/// visitor identity) it was resolved under; after a rotation those URLs
/// belong to the old identity and must be re-walked, not replayed. Entries
/// expire on their own after [`PLAYER_RESPONSE_TTL`] and number at most
/// [`PLAYER_RESPONSE_CACHE_CAPACITY`], so a heal drops at most a few
/// re-walks — never a quality switch, which re-resolves the same video and
/// finds the fresh answer.
pub(crate) fn clear_player_response_cache() {
    if let Ok(mut cache) = player_response_cache().lock() {
        cache.clear();
    }
}

fn check_needs_reload(val: &Value) -> bool {
    if let Some(status) = val["playabilityStatus"]["status"].as_str() {
        if status
            .to_ascii_lowercase()
            .contains("page needs to be reloaded")
        {
            return true;
        }
    }
    if let Some(reason) = val["playabilityStatus"]["reason"].as_str() {
        if reason
            .to_ascii_lowercase()
            .contains("page needs to be reloaded")
        {
            return true;
        }
    }
    false
}

fn validate_stream_url(stream_url: &str, video_id: &str) -> AppResult<String> {
    let parsed_url = reqwest::Url::parse(stream_url).map_err(|error| {
        AppError::Extractor(format!(
            "Failed to parse extracted stream URL for video {video_id}: {error}"
        ))
    })?;

    let has_throttling_parameter = parsed_url
        .query_pairs()
        .any(|(key, value)| key == "n" && !value.is_empty())
        && !remote_decoder::was_solved(stream_url);

    if has_throttling_parameter {
        return Err(AppError::Extractor(format!(
            "Stream URL for video {video_id} still requires throttling parameter deobfuscation"
        )));
    }

    Ok(parsed_url.into())
}

fn extract_stream_url_from_format(format: &Value, video_id: &str) -> AppResult<Option<String>> {
    if let Some(url) = format["url"].as_str() {
        return validate_stream_url(url, video_id).map(Some);
    }

    let Some(cipher_string) = format["cipher"]
        .as_str()
        .or_else(|| format["signatureCipher"].as_str())
    else {
        return Ok(None);
    };

    let query_url = reqwest::Url::parse(&format!("https://example.invalid/?{cipher_string}"))
        .map_err(|error| {
            AppError::Extractor(format!(
                "Failed to parse stream cipher for video {video_id}: {error}"
            ))
        })?;

    let mut base_url = None;
    let mut signature_parameter = None;
    let mut direct_signature = None;
    let mut encrypted_signature = None;

    for (key, value) in query_url.query_pairs() {
        match key.as_ref() {
            "url" => base_url = Some(value.into_owned()),
            "sp" => signature_parameter = Some(value.into_owned()),
            "sig" | "signature" => direct_signature = Some(value.into_owned()),
            "s" => encrypted_signature = Some(value.into_owned()),
            _ => {}
        }
    }

    let Some(base_url) = base_url else {
        return Err(AppError::Extractor(format!(
            "Cipher-protected format for video {video_id} is missing its base URL"
        )));
    };

    if let Some(signature) = direct_signature {
        let parameter_name = signature_parameter.unwrap_or_else(|| "signature".to_string());
        let mut parsed_url = reqwest::Url::parse(&base_url).map_err(|error| {
            AppError::Extractor(format!(
                "Failed to parse signed stream URL for video {video_id}: {error}"
            ))
        })?;

        parsed_url
            .query_pairs_mut()
            .append_pair(&parameter_name, &signature);

        return validate_stream_url(parsed_url.as_ref(), video_id).map(Some);
    }

    if encrypted_signature.is_some() {
        return Err(AppError::Extractor(format!(
            "Cipher-protected stream for video {video_id} still requires signature deobfuscation"
        )));
    }

    validate_stream_url(&base_url, video_id).map(Some)
}

/// The tallest video format a response lists, URL or not: a SABR answer lists
/// its formats without URLs.
fn max_video_height(streaming_data: &Value) -> u64 {
    ["formats", "adaptiveFormats"]
        .iter()
        .filter_map(|key| streaming_data[*key].as_array())
        .flatten()
        .filter(|format| {
            format["mimeType"]
                .as_str()
                .is_some_and(|mime| mime.starts_with("video/"))
        })
        .filter_map(quality_height)
        .max()
        .unwrap_or(0)
}

/// Whether a video is a Short, from its frame: every upload of three minutes or
/// less that is portrait or square is made a Short, and `VISIONOS` says nothing
/// else about it. `None` when no video format gives its size.
fn is_short_by_frame(streaming_data: &Value, duration_seconds: Option<u64>) -> Option<bool> {
    let (width, height) = ["formats", "adaptiveFormats"]
        .iter()
        .filter_map(|key| streaming_data[*key].as_array())
        .flatten()
        .filter(|format| {
            format["mimeType"]
                .as_str()
                .is_some_and(|mime| mime.starts_with("video/"))
        })
        .find_map(|format| Some((format["width"].as_u64()?, format["height"].as_u64()?)))?;
    if height < width {
        return Some(false);
    }
    duration_seconds.map(|seconds| seconds <= SHORT_FRAME_MAX_SECONDS)
}

fn quality_height(format: &Value) -> Option<u64> {
    format["height"].as_u64().or_else(|| {
        format["qualityLabel"].as_str().and_then(|label| {
            let digits = label
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect::<String>();
            digits.parse::<u64>().ok()
        })
    })
}

fn parse_range_value(range: &Value) -> (Option<u64>, Option<u64>) {
    (
        range["start"]
            .as_str()
            .and_then(|value| value.parse::<u64>().ok()),
        range["end"]
            .as_str()
            .and_then(|value| value.parse::<u64>().ok()),
    )
}

fn parse_approx_duration_ms(format: &Value) -> Option<u64> {
    format["approxDurationMs"]
        .as_str()
        .and_then(|value| value.parse::<u64>().ok())
}

fn parse_content_length(format: &Value) -> Option<u64> {
    format["contentLength"]
        .as_str()
        .and_then(|value| value.parse::<u64>().ok())
        .or_else(|| format["contentLength"].as_u64())
}

fn append_or_replace_query_param(raw_url: &str, key: &str, value: &str) -> Option<String> {
    let mut url = reqwest::Url::parse(raw_url).ok()?;
    let query_pairs: Vec<(String, String)> = url
        .query_pairs()
        .filter(|(existing_key, _)| existing_key != key)
        .map(|(existing_key, existing_value)| {
            (existing_key.into_owned(), existing_value.into_owned())
        })
        .collect();
    url.query_pairs_mut()
        .clear()
        .extend_pairs(query_pairs)
        .append_pair(key, value);
    Some(url.to_string())
}

fn caption_url(base_url: &str, translated_language_code: Option<&str>) -> Option<String> {
    let url = if let Some(language_code) = translated_language_code {
        append_or_replace_query_param(base_url, "tlang", language_code)?
    } else {
        base_url.to_string()
    };
    append_or_replace_query_param(&url, "fmt", "vtt")
}

/// The sphere layout of a 360 video, read from its video formats' `projectionType`.
/// Any equirectangular format makes the video one, since some formats of a 360
/// upload are listed as rectangular.
fn stream_projection(streaming_data: &Value) -> Option<String> {
    let video_formats = ["adaptiveFormats", "formats"]
        .iter()
        .filter_map(|key| streaming_data[*key].as_array())
        .flatten()
        .filter(|format| {
            format["mimeType"]
                .as_str()
                .is_some_and(|mime| mime.starts_with("video/"))
        });
    let mut projection = None;
    for format in video_formats {
        match format["projectionType"].as_str() {
            Some("EQUIRECTANGULAR") => return Some("equirectangular".to_string()),
            Some("EQUIRECTANGULAR_THREED_TOP_BOTTOM") => {
                projection = Some("equirectangular_top_bottom".to_string());
            }
            _ => {}
        }
    }
    projection
}

fn format_is_video(format: &Value) -> bool {
    format["mimeType"]
        .as_str()
        .map(|mime| mime.starts_with("video/"))
        .unwrap_or(false)
        && format["qualityLabel"].as_str().is_some()
}

fn build_stream_variant_from_format(
    format: &Value,
    video_id: &str,
    is_progressive: bool,
) -> AppResult<Option<StreamVariant>> {
    if !format_is_video(format) {
        return Ok(None);
    }

    let itag = format["itag"]
        .as_i64()
        .map(|value| value.to_string())
        .unwrap_or_else(|| format["quality"].as_str().unwrap_or("unknown").to_string());
    let height = quality_height(format);
    let quality_label = format["qualityLabel"]
        .as_str()
        .map(ToOwned::to_owned)
        .or_else(|| height.map(|h| format!("{h}p")))
        .unwrap_or_else(|| "Auto".to_string());

    let local_url = extract_stream_url_from_format(format, video_id)?.unwrap_or_default();
    let is_playable = !local_url.is_empty();
    let (init_range_start, init_range_end) = parse_range_value(&format["initRange"]);
    let (index_range_start, index_range_end) = parse_range_value(&format["indexRange"]);

    Ok(Some(StreamVariant {
        id: itag,
        local_url,
        quality_label,
        mime_type: format["mimeType"].as_str().map(ToOwned::to_owned),
        width: format["width"].as_u64(),
        height,
        fps: format["fps"].as_u64(),
        is_hdr: is_hdr_format(format),
        bitrate: format["bitrate"].as_u64(),
        content_length: parse_content_length(format),
        is_default: false,
        is_playable,
        has_audio: is_progressive,
        is_video_only: !is_progressive,
        delivery_method: if is_progressive {
            "progressive"
        } else {
            "adaptive"
        }
        .to_string(),
        init_range_start,
        init_range_end,
        index_range_start,
        index_range_end,
        approx_duration_ms: parse_approx_duration_ms(format),
    }))
}

/// Whether a `/player` format is HDR, from its color info. The HDR transfer
/// functions are SMPTE ST 2084 (PQ: HDR10 and Dolby Vision) and ARIB STD B67
/// (HLG); SDR transfers (BT.709, SMPTE 170M) never match, and a format with
/// no color info is not HDR.
fn is_hdr_format(format: &Value) -> bool {
    matches!(
        format["colorInfo"]["transferCharacteristics"].as_str(),
        Some("COLOR_TRANSFER_CHARACTERISTICS_SMPTE_ST_2084")
            | Some("COLOR_TRANSFER_CHARACTERISTICS_ARIB_STD_B67")
    )
}

fn collect_stream_variants(
    streaming_data: &Value,
    video_id: &str,
) -> (Vec<StreamVariant>, Option<AppError>) {
    let mut variants = Vec::new();
    let mut last_error = None;

    if let Some(formats) = streaming_data["formats"].as_array() {
        for format in formats {
            match build_stream_variant_from_format(format, video_id, true) {
                Ok(Some(variant)) => variants.push(variant),
                Ok(None) => {}
                Err(error) => last_error = Some(error),
            }
        }
    }

    if let Some(adaptive_formats) = streaming_data["adaptiveFormats"].as_array() {
        for format in adaptive_formats {
            if format_is_video(format) {
                match build_stream_variant_from_format(format, video_id, false) {
                    Ok(Some(variant)) => variants.push(variant),
                    Ok(None) => {}
                    Err(error) => last_error = Some(error),
                }
            }
        }
    }

    let mut variants = lite_video_ladder(variants);

    if let Some(default_index) = variants.iter().position(|variant| variant.is_playable) {
        if let Some(default) = variants.get_mut(default_index) {
            default.is_default = true;
        }
    }

    (variants, last_error)
}

/// The rung a variant belongs to: its smaller picture dimension, so a
/// portrait 1080x1920 stream is the 1080p rung, not a 1920p one.
fn rung_height(variant: &StreamVariant) -> u64 {
    match (variant.width, variant.height) {
        (Some(width), Some(height)) if width > 0 && height > 0 => width.min(height),
        _ => variant.height.unwrap_or(0),
    }
}

/// Whether `candidate` beats `current` for one rung, Lite's rule: the
/// preferred codec family wins (AV1, then VP9, then AVC), then the lightest
/// stream in that family. No frame-rate priority — a 60 fps twin carries far
/// more bits than its 30 fps sibling at the same height, and more bits at
/// the same height only cost network and decode.
fn better_rung_variant(candidate: &StreamVariant, current: &StreamVariant) -> bool {
    // A rung that cannot play at all loses to one that can, whatever family
    // it is in: ciphered formats carry no usable URL.
    if candidate.is_playable != current.is_playable {
        return candidate.is_playable;
    }
    let rank = |variant: &StreamVariant| {
        VideoCodecFamily::from_mime(variant.mime_type.as_deref().unwrap_or_default()).lite_rank()
    };
    if rank(candidate) != rank(current) {
        return rank(candidate) < rank(current);
    }
    let candidate_bitrate = candidate.bitrate.unwrap_or(0);
    let current_bitrate = current.bitrate.unwrap_or(0);
    candidate_bitrate > 0 && (current_bitrate == 0 || candidate_bitrate < current_bitrate)
}

/// The Lite player's video ladder: exactly one adaptive variant per rung —
/// the lightest stream at that height in the preferred family — so one
/// adaptive selection downloads at a time and Auto climbs the lightest
/// rungs the response offers. HDR variants are dropped wherever an SDR
/// variant of the same family and rung exists (Lite's rule for a display
/// without HDR; the desktop cannot promise an HDR surface, and an HDR stream
/// tone-mapped by a software path looks washed out and costs decode). A rung
/// that only exists in HDR is kept, so no height disappears.
///
/// Progressive formats are not ladder rungs; they stay as the whole-file
/// fallback, deduped as before.
fn lite_video_ladder(variants: Vec<StreamVariant>) -> Vec<StreamVariant> {
    let (adaptive, progressive): (Vec<StreamVariant>, Vec<StreamVariant>) = variants
        .into_iter()
        .partition(|variant| variant.is_video_only && rung_height(variant) > 0);

    // (rung, family) pairs that have an SDR variant, for the HDR rule below.
    let sdr_rungs: HashSet<(u64, VideoCodecFamily)> = adaptive
        .iter()
        .filter(|variant| !variant.is_hdr)
        .map(|variant| {
            (
                rung_height(variant),
                VideoCodecFamily::from_mime(variant.mime_type.as_deref().unwrap_or_default()),
            )
        })
        .collect();
    let has_sdr_sibling = |hdr: &StreamVariant| {
        sdr_rungs.contains(&(
            rung_height(hdr),
            VideoCodecFamily::from_mime(hdr.mime_type.as_deref().unwrap_or_default()),
        ))
    };
    let mut by_rung: std::collections::BTreeMap<u64, StreamVariant> =
        std::collections::BTreeMap::new();
    for variant in adaptive {
        if variant.is_hdr && has_sdr_sibling(&variant) {
            continue;
        }
        match by_rung.get(&rung_height(&variant)) {
            Some(current) if !better_rung_variant(&variant, current) => {}
            _ => {
                by_rung.insert(rung_height(&variant), variant);
            }
        }
    }
    let mut ladder: Vec<StreamVariant> = by_rung.into_values().collect();
    ladder.sort_by(|a, b| {
        rung_height(b)
            .cmp(&rung_height(a))
            .then_with(|| {
                VideoCodecFamily::from_mime(a.mime_type.as_deref().unwrap_or_default())
                    .lite_rank()
                    .cmp(
                        &VideoCodecFamily::from_mime(b.mime_type.as_deref().unwrap_or_default())
                            .lite_rank(),
                    )
            })
            .then_with(|| a.bitrate.unwrap_or(0).cmp(&b.bitrate.unwrap_or(0)))
    });

    let mut seen = HashSet::new();
    let mut progressive: Vec<StreamVariant> = progressive
        .into_iter()
        .filter(|variant| {
            let key = format!(
                "{}:{}:{}:{}",
                variant.quality_label,
                variant.fps.unwrap_or(0),
                variant.is_playable,
                variant.mime_type.as_deref().unwrap_or_default(),
            );
            seen.insert(key)
        })
        .collect();
    progressive.sort_by(|a, b| {
        b.height
            .unwrap_or(0)
            .cmp(&a.height.unwrap_or(0))
            .then_with(|| b.is_playable.cmp(&a.is_playable))
            .then_with(|| b.bitrate.unwrap_or(0).cmp(&a.bitrate.unwrap_or(0)))
    });

    ladder.extend(progressive);
    ladder
}

fn is_speech_track(track: &Value) -> bool {
    track["kind"]
        .as_str()
        .is_some_and(|kind| kind.eq_ignore_ascii_case("asr"))
        || track["vssId"]
            .as_str()
            .is_some_and(|id| id.starts_with("a."))
}

// The speech track, as the official apps ask for a translation: timedtext
// refuses translations of an authored track more often. An auto-dub's speech
// track is passed over, since translating it would translate the dub.
fn translation_source(tracks: &[Value]) -> Option<&Value> {
    let translatable: Vec<&Value> = tracks
        .iter()
        .filter(|track| {
            track["isTranslatable"].as_bool().unwrap_or(false)
                && track["baseUrl"].as_str().is_some()
        })
        .collect();
    let is_dub_transcript = |track: &Value| {
        track["baseUrl"]
            .as_str()
            .is_some_and(|url| url.contains("variant=timing-optimized"))
    };
    translatable
        .iter()
        .find(|track| is_speech_track(track) && !is_dub_transcript(track))
        .or_else(|| translatable.iter().find(|track| !is_speech_track(track)))
        .or_else(|| translatable.first())
        .copied()
}

fn collect_caption_tracks(response: &Value) -> Vec<CaptionTrack> {
    let renderer = &response["captions"]["playerCaptionsTracklistRenderer"];
    let Some(tracks) = renderer["captionTracks"].as_array() else {
        return Vec::new();
    };

    let mut captions = Vec::new();
    let mut native_language_codes = HashSet::new();

    for (index, track) in tracks.iter().enumerate() {
        let Some(base_url) = track["baseUrl"].as_str() else {
            continue;
        };
        let language_code = track["languageCode"].as_str().unwrap_or("und").to_string();
        native_language_codes.insert(language_code.clone());
        let label = text_of(&track["name"]).unwrap_or_else(|| language_code.clone());
        let is_auto_generated = is_speech_track(track);
        let Some(url) = caption_url(base_url, None) else {
            continue;
        };

        captions.push(CaptionTrack {
            id: format!("caption-{index}-{language_code}"),
            label,
            language_code,
            url,
            is_auto_generated,
            is_translation: false,
        });
    }

    if let Some(track) = translation_source(tracks) {
        let base_url = track["baseUrl"].as_str().unwrap_or_default();
        if let Some(translation_languages) = renderer["translationLanguages"].as_array() {
            let mut seen_translations = HashSet::new();
            for language in translation_languages {
                let Some(language_code) = language["languageCode"].as_str() else {
                    continue;
                };
                if native_language_codes.contains(language_code)
                    || !seen_translations.insert(language_code.to_string())
                {
                    continue;
                }
                let Some(url) = caption_url(base_url, Some(language_code)) else {
                    continue;
                };
                let label =
                    text_of(&language["languageName"]).unwrap_or_else(|| language_code.to_string());

                captions.push(CaptionTrack {
                    id: format!("caption-translated-{language_code}"),
                    label,
                    language_code: language_code.to_string(),
                    url,
                    is_auto_generated: true,
                    is_translation: true,
                });
            }
        }
    }

    captions
}

// Build the audio track list from a player response's `adaptiveFormats`. The PO
// token is never appended to these GVS media URLs (it belongs only on the player
// request body and the SABR `StreamerContext`); a stale/wrong `&pot=` 403s.
/// One audio format plus the signals used to choose between duplicates of it.
///
/// Needed because a client can return the same itag more than once: VISIONOS
/// ships a plain copy and an `xtags`-tagged variant (descriptive/dubbed content)
/// of every audio itag, and both carry identical identity fields, so they collide
/// on the same dedup key.
struct AudioCandidate {
    track: AudioTrack,
    /// `audioIsDefault` as the response stated it, if it stated anything at all.
    declared_default: Option<bool>,
    is_auto_dubbed: bool,
    /// The dynamic-range compressed copy (`xtags` `drc=1` or `isDrc`).
    is_drc: bool,
    has_xtags: bool,
}

impl AudioCandidate {
    /// Preference order between two formats that share an identity key, best last.
    ///
    /// The normal copy outranks its DRC twin, whose bitrate differs by a few
    /// bytes a second, so bitrate alone picked the loudness-flattened one;
    /// with Stable volume on, the DRC twin is the one asked for. A
    /// plain twin then outranks a tagged one: googlevideo refused sustained
    /// playback on some tagged variants, so a higher bitrate there bought a
    /// stream that died partway in.
    fn rank(&self, stable_volume: bool) -> (bool, bool, bool, bool, u64) {
        (
            self.is_drc == stable_volume,
            self.declared_default.unwrap_or(false),
            !self.is_auto_dubbed,
            !self.has_xtags,
            self.track.bitrate.unwrap_or(0),
        )
    }
}

/// How much louder than the site's target the video plays, for normalising
/// volume across videos.
fn stream_loudness_db(player: &Value, streaming_data: &Value) -> Option<f64> {
    let audio_format = streaming_data["adaptiveFormats"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|format| {
            format["mimeType"]
                .as_str()
                .is_some_and(|mime| mime.starts_with("audio/"))
                && format["loudnessDb"].is_number()
        })
        .unwrap_or(&Value::Null);
    loudness_db(&player["playerConfig"]["audioConfig"], audio_format)
}

/// The `audio_track_type` an `xtags` `acont` names, when it names one.
fn track_type_from_acont(acont: &str) -> Option<&'static str> {
    match acont {
        "original" => Some("original"),
        "dubbed" => Some("dubbed"),
        "dubbed-auto" => Some("dubbed-auto"),
        _ => None,
    }
}

/// Resolve the audio tracks a player response offers, one per audio identity.
///
/// Public so `tests/audio_tracks.rs` can exercise the duplicate-resolution rules
/// against real response shapes; nothing outside extraction calls it.
pub fn collect_audio_tracks(streaming_data: &Value, user_agent: &str) -> Vec<AudioTrack> {
    collect_audio_tracks_preferring(
        streaming_data,
        user_agent,
        super::audio_preference::prefers_stable_volume(),
    )
}

/// [`collect_audio_tracks`] with the stable-volume preference given, not read
/// from the setting.
pub fn collect_audio_tracks_preferring(
    streaming_data: &Value,
    user_agent: &str,
    stable_volume: bool,
) -> Vec<AudioTrack> {
    let mut candidates_by_key: HashMap<String, AudioCandidate> = HashMap::new();

    if let Some(adaptive_formats) = streaming_data["adaptiveFormats"].as_array() {
        for format in adaptive_formats {
            let Some(mime) = format["mimeType"].as_str() else {
                continue;
            };
            if !mime.starts_with("audio/") {
                continue;
            }

            let audio_track = &format["audioTrack"];
            let itag = format["itag"]
                .as_i64()
                .map(|itag| itag.to_string())
                .unwrap_or_else(|| "unknown".to_string());
            let id = audio_track["id"]
                .as_str()
                .map(ToOwned::to_owned)
                .or_else(|| format["itag"].as_i64().map(|itag| format!("itag-{itag}")))
                .unwrap_or_else(|| "default".to_string());
            let language_code = audio_track_language_code(audio_track, &id);
            let label = audio_track["displayName"]
                .as_str()
                .filter(|value| !value.is_empty())
                .map(ToOwned::to_owned)
                .or_else(|| language_code.clone())
                .unwrap_or_else(|| "Original audio".to_string());
            let local_url = match extract_stream_url_from_format(format, "audio-track") {
                Ok(Some(url)) => url,
                Ok(None) => continue,
                Err(_) => continue,
            };

            let bitrate = format["bitrate"]
                .as_u64()
                .or_else(|| format["averageBitrate"].as_u64());
            let (init_range_start, init_range_end) = parse_range_value(&format["initRange"]);
            let (index_range_start, index_range_end) = parse_range_value(&format["indexRange"]);
            let is_auto_dubbed = audio_track["isAutoDubbed"].as_bool().unwrap_or(false);
            // Only the response's own claim — never position in the list. Deriving
            // it positionally meant the flag could be silently dropped when a later
            // duplicate replaced the entry holding it, leaving no default at all.
            let declared_default = audio_track["audioIsDefault"].as_bool();
            let raw_xtags = format["xtags"].as_str().filter(|value| !value.is_empty());
            let has_xtags = raw_xtags.is_some();
            let xtags = raw_xtags.map(decode_xtags).unwrap_or_default();
            let is_drc = format["isDrc"].as_bool().unwrap_or(false)
                || xtags.get("drc").is_some_and(|value| value == "1");
            let tagged_type = xtags
                .get("acont")
                .and_then(|acont| track_type_from_acont(acont));
            let is_default = declared_default.unwrap_or(false);
            let mime_type = format["mimeType"].as_str().map(ToOwned::to_owned);
            let track_key = audio_track_identity_key(
                audio_track,
                &id,
                language_code.as_deref(),
                mime_type.as_deref(),
            );
            let candidate = AudioCandidate {
                track: AudioTrack {
                    id: format!("{id}-{itag}"),
                    label,
                    language_code,
                    audio_track_type: Some(
                        tagged_type
                            .unwrap_or(if is_default { "original" } else { "alternate" })
                            .to_string(),
                    ),
                    local_url,
                    mime_type,
                    bitrate,
                    content_length: parse_content_length(format),
                    is_default,
                    available: is_default,
                    init_range_start,
                    init_range_end,
                    index_range_start,
                    index_range_end,
                    approx_duration_ms: parse_approx_duration_ms(format),
                    user_agent: Some(user_agent.to_string()),
                },
                declared_default,
                is_auto_dubbed,
                is_drc,
                has_xtags,
            };

            match candidates_by_key.get(&track_key) {
                Some(existing) if existing.rank(stable_volume) >= candidate.rank(stable_volume) => {
                }
                _ => {
                    candidates_by_key.insert(track_key, candidate);
                }
            }
        }
    }

    let mut candidates: Vec<AudioCandidate> = candidates_by_key.into_values().collect();
    candidates.sort_by_key(|candidate| std::cmp::Reverse(candidate.rank(stable_volume)));

    // Many responses never flag a default at all — VISIONOS omits `audioTrack`
    // entirely on videos with no dubs. Promote the best candidate rather than
    // returning a list with no default: `build_synthetic_dash_manifest` selects on
    // that flag, and with nothing marked it emits no manifest, which degrades
    // playback to a video-only stream with no audio at all.
    if !candidates
        .iter()
        .any(|candidate| candidate.track.is_default)
    {
        if let Some(best) = candidates.first_mut() {
            best.track.is_default = true;
            best.track.available = true;
            best.track.audio_track_type = Some("original".to_string());
        }
    }

    let mut tracks: Vec<AudioTrack> = candidates
        .into_iter()
        .map(|candidate| candidate.track)
        .collect();
    tracks.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| a.label.cmp(&b.label))
            .then_with(|| b.bitrate.unwrap_or(0).cmp(&a.bitrate.unwrap_or(0)))
    });

    tracks
}

/// Lite's audio ladder: per language track, AAC first (Opus only when that
/// track has no AAC), capped at the top two bitrates. The manifest puts both
/// in the language's one adaptation set, so audio adapts between them
/// without a language switch; the menu lists the language once.
pub fn select_playable_audio_tracks(tracks: &[AudioTrack]) -> Vec<AudioTrack> {
    let language_key = |track: &AudioTrack| -> String {
        track
            .language_code
            .clone()
            .unwrap_or_else(|| track.label.clone())
    };
    let is_aac = |track: &AudioTrack| {
        track
            .mime_type
            .as_deref()
            .is_some_and(|mime| mime.contains("mp4a"))
    };

    let mut by_language: Vec<(String, Vec<AudioTrack>)> = Vec::new();
    for track in tracks {
        let key = language_key(track);
        match by_language
            .iter_mut()
            .find(|(existing, _)| *existing == key)
        {
            Some((_, group)) => group.push(track.clone()),
            None => by_language.push((key, vec![track.clone()])),
        }
    }

    // The language the response marks default, remembered before the AAC
    // filter can drop the flagged rung itself.
    let default_language = by_language
        .iter()
        .find(|(_, group)| group.iter().any(|track| track.is_default))
        .map(|(key, _)| key.clone());

    let mut selected: Vec<AudioTrack> = Vec::new();
    for (_, group) in by_language {
        let aac: Vec<AudioTrack> = group
            .iter()
            .filter(|track| is_aac(track))
            .cloned()
            .collect();
        let mut ladder = if aac.is_empty() { group } else { aac };
        ladder.sort_by(|a, b| b.bitrate.unwrap_or(0).cmp(&a.bitrate.unwrap_or(0)));
        ladder.truncate(2);
        selected.extend(ladder.into_iter().map(|mut track| {
            // Every surviving track carries a direct URL that googlevideo serves,
            // so all of them are offerable; `available` only ever marks a track the
            // player must refuse.
            track.available = true;
            track
        }));
    }

    selected.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| a.label.cmp(&b.label))
            .then_with(|| b.bitrate.unwrap_or(0).cmp(&a.bitrate.unwrap_or(0)))
    });
    // Both rungs of the original track can carry the default flag; the menu
    // and the manifest's Role=main want exactly one.
    let mut seen_default = false;
    for track in &mut selected {
        if track.is_default {
            track.is_default = !seen_default;
            seen_default = true;
        }
    }
    if !seen_default {
        // The flagged rung was filtered out (an Opus default under the AAC
        // rule); the default language's top surviving rung takes the flag so
        // the manifest still has a Role=main set.
        let target = default_language.as_ref().and_then(|language| {
            selected
                .iter()
                .position(|track| &language_key(track) == language)
        });
        if let Some(track) = selected.get_mut(target.unwrap_or(0)) {
            track.is_default = true;
        }
    }

    selected
}

fn audio_track_language_code(audio_track: &Value, id: &str) -> Option<String> {
    if let Some(language_code) = audio_track["languageCode"]
        .as_str()
        .filter(|value| !value.is_empty())
    {
        return Some(language_code.to_string());
    }

    let suffix = id
        .rsplit_once('_')
        .map(|(_, suffix)| suffix)
        .filter(|value| looks_like_language_code(value));
    if let Some(language_code) = suffix {
        return Some(language_code.to_string());
    }

    let prefix = id
        .split_once('.')
        .map(|(prefix, _)| prefix)
        .filter(|value| looks_like_language_code(value));
    if let Some(language_code) = prefix {
        return Some(language_code.to_string());
    }

    id.rsplit_once('.')
        .map(|(_, suffix)| suffix)
        .filter(|value| looks_like_language_code(value))
        .map(ToOwned::to_owned)
}

fn audio_track_identity_key(
    audio_track: &Value,
    id: &str,
    language_code: Option<&str>,
    mime_type: Option<&str>,
) -> String {
    let identity = audio_track["displayName"]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(|value| format!("name:{value}"))
        .or_else(|| language_code.map(|value| format!("lang:{value}")))
        .unwrap_or_else(|| format!("id:{id}"));
    format!("{identity}|{}", mime_type.unwrap_or_default())
}

fn looks_like_language_code(value: &str) -> bool {
    (2..=12).contains(&value.len())
        && value
            .chars()
            .all(|c| c.is_ascii_alphabetic() || c == '-' || c == '_')
        && value.chars().any(|c| c.is_ascii_alphabetic())
}

fn extract_duration_seconds_from_player_response(response: &Value) -> Option<u64> {
    response["videoDetails"]["lengthSeconds"]
        .as_str()
        .and_then(|value| value.parse::<u64>().ok())
        .or_else(|| {
            response["microformat"]["playerMicroformatRenderer"]["lengthSeconds"]
                .as_str()
                .and_then(|value| value.parse::<u64>().ok())
        })
        .or_else(|| {
            response["streamingData"]["adaptiveFormats"]
                .as_array()
                .and_then(|formats| formats.first())
                .and_then(|format| format["approxDurationMs"].as_str())
                .and_then(|value| value.parse::<u64>().ok())
                .map(|duration_ms| duration_ms / 1000)
        })
}

// ---------------------------------------------------------------------------
// SABR metadata extraction
// ---------------------------------------------------------------------------

fn parse_sabr_formats(streaming_data: &Value) -> Vec<SabrFormat> {
    let mut formats = Vec::new();
    let Some(adaptive) = streaming_data["adaptiveFormats"].as_array() else {
        return formats;
    };
    for format in adaptive {
        let Some(itag) = format["itag"].as_i64() else {
            continue;
        };
        let mime_type = format["mimeType"].as_str().unwrap_or_default().to_string();
        if mime_type.is_empty() {
            continue;
        }
        let is_audio = mime_type.starts_with("audio/");
        let last_modified = format["lastModified"]
            .as_str()
            .and_then(|v| v.parse::<u64>().ok())
            .or_else(|| format["lastModified"].as_u64())
            .unwrap_or(0);
        let xtags = format["xtags"].as_str().map(ToOwned::to_owned);
        let bitrate = format["bitrate"]
            .as_u64()
            .or_else(|| format["averageBitrate"].as_u64())
            .unwrap_or(0);
        let approx_duration_ms = format["approxDurationMs"]
            .as_str()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0);

        let audio_track = &format["audioTrack"];
        let audio_track_id = audio_track["id"].as_str().map(ToOwned::to_owned);
        let audio_track_name = audio_track["displayName"].as_str().map(ToOwned::to_owned);
        let audio_is_default = audio_track["audioIsDefault"]
            .as_bool()
            .unwrap_or(audio_track.is_null() && is_audio);

        formats.push(SabrFormat {
            itag: itag as i32,
            last_modified,
            xtags,
            mime_type,
            bitrate,
            width: format["width"].as_u64().unwrap_or(0),
            height: format["height"].as_u64().unwrap_or(0),
            fps: format["fps"].as_u64().unwrap_or(0),
            approx_duration_ms,
            is_audio,
            audio_track_id,
            audio_track_name,
            audio_is_default,
        });
    }
    formats
}

// `streamingData.serverAbrStreamingUrl`, if present and non-empty.
fn extract_server_abr_url(streaming_data: &Value) -> Option<String> {
    streaming_data["serverAbrStreamingUrl"]
        .as_str()
        .filter(|v| !v.is_empty())
        .map(ToOwned::to_owned)
}

/// The uploader's tags, without repeats.
fn keyword_tags(details: &Value) -> Vec<String> {
    let mut tags: Vec<String> = Vec::new();
    for keyword in details["keywords"].as_array().into_iter().flatten() {
        if let Some(keyword) = keyword.as_str().map(str::trim).filter(|k| !k.is_empty())
            && !tags.iter().any(|known| known == keyword)
        {
            tags.push(keyword.to_string());
        }
    }
    tags
}

// The watch page's owner is the channel people see: a music video's player
// response can name a hidden VEVO channel, which would then sit beside the real
// channel's avatar and subscribers. Name and id come from one side so they
// never point at two channels.
fn video_channel(details: &Value, owner: &watch_next::WatchOwner) -> (String, Option<String>) {
    let author = details["author"]
        .as_str()
        .filter(|author| !author.is_empty());
    if let Some(owner_id) = owner
        .channel_id
        .as_deref()
        .filter(|id| id.starts_with("UC"))
    {
        let name = owner
            .name
            .as_deref()
            .filter(|name| !name.is_empty())
            .or(author)
            .unwrap_or_default();
        return (name.to_owned(), Some(owner_id.to_owned()));
    }
    let name = author
        .or_else(|| owner.name.as_deref().filter(|name| !name.is_empty()))
        .unwrap_or_default();
    let channel_id = details["channelId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .or(owner.channel_id.as_deref());
    (name.to_owned(), channel_id.map(ToOwned::to_owned))
}

// Decode `playerConfig.mediaCommonConfig.mediaUstreamerRequestConfig
// .videoPlaybackUstreamerConfig` (URL-safe base64) into raw protobuf bytes.
fn extract_ustreamer_config(res: &Value) -> Vec<u8> {
    res["playerConfig"]["mediaCommonConfig"]["mediaUstreamerRequestConfig"]
        ["videoPlaybackUstreamerConfig"]
        .as_str()
        .filter(|v| !v.is_empty())
        .and_then(decode_b64_loose)
        .unwrap_or_default()
}

// How long the resolve waits for the streaming poToken before shipping the
// direct URLs pot-less — Android's `STREAM_POT_ATTACH_GRACE_MS`.
const STREAM_POT_ATTACH_GRACE: std::time::Duration = std::time::Duration::from_millis(2500);

/// Stamp the visitor-ID-bound streaming poToken onto a web win's direct
/// format URLs (`pot=`), Android's `withUrlPoToken`: GVS's non-SABR stream
/// protection rides on the direct URL, appended after the n-transform, and a
/// URL that already carries a `pot` is left alone. The mint is cached per
/// visitor identity, so this costs one mint per session, not one per video;
/// a mint that is not ready in the grace window ships pot-less (Android's
/// grace path) rather than stalling the resolve.
async fn stamp_streaming_pot(res: &mut Value, visitor_data: Option<&str>) {
    let Some(visitor_data) = visitor_data.filter(|v| !v.is_empty()) else {
        return;
    };
    let binding = gvs_binding(visitor_data);
    let token =
        match tokio::time::timeout(STREAM_POT_ATTACH_GRACE, generate_po_token(&binding)).await {
            Ok(Some(token)) => token,
            Ok(None) => {
                warn!("Streaming poToken unavailable; direct URLs ship pot-less");
                return;
            }
            Err(_) => {
                warn!("Streaming poToken mint not ready in 2.5s; direct URLs ship pot-less");
                return;
            }
        };
    let stamped = stamp_pot_on_formats(res, &token);
    debug!(
        formats_stamped = stamped,
        "Stamped streaming poToken on direct format URLs"
    );
}

/// Append `pot=<token>` to every `url` in `streamingData.formats` /
/// `adaptiveFormats` that lacks a `pot` param. Returns how many were stamped.
/// Pure over the JSON so it is unit-tested without a mint.
fn stamp_pot_on_formats(res: &mut Value, token: &str) -> usize {
    let mut stamped = 0;
    let Some(streaming_data) = res.get_mut("streamingData") else {
        return 0;
    };
    for key in ["formats", "adaptiveFormats"] {
        if let Some(formats) = streaming_data.get_mut(key).and_then(Value::as_array_mut) {
            for format in formats.iter_mut() {
                let Some(url_value) = format.get_mut("url") else {
                    continue;
                };
                let Some(url) = url_value.as_str().map(ToOwned::to_owned) else {
                    continue;
                };
                if has_pot_param(&url) {
                    continue;
                }
                *url_value = Value::String(append_pot_param(&url, token));
                stamped += 1;
            }
        }
    }
    stamped
}

/// Whether a media URL already carries a `pot` query param (Android's
/// `POT_PARAM_REGEX`: `[?&]pot=`).
fn has_pot_param(url: &str) -> bool {
    url.contains("?pot=") || url.contains("&pot=")
}

/// Percent-encode a poToken the way `Uri.encode` does: unreserved marks
/// pass through, everything else is `%XX`.
fn encode_po_token(token: &str) -> String {
    let mut encoded = String::with_capacity(token.len());
    for ch in token.chars() {
        if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' || ch == '.' || ch == '~' {
            encoded.push(ch);
        } else {
            encoded.push_str(&format!("%{:02X}", ch as u32));
        }
    }
    encoded
}

/// Append `pot=<token>` to a media URL, percent-encoding the token the way
/// Android's `Uri.encode` does. A plain append (not a URL re-parse) so the
/// rest of the URL is byte-identical to what the server sent.
fn append_pot_param(url: &str, token: &str) -> String {
    let separator = if url.contains('?') { "&" } else { "?" };
    format!("{url}{separator}pot={}", encode_po_token(token))
}

/// Insert a `/pot/<token>` segment at the end of a manifest URL's path,
/// immediately before the query string: the manifest fetch is attested on
/// the path as well as the query, unlike the direct format URLs that take
/// `?pot=`. A plain splice (not a URL re-parse) so the rest of the URL is
/// byte-identical to what the server sent. A URL that already carries a
/// segment, or an empty token, is left alone.
fn insert_pot_path_segment(url: &str, token: &str) -> String {
    if token.is_empty() || url.contains("/pot/") {
        return url.to_string();
    }
    let encoded = encode_po_token(token);
    match url.split_once('?') {
        Some((path, query)) => format!("{path}/pot/{encoded}?{query}"),
        None => format!("{url}/pot/{encoded}"),
    }
}

// Build the frontend-facing `SabrStreamInfo` and the internal session
// descriptor from a successful player response. Returns `(None, None)` when no
// SABR metadata is present at all.
fn build_sabr_metadata(
    res: &Value,
    streaming_data: &Value,
    video_id: &str,
    visitor_data: Option<String>,
    po_token: Option<String>,
    client: &clients::YouTubeClient,
    duration_seconds: Option<u64>,
) -> (Option<SabrStreamInfo>, Option<SabrSessionDescriptor>) {
    let server_url = extract_server_abr_url(streaming_data);
    let formats = parse_sabr_formats(streaming_data);
    let ustreamer_config = extract_ustreamer_config(res);

    let has_audio = formats.iter().any(|f| f.is_audio);
    let has_video = formats.iter().any(|f| !f.is_audio);
    let selectable = select_formats(&formats, None, CodecSupport::default());

    // Observability: one structured line capturing SABR-capability inputs.
    // The token length is logged, never the token: presence alone cannot tell
    // a video-bound token (refused mid-playback) from a visitor-bound one.
    info!(
        video_id = %video_id,
        client = %client.name,
        sabr_url_present = server_url.is_some(),
        ustreamer_config_present = !ustreamer_config.is_empty(),
        po_token_present = po_token.is_some(),
        po_token_chars = po_token.as_ref().map(|token| token.len()).unwrap_or(0),
        adaptive_format_count = formats.len(),
        has_audio,
        has_video,
        selectable = selectable.is_some(),
        "sabr_capability_probe"
    );

    // No SABR endpoint at all: nothing to expose.
    let Some(server_url) = server_url else {
        return (None, None);
    };

    let has_po_token = po_token.as_deref().map(|t| !t.is_empty()).unwrap_or(false);
    let has_visitor_data = visitor_data
        .as_deref()
        .map(|v| !v.is_empty())
        .unwrap_or(false);
    let requires_po_token = !has_po_token;
    let (selected_audio_itag, selected_video_itag) = match &selectable {
        Some(sel) => (Some(sel.audio.itag), Some(sel.video.itag)),
        None => (None, None),
    };

    let available =
        has_audio && has_video && selectable.is_some() && has_po_token && has_visitor_data;
    let reason_unavailable = if available {
        None
    } else if !has_po_token {
        Some("SABR requires a PO token, which is unavailable for this client".to_string())
    } else if !has_visitor_data {
        Some("SABR requires visitor data, which is unavailable".to_string())
    } else if !has_audio || !has_video {
        Some("missing audio or video adaptive formats".to_string())
    } else {
        Some("no playable format pair under codec constraints".to_string())
    };

    let duration_ms = duration_seconds
        .map(|s| s * 1000)
        .or_else(|| {
            formats
                .iter()
                .map(|f| f.approx_duration_ms)
                .filter(|d| *d > 0)
                .max()
        })
        .unwrap_or(0);

    let info = SabrStreamInfo {
        available,
        manifest_url: None,
        audio_url: None,
        video_url: None,
        selected_audio_itag,
        selected_video_itag,
        expires_in_seconds: streaming_data["expiresInSeconds"]
            .as_str()
            .and_then(|s| s.parse::<u64>().ok()),
        requires_po_token,
        reason_unavailable,
    };

    let descriptor = if available {
        Some(SabrSessionDescriptor {
            video_id: video_id.to_string(),
            server_abr_streaming_url: server_url,
            visitor_data,
            po_token,
            ustreamer_config,
            client_profile: ClientProfile::from_client(client),
            duration_ms,
            formats,
        })
    } else {
        None
    };

    (Some(info), descriptor)
}

/// What one client's `player` request came back with.
enum ClientOutcome {
    /// Playable, with streams the app can actually fetch.
    Won(PlayerAttempt),
    /// A non-OK playability status, kept so the most specific restriction can be
    /// reported once the ladder is exhausted.
    Refused(Refusal),
    /// No answer, or an `OK` with nothing fetchable (ciphered-only formats, an
    /// unsolvable `n`, a missing PO token).
    Unusable,
}

/// Why a `player` request produced no answer. Only a failure on the wire is
/// worth one more try: a refusal is the server's answer, and repeating the
/// same request just pays for it twice (the user's log showed VISIONOS
/// 400ing twice on every video before the ladder moved on).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PlayerRequestFailure {
    /// A timeout, a broken connection, or a 5xx: a fresh attempt could work.
    Transient,
    /// A 4xx or an unparsable answer: retrying cannot change the outcome.
    Refused,
}

/// Whether a direct-URL response carries a stream the proxy can fetch as is:
/// a muxed format, or a video-only one with a separate audio track beside it.
fn has_playable_direct_streams(streaming_data: &Value, video_id: &str) -> bool {
    let (variants, _) = collect_stream_variants(streaming_data, video_id);
    let has_separate_audio = !collect_audio_tracks(streaming_data, "").is_empty();
    variants
        .iter()
        .any(|variant| variant.is_playable && (variant.has_audio || has_separate_audio))
}

/// How long googlevideo holds a response's streams behind its pre-roll: an
/// answer with a start ad is refused on every byte until about 0.8 of the ad's
/// skip offset has passed, at most 8 seconds (measured by the Android app on
/// `TV_TIZEN`).
fn preroll_wait(ad_placements: &Value) -> Duration {
    const MAX_MS: u64 = 8_000;
    ad_placements
        .as_array()
        .into_iter()
        .flatten()
        .map(|placement| &placement["adPlacementRenderer"])
        .filter(|renderer| {
            renderer["config"]["adPlacementConfig"]["kind"] == "AD_PLACEMENT_KIND_START"
        })
        .map(|renderer| {
            let offset = &renderer["renderer"]["instreamVideoAdRenderer"]["skipOffsetMilliseconds"];
            offset
                .as_u64()
                .or_else(|| offset.as_str().and_then(|value| value.parse().ok()))
                .map_or(MAX_MS, |ms| ms * 4 / 5)
        })
        .max()
        .map_or(Duration::ZERO, |ms| Duration::from_millis(ms.min(MAX_MS)))
}

/// Rewrite every format of `response` into a URL googlevideo serves: signed
/// formats get their solved signature, and every URL its `n` solved, both by the
/// remote decoder. A format either step could not solve is left as it was, which
/// the stream collector then skips.
async fn solve_formats(
    video_id: &str,
    response: &mut Value,
    player: &remote_decoder::DecoderPlayer,
) {
    let streaming = &mut response["streamingData"];
    let formats = || {
        ["formats", "adaptiveFormats"]
            .iter()
            .filter_map(|key| streaming[*key].as_array())
            .flatten()
    };
    let total = formats().count();
    let signatures: Vec<String> = formats()
        .filter_map(signed_format)
        .map(|cipher| cipher.signature)
        .collect();
    let ciphers = signatures.len();
    let solved_signatures =
        remote_decoder::decode(player, remote_decoder::Challenge::Signature, &signatures).await;
    let solved = solved_signatures.len();
    let urls: Vec<Option<String>> = formats()
        .map(|format| match signed_format(format) {
            Some(cipher) => solved_signatures
                .get(&cipher.signature)
                .and_then(|signature| cipher.signed_url(signature)),
            None => format["url"].as_str().map(ToOwned::to_owned),
        })
        .collect();
    let challenges: Vec<String> = urls
        .iter()
        .flatten()
        .filter_map(|url| query_param(url, "n"))
        .collect::<HashSet<_>>()
        .into_iter()
        .collect();
    let solved_n = remote_decoder::decode(player, remote_decoder::Challenge::N, &challenges).await;

    let mut urls = urls.into_iter();
    let mut written = 0;
    for key in ["formats", "adaptiveFormats"] {
        let Some(formats) = streaming[key].as_array_mut() else {
            continue;
        };
        for format in formats {
            let Some(url) = urls.next().flatten() else {
                continue;
            };
            let Some(url) = with_solved_n(&url, &solved_n) else {
                continue;
            };
            format["url"] = Value::String(url);
            written += 1;
            if let Some(object) = format.as_object_mut() {
                object.remove("signatureCipher");
                object.remove("cipher");
            }
        }
    }
    if let Some(summary) = decipher_drop_summary(total, ciphers, solved, written) {
        warn!(video_id = %video_id, "{summary}");
    }
}

/// The decipher summary for the diagnostics log, when any format was
/// dropped: a silent drop used to read as "0/N formats playable" with no
/// cause attached (the Android app's #69). None when every format survived.
fn decipher_drop_summary(
    total: usize,
    ciphers: usize,
    solved: usize,
    written: usize,
) -> Option<String> {
    let dropped = total.saturating_sub(written);
    if dropped == 0 {
        return None;
    }
    Some(format!(
        "decipher dropped {dropped}/{total} formats (ciphers={ciphers}, solved={solved})"
    ))
}

#[cfg(test)]
mod decipher_drop_tests {
    use super::*;

    #[test]
    fn no_drop_means_no_summary() {
        assert_eq!(decipher_drop_summary(25, 25, 25, 25), None);
        assert_eq!(decipher_drop_summary(0, 0, 0, 0), None);
    }

    #[test]
    fn a_drop_names_the_counts() {
        assert_eq!(
            decipher_drop_summary(25, 25, 0, 0).as_deref(),
            Some("decipher dropped 25/25 formats (ciphers=25, solved=0)")
        );
        assert_eq!(
            decipher_drop_summary(10, 4, 3, 9).as_deref(),
            Some("decipher dropped 1/10 formats (ciphers=4, solved=3)")
        );
    }
}

struct SignedFormat {
    base_url: String,
    signature: String,
    parameter: String,
}

impl SignedFormat {
    fn signed_url(&self, signature: &str) -> Option<String> {
        let mut url = reqwest::Url::parse(&self.base_url).ok()?;
        url.query_pairs_mut()
            .append_pair(&self.parameter, signature);
        Some(url.into())
    }
}

fn signed_format(format: &Value) -> Option<SignedFormat> {
    let cipher = format["signatureCipher"]
        .as_str()
        .or_else(|| format["cipher"].as_str())?;
    let parsed = reqwest::Url::parse(&format!("https://example.invalid/?{cipher}")).ok()?;
    let mut base_url = None;
    let mut signature = None;
    let mut parameter = None;
    for (key, value) in parsed.query_pairs() {
        match key.as_ref() {
            "url" => base_url = Some(value.into_owned()),
            "s" => signature = Some(value.into_owned()),
            "sp" => parameter = Some(value.into_owned()),
            _ => {}
        }
    }
    Some(SignedFormat {
        base_url: base_url?,
        signature: signature?,
        parameter: parameter.unwrap_or_else(|| "signature".to_string()),
    })
}

fn query_param(url: &str, key: &str) -> Option<String> {
    reqwest::Url::parse(url)
        .ok()?
        .query_pairs()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.into_owned())
}

/// `url` with its `n` swapped for the solved one, and remembered as solved. A
/// URL without `n` is returned as is; None when its `n` was not solved, since
/// googlevideo throttles it.
fn with_solved_n(url: &str, solved_n: &HashMap<String, String>) -> Option<String> {
    let mut parsed = reqwest::Url::parse(url).ok()?;
    let pairs: Vec<(String, String)> = parsed
        .query_pairs()
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    if !pairs.iter().any(|(key, _)| key == "n") {
        return Some(url.to_string());
    }
    let mut query = parsed.query_pairs_mut();
    query.clear();
    for (key, value) in pairs {
        if key == "n" {
            query.append_pair("n", solved_n.get(&value)?);
        } else {
            query.append_pair(&key, &value);
        }
    }
    drop(query);
    remote_decoder::note_solved_url(parsed.as_str());
    Some(parsed.into())
}

/// Whether a response is a live or just-ended stream played from its manifest:
/// it says it is live or post-live DVR, carries live streamability, or offers a
/// manifest with no adaptive formats beside it. Clients such as `VISIONOS` also
/// send an HLS manifest for plain videos, which keep their adaptive formats.
fn has_live_manifest(response: &Value) -> bool {
    let streaming_data = &response["streamingData"];
    let has_manifest = streaming_data["hlsManifestUrl"].is_string()
        || streaming_data["dashManifestUrl"].is_string();
    let says_live = is_live_response(response);
    let no_adaptive = streaming_data["adaptiveFormats"]
        .as_array()
        .is_none_or(Vec::is_empty);
    has_manifest && (says_live || no_adaptive)
}

/// A broadcast on air right now, whichever field this client reports that in.
fn is_on_air(response: &Value) -> bool {
    response["videoDetails"]["isLive"]
        .as_bool()
        .unwrap_or(false)
        || response["microformat"]["playerMicroformatRenderer"]["liveBroadcastDetails"]["isLiveNow"]
            .as_bool()
            .unwrap_or(false)
}

/// A response to play as live: on air, or just ended and still served as live.
fn is_live_response(response: &Value) -> bool {
    is_on_air(response)
        || response["videoDetails"]["isPostLiveDvr"]
            .as_bool()
            .unwrap_or(false)
        || response["playabilityStatus"]["liveStreamability"].is_object()
}

impl InnertubeClient {
    /// The playback ladder walk every caller for a given video shares.
    ///
    /// Playback and the metadata around it need the same `player` response, and
    /// they ask for it within moments of each other. Going through here means
    /// the second ask is answered from memory instead of paying a second walk
    /// that would compete with the first buffer for the same connection pool.
    async fn resolve_player_attempt(
        &self,
        video_id: &str,
        deferred_restriction: &mut Option<AppError>,
        refresh: bool,
        forced_method: Option<&str>,
    ) -> Option<PlayerAttempt> {
        // A forced method is its own walk, not a walk over the cached ladder
        // answer: a cached Auto response must never stand in for it, and a
        // forced answer is never cached for the next Auto resolve.
        let forced = forced_method.and_then(forced_method_clients);
        static FLIGHTS: OnceLock<PlayerFlights<(Option<PlayerAttempt>, Option<LadderReport>)>> =
            OnceLock::new();
        // A refresh replaces URLs that already failed, so it must never be
        // answered by a normal walk that started before them.
        let flight_key = if refresh {
            format!("refresh:{video_id}")
        } else {
            video_id.to_string()
        };
        let flight_key = match forced {
            Some(_) => format!("forced:{}:{flight_key}", forced_method.unwrap_or_default()),
            None => flight_key,
        };
        let flight = FLIGHTS
            .get_or_init(PlayerFlights::default)
            .for_video(&flight_key);
        let outcome = flight
            .get_or_init(|| async {
                if refresh {
                    invalidate_player_response(video_id);
                } else if forced.is_none() {
                    if let Some(cached) = cached_player_attempt(video_id) {
                        debug!(
                            video_id,
                            client = cached.client.name,
                            "Reusing cached player response"
                        );
                        return (Some(cached), None);
                    }
                }
                self.renew_walled_identity().await;
                let visitor_data = self.fetch_visitor_data().await;
                let mut restriction = None;
                let attempt = match forced {
                    Some(clients) => {
                        self.try_forced_method(video_id, clients, visitor_data, &mut restriction)
                            .await
                    }
                    None => {
                        self.try_player_ladder(
                            video_id,
                            PLAYER_CLIENT_LADDER,
                            visitor_data,
                            &mut restriction,
                        )
                        .await
                    }
                };
                // A forced win stands as it is: the SABR upgrade would ask
                // clients the method did not pick.
                let attempt = match attempt {
                    Some(direct) if forced.is_none() => {
                        Some(self.upgrade_to_sabr(video_id, direct).await)
                    }
                    attempt => attempt,
                };
                if let Some(attempt) = attempt.as_ref() {
                    if forced.is_none() {
                        store_player_attempt(video_id, attempt);
                    }
                }
                (attempt, restriction)
            })
            .await;
        if let Some(report) = outcome.1.as_ref() {
            *deferred_restriction = Some(report.to_error());
        }
        outcome.0.clone()
    }

    /// googlevideo walls the visitor, not the client: once it refused VISIONOS links, a fresh
    /// identity is served on them again, so the demotions go with the old identity (the Android app #921). Within the re-roll budget only; past it the ladder walks around the wall.
    async fn renew_walled_identity(&self) {
        if !gate_tracker::take_identity_walled() {
            return;
        }
        let walled = self.fetch_visitor_data().await;
        // Walls are clustering on this identity: rotate it (within the
        // re-roll budget) and drop the caches bound to it first — the
        // refresh below then reuses the healed identity for free instead of
        // spending budget on a re-roll of its own.
        crate::api::innertube::core::self_heal::maybe_heal_after_walls(self).await;
        if self.refresh_visitor_data(walled.as_deref()).await.is_some() {
            gate_tracker::forget_gates();
            info!("Visitor walled on VISIONOS; new identity, client demotions lifted");
        }
    }

    /// `direct`, or a web SABR answer for the same video when `direct` tops out
    /// below [`SABR_UPGRADE_FLOOR`] and the SABR answer is taller. The web
    /// clients are asked within [`SABR_UPGRADE_BUDGET`] and under the same
    /// visitor, never a fresh one: a video that already plays is not worth a new
    /// identity.
    async fn upgrade_to_sabr(&self, video_id: &str, direct: PlayerAttempt) -> PlayerAttempt {
        if direct.client.is_web_sabr() || is_live_response(&direct.response) {
            return direct;
        }
        let direct_height = max_video_height(&direct.response["streamingData"]);
        if direct_height >= SABR_UPGRADE_FLOOR {
            return direct;
        }
        let visitor_data = direct.visitor_data.clone();
        let upgrade = tokio::time::timeout(SABR_UPGRADE_BUDGET, async {
            // An upgrade is optional, so a demoted web client isn't asked at all.
            for client in SABR_UPGRADE_CLIENTS
                .iter()
                .copied()
                .filter(|client| !is_gated(client.name))
            {
                if let ClientOutcome::Won(attempt) = self
                    .attempt_client(video_id, client, visitor_data.as_deref(), None)
                    .await
                {
                    return Some(attempt);
                }
            }
            None
        })
        .await
        .ok()
        .flatten();
        match upgrade {
            Some(sabr) if max_video_height(&sabr.response["streamingData"]) > direct_height => {
                info!(video_id = %video_id, direct = direct.client.name, sabr = sabr.client.name, direct_height, "Direct ladder capped; using SABR");
                sabr
            }
            _ => direct,
        }
    }

    /// Walk `ladder` in order, returning the first client that answers with
    /// streams the app can fetch.
    ///
    /// A re-roll is the last resort, not the first reaction: the walk runs
    /// the whole ladder first — fast clients, then Kids, then the SABR-vs-Tizen
    /// race, then the VR builds and Android — and only when every refusal in
    /// the pass was a bot wall does it mint one fresh visitor identity (within
    /// the re-roll budget) and walk once more. A content-level refusal (region,
    /// privacy, membership, age, removal) ends the walk at once and is recorded
    /// in `deferred_restriction`, so the caller surfaces that specific reason
    /// instead of a generic failure.
    async fn try_player_ladder(
        &self,
        video_id: &str,
        ladder: &[&'static clients::YouTubeClient],
        visitor_data: Option<String>,
        deferred_restriction: &mut Option<LadderReport>,
    ) -> Option<PlayerAttempt> {
        let mut visitor_data = visitor_data;
        let mut rerolled = false;
        // Built only for the retry walk, once the wall is known: a fresh
        // pool, so the retry opens new connections instead of reusing pooled
        // ones from before the wall.
        let mut fresh_http: Option<reqwest::Client> = None;
        loop {
            let (attempt, all_walled) = self
                .walk_ladder_once(
                    video_id,
                    ladder,
                    visitor_data.as_deref(),
                    deferred_restriction,
                    rerolled,
                    fresh_http.as_ref(),
                )
                .await;
            if attempt.is_some() {
                return attempt;
            }
            if rerolled || !all_walled {
                return None;
            }
            // Walls are clustering on this identity: rotate it (within the
            // re-roll budget) and drop the caches bound to it first — the
            // refresh below then reuses the healed identity for free instead
            // of spending budget on a re-roll of its own.
            crate::api::innertube::core::self_heal::maybe_heal_after_walls(self).await;
            let Some(fresh) = self.refresh_visitor_data(visitor_data.as_deref()).await else {
                return None;
            };
            info!(video_id = %video_id, "Every client hit a bot wall; retrying the ladder under a fresh visitor identity");
            // The wall may be the address family the pooled connections
            // resolve through: flip it for the retry, and send the retry on
            // the fresh client so its connections resolve flipped.
            crate::api::ip_family::note_bot_wall();
            fresh_http = Some(Self::fresh_client_for_wall_retry());
            visitor_data = Some(fresh);
            rerolled = true;
        }
    }

    /// One pass over `ladder`: fast direct clients first, then the Kids
    /// fallback, then the SABR-vs-Tizen race for videos every client so far
    /// refused as unplayable, then the VR builds and Android last.
    ///
    /// Returns the win, if any, and whether every refusal in the pass was a
    /// bot wall — only then is a fresh identity worth a second pass.
    async fn walk_ladder_once(
        &self,
        video_id: &str,
        ladder: &[&'static clients::YouTubeClient],
        visitor_data: Option<&str>,
        deferred_restriction: &mut Option<LadderReport>,
        fresh_identity_walled: bool,
        fresh_http: Option<&reqwest::Client>,
    ) -> (Option<PlayerAttempt>, bool) {
        // Every refusal so far was the video itself being refused, not the
        // viewer: the race below only runs for such videos (the Android app's
        // `allUnplayable`, #69).
        let mut all_refusals_unplayable = true;
        let mut refusals = 0;
        let mut wall_refusals = 0;
        // Kids is not a rung of the ladder: it runs once, as an explicit step
        // after the fast clients, so it never pays its attempt when one of
        // them already won.
        let mut kids_tried = false;
        // The live-manifest lookup walks a ladder of its own and asks only
        // for a manifest, which Kids never carries.
        let full_ladder = ladder.iter().any(|client| client.is_web_sabr());
        // The race consumes the web clients and Tizen, so the walk runs over
        // an index it can advance past them.
        let mut order = walk_order(ladder, is_gated);
        let mut index = 0;
        while index < order.len() {
            let client;
            if !kids_tried && kids_step_due(&order[index..], is_gated, full_ladder) {
                kids_tried = true;
                client = &clients::ANDROID_KIDS;
            } else {
                client = order[index];
                index += 1;
            }
            let outcome = self
                .attempt_client(video_id, client, visitor_data, fresh_http)
                .await;

            match outcome {
                ClientOutcome::Won(attempt) => {
                    info!(video_id = %video_id, client = client.name, version = client.version, "Player ladder resolved");
                    return (Some(attempt), false);
                }
                ClientOutcome::Refused(refusal) => {
                    warn!(
                        video_id = %video_id,
                        client = client.name,
                        version = client.version,
                        reason = %map_playability_error(&refusal.playability),
                        "Player client refused, trying the next one"
                    );
                    refusals += 1;
                    wall_refusals += is_bot_wall(&refusal.playability) as usize;
                    let ends = ends_the_ladder(&refusal);
                    all_refusals_unplayable &= is_unplayable_refusal(&refusal);
                    record_refusal(&mut *deferred_restriction, refusal, fresh_identity_walled);
                    if ends {
                        return (None, false);
                    }
                    // Kids runs before the race: a Kids refusal is still
                    // ahead of the SABR-vs-Tizen step, so the race waits
                    // until it has had its turn.
                    let kids_pending =
                        !kids_tried && kids_step_due(&order[index..], is_gated, full_ladder);
                    if !kids_pending
                        && all_refusals_unplayable
                        && !has_open_fast_client(&order[index..], is_gated)
                        && let Some((web, tizen)) = race_participants(&order[index..], is_gated)
                    {
                        if let Some(winner) = self
                            .race_sabr_vs_tizen(
                                video_id,
                                visitor_data,
                                &web,
                                tizen,
                                &mut *deferred_restriction,
                                fresh_identity_walled,
                                fresh_http,
                            )
                            .await
                        {
                            info!(video_id = %video_id, client = winner.client.name, version = winner.client.version, "Player ladder resolved");
                            return (Some(winner), false);
                        }
                        // The race already tried these clients — the guard
                        // above guarantees they are all still ahead of the
                        // walk — so the walk continues past them.
                        order.retain(|candidate| {
                            !std::ptr::eq(*candidate, tizen)
                                && !web.iter().any(|raced| std::ptr::eq(*candidate, *raced))
                        });
                    }
                }
                ClientOutcome::Unusable => {}
            }
        }
        (None, earns_reroll(refusals, wall_refusals))
    }

    /// Try only `clients`, in order, for a forced playback method. No other
    /// client is asked, and a win is never upgraded to SABR: the user picked
    /// this client, so the answer stands as it is.
    ///
    /// A re-roll is the last resort here too: the forced list is walked whole
    /// first, and only when every refusal in it was a bot wall is one fresh
    /// identity minted (within the re-roll budget) and the list walked once
    /// more. A content-level refusal (region, privacy, membership, age,
    /// removal) ends the walk at once. Live broadcasts are the one exception
    /// to "only this client": the caller still runs the live-manifest branch
    /// when the forced answer carries no manifest.
    async fn try_forced_method(
        &self,
        video_id: &str,
        clients: &[&'static clients::YouTubeClient],
        visitor_data: Option<String>,
        deferred_restriction: &mut Option<LadderReport>,
    ) -> Option<PlayerAttempt> {
        let mut visitor_data = visitor_data;
        let mut rerolled = false;
        loop {
            let (attempt, all_walled) = self
                .walk_forced_once(
                    video_id,
                    clients,
                    visitor_data.as_deref(),
                    deferred_restriction,
                    rerolled,
                )
                .await;
            if attempt.is_some() {
                return attempt;
            }
            if rerolled || !all_walled {
                return None;
            }
            // Walls are clustering on this identity: rotate it (within the
            // re-roll budget) and drop the caches bound to it first — the
            // refresh below then reuses the healed identity for free instead
            // of spending budget on a re-roll of its own.
            crate::api::innertube::core::self_heal::maybe_heal_after_walls(self).await;
            let Some(fresh) = self.refresh_visitor_data(visitor_data.as_deref()).await else {
                return None;
            };
            info!(video_id = %video_id, "Every forced client hit a bot wall; retrying under a fresh visitor identity");
            visitor_data = Some(fresh);
            rerolled = true;
        }
    }

    /// One pass over a forced method's clients, in order.
    ///
    /// Returns the win, if any, and whether every refusal in the pass was a
    /// bot wall — only then is a fresh identity worth a second pass.
    async fn walk_forced_once(
        &self,
        video_id: &str,
        clients: &[&'static clients::YouTubeClient],
        visitor_data: Option<&str>,
        deferred_restriction: &mut Option<LadderReport>,
        fresh_identity_walled: bool,
    ) -> (Option<PlayerAttempt>, bool) {
        let mut refusals = 0;
        let mut wall_refusals = 0;
        for client in clients {
            match self
                .attempt_client(video_id, client, visitor_data, None)
                .await
            {
                ClientOutcome::Won(attempt) => {
                    info!(video_id = %video_id, client = client.name, version = client.version, "Forced playback method resolved");
                    return (Some(attempt), false);
                }
                ClientOutcome::Refused(refusal) => {
                    warn!(
                        video_id = %video_id,
                        client = client.name,
                        version = client.version,
                        reason = %map_playability_error(&refusal.playability),
                        "Forced client refused, trying the next one"
                    );
                    refusals += 1;
                    wall_refusals += is_bot_wall(&refusal.playability) as usize;
                    let ends = ends_the_ladder(&refusal);
                    record_refusal(&mut *deferred_restriction, refusal, fresh_identity_walled);
                    if ends {
                        return (None, false);
                    }
                }
                ClientOutcome::Unusable => {}
            }
        }
        (None, earns_reroll(refusals, wall_refusals))
    }

    /// Race the web SABR clients against TV_TIZEN for a video every client so
    /// far refused as UNPLAYABLE (the Android app's #69).
    ///
    /// A working SABR still wins in ~1s, and a failing one no longer costs
    /// its full time before Tizen starts: walking them in order paid a
    /// PO-token mint plus a 10s player budget per web client before Tizen was
    /// even asked. Both branches run under their existing timeouts; the first
    /// playable answer wins and the loser is dropped outright. Each branch
    /// keeps its own refusal for the ladder's error report — the loser's is
    /// unknown while it is still running, so it is recorded only once the
    /// branch has finished.
    async fn race_sabr_vs_tizen(
        &self,
        video_id: &str,
        visitor_data: Option<&str>,
        web: &[&'static clients::YouTubeClient],
        tizen: &'static clients::YouTubeClient,
        deferred_restriction: &mut Option<LadderReport>,
        fresh_identity_walled: bool,
        fresh_http: Option<&reqwest::Client>,
    ) -> Option<PlayerAttempt> {
        info!(video_id = %video_id, "Fast clients refused UNPLAYABLE; racing SABR against Tizen");
        let sabr = async {
            let mut refusal = None;
            for client in web.iter().copied() {
                match self
                    .attempt_client(video_id, client, visitor_data, fresh_http)
                    .await
                {
                    ClientOutcome::Won(attempt) => return (Some(attempt), None),
                    ClientOutcome::Refused(latest) => refusal = Some(latest),
                    ClientOutcome::Unusable => {}
                }
            }
            (None, refusal)
        };
        let tizen_attempt = async {
            match self
                .attempt_client(video_id, tizen, visitor_data, fresh_http)
                .await
            {
                ClientOutcome::Won(attempt) => (Some(attempt), None),
                ClientOutcome::Refused(refusal) => (None, Some(refusal)),
                ClientOutcome::Unusable => (None, None),
            }
        };
        tokio::pin!(sabr);
        tokio::pin!(tizen_attempt);
        // The first branch to finish decides: a winner ends the race at
        // once, a failure waits on the other branch.
        let (first_attempt, first_refusal, sabr_finished_first) = tokio::select! {
            (attempt, refusal) = &mut sabr => (attempt, refusal, true),
            (attempt, refusal) = &mut tizen_attempt => (attempt, refusal, false),
        };
        if let Some(refusal) = first_refusal {
            record_refusal(&mut *deferred_restriction, refusal, fresh_identity_walled);
        }
        match first_attempt {
            Some(attempt) => Some(attempt),
            None => {
                let (attempt, refusal) = if sabr_finished_first {
                    (&mut tizen_attempt).await
                } else {
                    (&mut sabr).await
                };
                if let Some(refusal) = refusal {
                    record_refusal(&mut *deferred_restriction, refusal, fresh_identity_walled);
                }
                attempt
            }
        }
    }

    /// One client's turn on the ladder: request, then judge the answer by what
    /// the app can actually play rather than by its status alone.
    async fn attempt_client(
        &self,
        video_id: &str,
        client: &'static clients::YouTubeClient,
        visitor_data: Option<&str>,
        fresh_http: Option<&reqwest::Client>,
    ) -> ClientOutcome {
        let web_client = client.is_web_sabr();
        // Web clients are only served with a BotGuard token on the request, bound
        // to the video id as the Android app binds it. Every other family is
        // attested by a runtime this app cannot run, and a BotGuard token on those is
        // a claim googlevideo validates and refuses.
        let po_token = if web_client {
            generate_po_token(video_id).await
        } else {
            None
        };
        if !may_attempt(client, po_token.as_deref()) {
            warn!(video_id = %video_id, client = client.name, "No PO token; skipping web client");
            return ClientOutcome::Unusable;
        }

        let decoder_player = if client.remote_signed {
            let Some(player) = remote_decoder::latest_player().await else {
                debug!(video_id = %video_id, client = client.name, "Remote decoder off or unreachable; skipping");
                return ClientOutcome::Unusable;
            };
            Some(player)
        } else {
            None
        };
        let cpn = web_client.then(new_cpn);
        let mut response = match self
            .request_player(
                video_id,
                client,
                visitor_data,
                po_token.as_deref(),
                None,
                cpn.as_deref(),
                fresh_http,
            )
            .await
        {
            Ok(value) => value,
            // The lead client gets one more try, but only when the first
            // attempt died on the wire: a cold DNS/TLS handshake can eat the
            // whole first budget. A refusal is deterministic, so it moves
            // straight to the next client instead of paying twice.
            Err(PlayerRequestFailure::Transient)
                if std::ptr::eq(client, PLAYER_CLIENT_LADDER[0]) =>
            {
                match self
                    .request_player(
                        video_id,
                        client,
                        visitor_data,
                        po_token.as_deref(),
                        None,
                        cpn.as_deref(),
                        fresh_http,
                    )
                    .await
                {
                    Ok(value) => value,
                    Err(_) => return ClientOutcome::Unusable,
                }
            }
            Err(_) => return ClientOutcome::Unusable,
        };

        // A `needs reload` response clears if the request looks like it came
        // from the short link rather than the watch page.
        if check_needs_reload(&response) {
            let referer = format!("https://youtu.be/{video_id}");
            match self
                .request_player(
                    video_id,
                    client,
                    visitor_data,
                    po_token.as_deref(),
                    Some(&referer),
                    cpn.as_deref(),
                    fresh_http,
                )
                .await
            {
                Ok(retry) => response = retry,
                Err(_) => return ClientOutcome::Unusable,
            }
        }

        let status = response["playabilityStatus"]["status"]
            .as_str()
            .unwrap_or_default();
        if !status.eq_ignore_ascii_case("OK") {
            return ClientOutcome::Refused(Refusal::of(&response));
        }

        // A response for a different video than the one asked for is a gating
        // signal, not a win: its streams would play the wrong video, so the
        // client is demoted and the walk moves on.
        if !answers_requested_video(&response, video_id) {
            let answered = response["videoDetails"]["videoId"]
                .as_str()
                .unwrap_or_default();
            warn!(video_id = %video_id, answered_video_id = answered, client = client.name, "Player answered for a different video; demoting the client");
            gate_tracker::gate(client.name);
            return ClientOutcome::Unusable;
        }

        if let Some(player) = decoder_player.as_ref() {
            solve_formats(video_id, &mut response, player).await;
        }

        let playable = if has_live_manifest(&response) {
            true
        } else if web_client {
            self.prepare_sabr_endpoint(video_id, client, &mut response, cpn.as_deref())
                .await
        } else {
            has_playable_direct_streams(&response["streamingData"], video_id)
        };
        if !playable {
            warn!(video_id = %video_id, client = client.name, "Player client answered OK with nothing the app can fetch");
            return ClientOutcome::Unusable;
        }
        let preroll = preroll_wait(&response["adPlacements"]);
        if !preroll.is_zero() {
            debug!(video_id = %video_id, client = client.name, ?preroll, "Waiting out the pre-roll before the streams are served");
            tokio::time::sleep(preroll).await;
        }

        ClientOutcome::Won(PlayerAttempt {
            response,
            client,
            po_token,
            visitor_data: visitor_data.map(ToOwned::to_owned),
        })
    }

    /// A web client's response is SABR-only: playable once its SABR endpoint
    /// carries a solved `n`, which googlevideo otherwise refuses outright. The
    /// solved URL is written back so every later reader of the response uses it.
    async fn prepare_sabr_endpoint(
        &self,
        video_id: &str,
        client: &clients::YouTubeClient,
        response: &mut Value,
        cpn: Option<&str>,
    ) -> bool {
        let streaming_data = &response["streamingData"];
        let Some(server_url) = extract_server_abr_url(streaming_data) else {
            return false;
        };
        if extract_ustreamer_config(response).is_empty()
            || select_formats(
                &parse_sabr_formats(streaming_data),
                None,
                CodecSupport::default(),
            )
            .is_none()
        {
            return false;
        }
        let Some(solved) = player_js::solve_n_in_url(&server_url).await else {
            warn!(video_id = %video_id, client = client.name, "Could not solve n for the SABR endpoint");
            return false;
        };
        let solved = cpn.map_or_else(|| solved.clone(), |cpn| with_session_params(&solved, cpn));
        response["streamingData"]["serverAbrStreamingUrl"] = Value::String(solved);
        true
    }

    /// One `player` request as `client`, carrying whatever that client's profile
    /// asks for: signature timestamp, embed URL, PO token.
    ///
    /// The failure kind matters to the ladder: a timeout or a broken connection
    /// is worth one more try, a refusal is not.
    async fn request_player(
        &self,
        video_id: &str,
        client: &clients::YouTubeClient,
        visitor_data: Option<&str>,
        po_token: Option<&str>,
        referer: Option<&str>,
        cpn: Option<&str>,
        fresh_http: Option<&reqwest::Client>,
    ) -> Result<Value, PlayerRequestFailure> {
        let mut payload = client.player_body(video_id, visitor_data, po_token);
        if client.use_signature_timestamp {
            // A remote-signed client's signatures are solved against the
            // decoder's player, so the request must name that player's timestamp.
            let remote_timestamp = if client.remote_signed {
                remote_decoder::latest_player()
                    .await
                    .and_then(|player| player.signature_timestamp)
            } else {
                None
            };
            let timestamp = match remote_timestamp {
                Some(timestamp) => timestamp,
                None => player_js::signature_timestamp()
                    .await
                    .unwrap_or(clients::DEFAULT_SIGNATURE_TIMESTAMP),
            };
            let watch_url = format!("https://www.youtube.com/watch?v={video_id}");
            let mut content = serde_json::json!({
                "referer": referer.unwrap_or(if client.is_web_sabr() {
                    &watch_url
                } else {
                    "https://www.youtube.com"
                }),
                "signatureTimestamp": timestamp,
                "html5Preference": "HTML5_PREF_WANTS"
            });
            // The web player's own context, which a SABR session is checked against.
            if client.is_web_sabr() {
                content["vis"] = serde_json::json!(0);
                content["splay"] = serde_json::json!(false);
                content["lactMilliseconds"] = serde_json::json!("-1");
            }
            payload["playbackContext"] = serde_json::json!({ "contentPlaybackContext": content });
            if client.is_web_sabr()
                && let Some(token) = take_reload_token(video_id)
            {
                payload["playbackContext"]["reloadPlaybackContext"] =
                    serde_json::json!({ "reloadPlaybackParams": { "token": token } });
            }
        }
        if let Some(cpn) = cpn {
            payload["cpn"] = serde_json::json!(cpn);
        }

        let budget = if client.is_web_sabr() || client.remote_signed {
            WEB_PLAYER_TIMEOUT
        } else {
            PER_CLIENT_TIMEOUT
        };
        // The wall retry sends on the fresh client, so its connections are
        // new and resolve through the flipped family resolver; every other
        // request stays on the shared playback pool.
        match tokio::time::timeout(budget, async {
            match fresh_http {
                Some(http) => {
                    self.post_player_raw_on(http, client, &mut payload, referer)
                        .await
                }
                None => self.post_player_raw(client, &mut payload, referer).await,
            }
        })
        .await
        {
            Ok(Ok(value)) => Ok(value),
            Ok(Err(error)) => {
                warn!(video_id = %video_id, client = client.name, %error, "Player request failed");
                Err(if error.is_transient() {
                    PlayerRequestFailure::Transient
                } else {
                    PlayerRequestFailure::Refused
                })
            }
            Err(_) => {
                warn!(video_id = %video_id, client = client.name, "Player request timed out");
                Err(PlayerRequestFailure::Transient)
            }
        }
    }
}

impl InnertubeClient {
    /// Channel and duration for a listed video, from one VISIONOS `player`
    /// request on the shared connection.
    ///
    /// Feeds fill these in for dozens of videos at a time. Doing it with the
    /// full details lookup cost a ladder walk plus a `next` request each, on the
    /// connection reserved for playback, and on a slow link that bulk traffic
    /// delayed whatever the user was trying to play. This waits while a stream
    /// is resolving and gives up quickly instead of walking the ladder.
    pub async fn get_video_basics(&self, video_id: &str) -> AppResult<VideoBasics> {
        let video_id = video_id.trim();
        if video_id.is_empty() {
            return Err(AppError::Validation("Video ID cannot be empty".into()));
        }

        let _priority = playback_priority().start_metadata().await;
        let visitor_data = self.fetch_visitor_data().await;
        let mut payload = serde_json::json!({
            "context": clients::VISIONOS.context_in(visitor_data.as_deref(), None, "en"),
            "videoId": video_id,
            "contentCheckOk": true,
            "racyCheckOk": true,
        });
        let response = tokio::time::timeout(
            PER_CLIENT_TIMEOUT,
            self.post_innertube("player", &clients::VISIONOS, &mut payload),
        )
        .await
        .map_err(|_| AppError::Extractor(format!("Basics lookup timed out for {video_id}")))??;

        check_playability_status(&response["playabilityStatus"])?;
        let details = &response["videoDetails"];
        let duration_seconds = details["lengthSeconds"]
            .as_str()
            .and_then(|seconds| seconds.parse().ok());
        Ok(VideoBasics {
            channel_id: details["channelId"].as_str().map(ToOwned::to_owned),
            duration_seconds,
            is_short: is_short_by_frame(&response["streamingData"], duration_seconds),
        })
    }

    pub async fn get_video_details(&self, video_id: &str) -> AppResult<VideoDetails> {
        let video_id_trimmed = video_id.trim();
        if video_id_trimmed.is_empty() {
            return Err(AppError::Validation("Video ID cannot be empty".into()));
        }

        let _priority = playback_priority().start_metadata().await;

        let mut deferred_restriction: Option<AppError> = None;
        let attempt = self
            .resolve_player_attempt(video_id_trimmed, &mut deferred_restriction, false, None)
            .await;

        let res = match attempt {
            Some(attempt) => attempt.response,
            None => {
                return Err(deferred_restriction.unwrap_or_else(|| {
                    AppError::Extractor(format!(
                        "No client could load details for video {video_id_trimmed}"
                    ))
                }));
            }
        };

        check_playability_status(&res["playabilityStatus"])?;

        let details = &res["videoDetails"];
        if details.is_null() {
            return Err(AppError::Extractor(
                "Failed to fetch video details from Innertube".into(),
            ));
        }

        let id = details["videoId"]
            .as_str()
            .unwrap_or(video_id_trimmed)
            .to_string();
        let duration_seconds = extract_duration_seconds_from_player_response(&res);
        // Views, likes, dates and the owner block are optional: a deep link waits
        // on this call before it starts playback, so a slow or failed watch answer
        // leaves them out instead of failing the details.
        let next = self.watch_next(&id).await.ok();
        let next = next.as_deref().unwrap_or(&Value::Null);
        let primary = watch_next::primary(next);
        let owner = watch_next::owner(next);
        let (channel_name, channel_id) = video_channel(details, &owner);

        // The TV client's details carry neither title, author nor description;
        // the watch answer fills them in.
        let description = details["shortDescription"]
            .as_str()
            .map(ToString::to_string)
            .or_else(|| watch_next::description(next));
        let (mut chapters, auto_chapters) =
            watch_next::chapters(next, duration_seconds.unwrap_or(0));
        if chapters.is_empty()
            && let Some(description) = description.as_deref()
        {
            chapters = watch_next::description_chapters(description, duration_seconds.unwrap_or(0));
        }

        let description_rich = watch_next::description_rich(next, description.as_deref(), &id);
        Ok(VideoDetails {
            title: details["title"]
                .as_str()
                .filter(|title| !title.is_empty())
                .map(ToOwned::to_owned)
                .or(primary.title)
                .unwrap_or_default(),
            channel_name,
            channel_id,
            description,
            thumbnail_url: thumbnail_url_from_array(&details["thumbnail"]["thumbnails"]),
            duration_seconds,
            like_count_text: primary.like_count_text,
            like_params: primary.like_params,
            remove_like_params: primary.remove_like_params,
            dislike_params: primary.dislike_params,
            remove_dislike_params: primary.remove_dislike_params,
            view_count_text: primary.view_count_text,
            published_text: primary
                .published_text
                .or_else(|| primary.relative_published_text.clone()),
            relative_published_text: primary.relative_published_text,
            chapters,
            auto_chapters,
            heatmap: watch_next::heatmap(next),
            is_live: is_on_air(&res),
            category: res["microformat"]["playerMicroformatRenderer"]["category"]
                .as_str()
                .map(str::to_string),
            channel_avatar_url: owner.avatar_url,
            subscriber_count_text: owner.subscriber_count_text,
            channel_badge: owner.badge.map(ToOwned::to_owned),
            collaborators: owner.collaborators,
            hashtags: primary.hashtags,
            tags: keyword_tags(details),
            badges: primary.badges,
            autoplay_video_id: watch_next::autoplay_video_id(next),
            has_chat_replay: watch_next::chat_seed(next).is_some_and(|(_, replay)| replay),
            description_rich,
            description_extras: watch_next::description_extras(next),
            ai_disclosure: watch_next::ai_disclosure(next),
            auto_dubbed_disclosure: watch_next::auto_dubbed_disclosure(next),
            id,
        })
    }

    pub async fn get_related_videos(&self, video_id: &str) -> AppResult<RelatedPage> {
        let video_id_trimmed = video_id.trim();
        if video_id_trimmed.is_empty() {
            return Err(AppError::Validation("Video ID cannot be empty".into()));
        }
        let next = self.watch_next(video_id_trimmed).await?;
        Ok(watch_next::related_page(&next))
    }

    /// The related lane of a video that is not being watched, for the home
    /// feed. A cached watch answer is used when there is one, but this never
    /// fills the cache or takes a playback connection: feeds ask for many
    /// videos, and would push out the one on screen.
    pub async fn get_feed_related_videos(&self, video_id: &str) -> AppResult<RelatedPage> {
        if let Some(next) = watch_next::cached(video_id) {
            return Ok(watch_next::related_page(&next));
        }
        let mut payload = watch_next_body(video_id);
        let next = self
            .post_innertube("next", &clients::WEB, &mut payload)
            .await?;
        Ok(watch_next::related_page(&next))
    }

    /// Whether a video carries the creator's AI disclosure, from its `/next`
    /// answer alone: list feeds carry no AI signal, so the filter checks
    /// videos one `/next` fetch at a time. A failed fetch is an error, not a
    /// "not disclosed" answer, so the caller keeps the video visible.
    pub async fn check_ai_disclosure(&self, video_id: &str) -> AppResult<bool> {
        let video_id_trimmed = video_id.trim();
        if video_id_trimmed.is_empty() {
            return Err(AppError::Validation("Video ID cannot be empty".into()));
        }
        let next = self.watch_next(video_id_trimmed).await?;
        Ok(watch_next::ai_disclosure(next.as_ref()).is_some())
    }

    /// The related lane's next page.
    pub async fn get_more_related_videos(&self, continuation: &str) -> AppResult<RelatedPage> {
        let mut payload = serde_json::json!({ "continuation": continuation });
        let next = self
            .post_innertube("next", &clients::WEB, &mut payload)
            .await?;
        Ok(watch_next::related_page(&next))
    }

    pub async fn get_stream_info(
        &self,
        video_id: &str,
        refresh: bool,
        forced_method: Option<&str>,
    ) -> AppResult<StreamInfo> {
        let video_id_trimmed = video_id.trim();
        if video_id_trimmed.is_empty() {
            return Err(AppError::Validation("Video ID cannot be empty".into()));
        }

        let _priority = playback_priority().start_stream();

        // Walk the client ladder; the first playable response wins. A forced
        // method asks only its own clients instead (see `try_forced_method`).
        let mut deferred_restriction: Option<AppError> = None;
        let attempt = self
            .resolve_player_attempt(
                video_id_trimmed,
                &mut deferred_restriction,
                refresh,
                forced_method,
            )
            .await;
        let visitor_data_for_sabr = attempt
            .as_ref()
            .and_then(|attempt| attempt.visitor_data.clone());

        let winning_client = attempt
            .as_ref()
            .map_or(&clients::VISIONOS, |attempt| attempt.client);
        let resolved_client = attempt
            .as_ref()
            .map(|attempt| attempt.client.name.to_string());
        let po_token_used = attempt
            .as_ref()
            .and_then(|attempt| attempt.po_token.clone());
        let res = match attempt {
            Some(attempt) => Ok(attempt.response),
            None => Err(deferred_restriction.take().unwrap_or_else(|| {
                AppError::Extractor(format!(
                    "No client could resolve a stream for video {video_id_trimmed}"
                ))
            })),
        };

        let mut res = res?;
        // Stamp the visitor-ID-bound streaming poToken onto a web win's
        // direct format URLs (Android's `withUrlPoToken`): GVS's non-SABR
        // stream protection rides on the URL as `pot=`. Only web clients get
        // it — VISIONOS/VR formats are usable only unattested.
        if winning_client.is_web_sabr() {
            stamp_streaming_pot(&mut res, visitor_data_for_sabr.as_deref()).await;
        }
        let playability = &res["playabilityStatus"];
        check_playability_status(playability)?;
        debug!(video_id = %video_id_trimmed, ?playability, "Resolved playback playability status");

        let streaming_data = &res["streamingData"];
        if streaming_data.is_null() {
            if let Some(restriction) = deferred_restriction.take() {
                return Err(restriction);
            }
            return Err(AppError::Extractor(format!(
                "No streaming data found. Playability: {} (Status: {})",
                playability["reason"]
                    .as_str()
                    .unwrap_or("Unknown playability reason"),
                playability["status"].as_str().unwrap_or("UNKNOWN")
            )));
        }

        // The manifest may come from another client below, and googlevideo wants
        // it fetched as that client. The direct streams stay the winner's.
        let mut manifest_client = winning_client;
        let is_live = is_live_response(&res);
        let mut hls_manifest_url = streaming_data["hlsManifestUrl"]
            .as_str()
            .map(ToOwned::to_owned);
        let mut dash_manifest_url = streaming_data["dashManifestUrl"]
            .as_str()
            .map(ToOwned::to_owned);

        // Live broadcasts play from the HLS/DASH manifest, not a progressive variant.
        // When the winning client exposed none, ask the clients that reliably do.
        // A restriction seen here is discarded: the video already resolved, so a
        // missing manifest is not the reason to fail it.
        if is_live && hls_manifest_url.is_none() {
            let mut discarded: Option<LadderReport> = None;
            if let Some(live) = self
                .try_player_ladder(
                    video_id_trimmed,
                    LIVE_MANIFEST_CLIENTS,
                    visitor_data_for_sabr.clone(),
                    &mut discarded,
                )
                .await
            {
                if let Some(hls) = live.response["streamingData"]["hlsManifestUrl"].as_str() {
                    hls_manifest_url = Some(hls.to_string());
                    manifest_client = live.client;
                }
                if dash_manifest_url.is_none() {
                    if let Some(dash) = live.response["streamingData"]["dashManifestUrl"].as_str() {
                        dash_manifest_url = Some(dash.to_string());
                        manifest_client = live.client;
                    }
                }
            }
        }

        // The DASH manifest is fetched as the winning client, and googlevideo
        // attests the manifest fetch on the path as well as the query: carry
        // the attempt's token as a `/pot/` segment at the end of the path.
        // No token for the attempt (a non-web win) means no segment.
        if let (Some(url), Some(token)) = (
            dash_manifest_url.as_mut(),
            po_token_used.as_deref().filter(|token| !token.is_empty()),
        ) {
            *url = insert_pot_path_segment(url, token);
        }

        let (variants, mut last_stream_error) =
            collect_stream_variants(streaming_data, video_id_trimmed);
        let mut stream_url = variants
            .iter()
            .find(|variant| variant.is_playable)
            .map(|variant| variant.local_url.clone());

        // Fallback: search adaptive formats (video only or audio only)
        if stream_url.is_none() {
            if let Some(adaptive_formats) = streaming_data["adaptiveFormats"].as_array() {
                for format in adaptive_formats {
                    match extract_stream_url_from_format(format, video_id_trimmed) {
                        Ok(Some(url)) => {
                            stream_url = Some(url);
                            break;
                        }
                        Ok(None) => {}
                        Err(error) => {
                            last_stream_error = Some(error);
                        }
                    }
                }
            }
        }

        let has_sabr_url = !streaming_data["serverAbrStreamingUrl"]
            .as_str()
            .unwrap_or_default()
            .is_empty();
        let local_url = match stream_url {
            Some(url) => url,
            None => {
                // A live broadcast plays from its manifest, and a SABR-only response
                // (e.g. the in-page WEB recovery) plays from the SABR engine — so a
                // missing progressive URL is fine in both cases.
                if (is_live && (hls_manifest_url.is_some() || dash_manifest_url.is_some()))
                    || has_sabr_url
                {
                    String::new()
                } else if let Some(restriction) = deferred_restriction.take() {
                    return Err(restriction);
                } else {
                    return Err(last_stream_error.unwrap_or_else(|| {
                        AppError::Extractor("No playable stream URLs found for this video".into())
                    }));
                }
            }
        };

        let expires_in_seconds = streaming_data["expiresInSeconds"]
            .as_str()
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(21600); // Default 6 hours

        // Return expiration time and user-agent string joined by | delimiter
        let composite_expires_at = format!("{}|{}", expires_in_seconds, manifest_client.user_agent);

        // Offer every dubbed language alongside the original. VISIONOS serves these
        // as direct URLs googlevideo streams in full — the earlier iPadOS-sourced
        // dubs were the ones it refused, and those are no longer how they are
        // fetched.
        let download_audio_tracks = collect_audio_tracks(streaming_data, winning_client.user_agent);
        let audio_tracks = select_playable_audio_tracks(&download_audio_tracks);
        debug!(
            video_id = %video_id_trimmed,
            languages = audio_tracks.len(),
            "Resolved selectable audio tracks"
        );

        // Extract SABR metadata (safe: never fails the request, only annotates).
        // SABR is retained only as the original-audio bot-wall fallback.
        //
        // The session carries the video-id-bound token the `/player` request
        // carried — Android's extractor measured exactly that token to work
        // in `StreamerContext.po_token`, while the visitor-bound token drew
        // `sabr.media_serving_enforcement_id_error` there. The visitor-bound
        // streaming token belongs on the direct format URLs instead (stamped
        // above, Android's `withUrlPoToken`).
        let duration_seconds = extract_duration_seconds_from_player_response(&res);
        let (sabr, sabr_descriptor) = build_sabr_metadata(
            &res,
            streaming_data,
            video_id_trimmed,
            visitor_data_for_sabr,
            po_token_used.clone(),
            winning_client,
            duration_seconds,
        );

        Ok(StreamInfo {
            stream_id: video_id_trimmed.to_string(),
            local_url,
            expires_at: composite_expires_at,
            variants,
            captions: collect_caption_tracks(&res),
            audio_tracks,
            download_audio_tracks,
            hls_manifest_url,
            dash_manifest_url,
            is_live,
            resolved_client,
            loudness_db: stream_loudness_db(&res, streaming_data),
            storyboard: super::storyboard::parse_storyboard(&res, duration_seconds),
            projection: stream_projection(streaming_data),
            sabr,
            sabr_descriptor,
        })
    }
}

// Live network smoke test for the SABR stack. Ignored by default; run with:
//   YOUGLIDETUBE_SABR_VIDEO=3RmOvxilbPM cargo test -p youglidetube sabr_live_smoke -- --ignored --nocapture
#[cfg(test)]
mod sabr_live_smoke {
    use super::*;
    use crate::streaming::sabr::engine::{SabrEngine, SabrEngineConfig};
    use crate::streaming::sabr::selector::{CodecSupport, select_formats};
    use crate::streaming::sabr::session::RequestMode;
    use crate::streaming::sabr::{ClientProfile, SabrSessionDescriptor, SabrTrack};
    use std::sync::Arc;

    fn ipados_profile() -> ClientProfile {
        ClientProfile::from_client(&clients::IPADOS)
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "hits the network + botguard sidecar"]
    async fn sabr_live_smoke() {
        let _ = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::DEBUG)
            .with_test_writer()
            .try_init();
        let video_id =
            std::env::var("YOUGLIDETUBE_SABR_VIDEO").unwrap_or_else(|_| "3RmOvxilbPM".to_string());
        let client = InnertubeClient::new();

        let visitor_data = client.fetch_visitor_data().await;
        let po_token = match visitor_data.as_deref() {
            Some(vd) if !vd.is_empty() => {
                crate::api::innertube::core::botguard::generate_po_token(vd).await
            }
            _ => None,
        };
        println!(
            "visitor_data present={} po_token present={}",
            visitor_data.is_some(),
            po_token.is_some()
        );

        let mut payload =
            clients::IPADOS.player_body(&video_id, visitor_data.as_deref(), po_token.as_deref());
        payload["playbackContext"] =
            serde_json::json!({ "contentPlaybackContext": { "signatureTimestamp": 19550 } });
        let res = client
            .post_innertube("player", &clients::IPADOS, &mut payload)
            .await
            .expect("ipados player request");
        let streaming_data = &res["streamingData"];

        let server_url = extract_server_abr_url(streaming_data).expect("serverAbrStreamingUrl");
        let ustreamer_config = extract_ustreamer_config(&res);
        let formats = parse_sabr_formats(streaming_data);
        let dubbed = formats
            .iter()
            .filter(|f| f.is_audio && f.xtags.as_deref().is_some_and(|x| x.contains("dubbed")))
            .count();
        println!(
            "formats={} (dubbed audio={}) ustreamer_cfg={}B",
            formats.len(),
            dubbed,
            ustreamer_config.len()
        );
        let selected = select_formats(&formats, None, CodecSupport::default()).expect("selectable");
        println!(
            "selected audio itag={} video itag={} ({}x{})",
            selected.audio.itag, selected.video.itag, selected.video.width, selected.video.height
        );

        let duration_ms = extract_duration_seconds_from_player_response(&res)
            .map(|s| s * 1000)
            .unwrap_or(0);
        let descriptor = SabrSessionDescriptor {
            video_id: video_id.clone(),
            server_abr_streaming_url: server_url,
            visitor_data: visitor_data.clone(),
            po_token,
            ustreamer_config,
            client_profile: ipados_profile(),
            duration_ms,
            formats,
        };

        // Audio-only: video keeps using the range-friendly ANDROID_VR DASH path;
        // SABR carries only the (dubbed-capable) audio. Small segments, no 3MB
        // video blocking the stream.
        let config = SabrEngineConfig {
            mode: RequestMode::AudioOnly,
            segment_wait: std::time::Duration::from_secs(30),
            ..Default::default()
        };
        let engine = Arc::new(SabrEngine::new(
            video_id.clone(),
            descriptor,
            selected,
            config,
        ));
        engine.clone().spawn();

        let timing = match engine.wait_timing(std::time::Duration::from_secs(15)).await {
            Ok(t) => t,
            Err(e) => {
                let st = engine.debug_state().await;
                panic!(
                    "wait_timing failed: {e}; debug_state: req_count={} redirects={} bytes={} \
                     last_error={:?} protection={} a_init={} v_init={} effective_url={}",
                    st.request_count,
                    st.redirect_count,
                    st.bytes_used,
                    st.last_error,
                    st.last_protection_status,
                    st.audio_initialized,
                    st.video_initialized,
                    st.effective_url
                );
            }
        };
        println!(
            "timing: duration_ms={} audio_segs={} video_segs={}",
            timing.duration_ms, timing.audio_segment_count, timing.video_segment_count
        );

        let a_init = engine.get_init(SabrTrack::Audio).await.expect("audio init");
        // Media segments start at sequence 1 (sequence 0 is the init segment).
        let a_seg1 = engine.get_segment(SabrTrack::Audio, 1).await;
        let a_seg2 = engine.get_segment(SabrTrack::Audio, 2).await;
        let a_seg3 = engine.get_segment(SabrTrack::Audio, 3).await;
        let st = engine.debug_state().await;
        println!(
            "FETCHED audio_init={}B audio_seg1={:?} audio_seg2={:?} audio_seg3={:?}",
            a_init.len(),
            a_seg1.as_ref().map(|b| b.len()),
            a_seg2.as_ref().map(|b| b.len()),
            a_seg3.as_ref().map(|b| b.len()),
        );
        println!(
            "debug_state: reqs={} bytes={} a_segs={} a_max={} err={:?}",
            st.request_count, st.bytes_used, st.audio_segments, st.audio_max_seq, st.last_error
        );
        assert!(!a_init.is_empty(), "audio init segment");
        assert!(
            a_seg1.is_ok() && a_seg2.is_ok(),
            "audio media segments must finalize"
        );
        println!("SABR SMOKE OK (audio-only media flowing)");

        // Multi-audio: switch to a dubbed language and verify its audio flows,
        // including a mid-stream segment (exercises the audio-seek path).
        let tracks: Vec<_> = engine.audio_tracks().to_vec();
        println!(
            "audio tracks ({}): {:?}",
            tracks.len(),
            tracks
                .iter()
                .map(|t| format!("{}={}", t.key, t.label))
                .collect::<Vec<_>>()
        );
        if let Some(dubbed) = tracks.iter().find(|t| !t.is_default) {
            println!(
                "switching to dubbed: key={} lang={} label={}",
                dubbed.key, dubbed.lang, dubbed.label
            );
            assert!(engine.set_active_audio(&dubbed.key).await, "known track");
            let d_init = engine.get_init(SabrTrack::Audio).await;
            let d_seg1 = engine.get_segment(SabrTrack::Audio, 1).await;
            engine.ensure_audio_segment(20).await;
            let d_seg20 = engine.get_segment(SabrTrack::Audio, 20).await;
            println!(
                "dubbed[{}] init={:?} seg1={:?} seg20(seek)={:?}",
                dubbed.key,
                d_init.as_ref().map(|b| b.len()),
                d_seg1.as_ref().map(|b| b.len()),
                d_seg20.as_ref().map(|b| b.len()),
            );
            assert!(
                d_init.is_ok() && d_seg1.is_ok(),
                "dubbed audio must flow after switch"
            );
            println!("MULTI-AUDIO SWITCH OK");
        } else {
            println!("NOTE: no dubbed track found on this video");
        }
    }
}

// Sustained multi-client SABR probe.
// This probe streams the WHOLE audio track under each candidate client and reports
// which ones sustain vs. escalate to ATTESTATION_REQUIRED, so we can pick a
// client whose attestation our (web BotGuard) PO token actually satisfies.
//   cargo test -p youglidetube sabr_client_probe -- --ignored --nocapture
#[cfg(test)]
mod walk_order_tests {
    use super::*;

    fn names(order: &[&clients::YouTubeClient]) -> Vec<&'static str> {
        order.iter().map(|client| client.name).collect()
    }

    #[test]
    fn the_ladder_keeps_its_order_while_nothing_is_demoted() {
        let order = walk_order(PLAYER_CLIENT_LADDER, |_| false);
        assert_eq!(order.len(), PLAYER_CLIENT_LADDER.len());
        assert_eq!(order[0].name, "VISIONOS");
        assert_eq!(order[1].name, "IOS_PRODUCER");
        // Lite's third rung, before any attested or token-minting client.
        assert_eq!(order[2].name, "ANDROID_VR");
        assert_eq!(order[2].version, "1.65.10");
    }

    #[test]
    fn a_walled_visitor_goes_to_tv_tizen_before_the_web_clients() {
        let order = walk_order(PLAYER_CLIENT_LADDER, |name| name == "VISIONOS");
        let order = names(&order);
        assert_eq!(&order[..3], ["TVHTML5", "IOS_PRODUCER", "ANDROID_VR"]);
        assert_eq!(order.last(), Some(&"VISIONOS"));
    }

    #[test]
    fn web_clients_whose_attestation_ran_out_go_last() {
        let order = walk_order(PLAYER_CLIENT_LADDER, |name| {
            matches!(name, "VISIONOS" | "MWEB" | "WEB")
        });
        let order = names(&order);
        assert_eq!(order[0], "TVHTML5");
        assert_eq!(&order[order.len() - 3..], ["VISIONOS", "MWEB", "WEB"]);
    }

    #[test]
    fn a_demoted_tv_tizen_isnt_brought_forward() {
        let order = walk_order(PLAYER_CLIENT_LADDER, |name| {
            matches!(name, "VISIONOS" | "TVHTML5")
        });
        assert_eq!(order[0].name, "IOS_PRODUCER");
    }
}

#[cfg(test)]
mod sabr_client_probe {
    use super::*;
    use crate::streaming::sabr::engine::{SabrEngine, SabrEngineConfig};
    use crate::streaming::sabr::selector::{CodecSupport, derive_audio_tracks, select_formats};
    use crate::streaming::sabr::session::RequestMode;
    use crate::streaming::sabr::{ClientProfile, SabrSessionDescriptor, SabrTrack};
    use std::collections::BTreeSet;
    use std::sync::Arc;
    use std::time::{Duration, Instant};

    /// Builds the body straight from the registry, so the probe measures the
    /// same identity the app actually sends rather than a copy of it.
    ///
    /// `pot` is passed through `player_body`, which drops it for any client
    /// whose attestation platform a web PO token is not valid for, so a run
    /// with `send_pot = true` on an iOS/Android client is the control case
    /// showing that omitting the token changes nothing for them.
    fn body_for(
        video_id: &str,
        client: &clients::YouTubeClient,
        visitor: Option<String>,
        pot: Option<String>,
    ) -> Value {
        let mut body = client.player_body(video_id, visitor.as_deref(), pot.as_deref());
        if let Some(timestamp) = client.signature_timestamp() {
            body["playbackContext"] = serde_json::json!({
                "contentPlaybackContext": { "signatureTimestamp": timestamp }
            });
        }
        body
    }

    async fn raw_player(c: &clients::YouTubeClient, payload: Value) -> Option<Value> {
        let r = reqwest::Client::new()
            .post("https://www.youtube.com/youtubei/v1/player?prettyPrint=false")
            .header(reqwest::header::USER_AGENT, c.user_agent)
            .header("X-YouTube-Client-Name", c.client_id)
            .header("X-YouTube-Client-Version", c.version)
            .header("Origin", "https://www.youtube.com")
            .header("Referer", "https://www.youtube.com")
            .header("Cookie", "SOCS=CAE=")
            .json(&payload)
            .send()
            .await
            .ok()?;
        r.json::<Value>().await.ok()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    #[ignore = "hits the network + botguard sidecar"]
    async fn sabr_client_probe() {
        let _ = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::INFO)
            .with_test_writer()
            .try_init();
        let video_id =
            std::env::var("YOUGLIDETUBE_SABR_VIDEO").unwrap_or_else(|_| "3RmOvxilbPM".to_string());
        let client = InnertubeClient::new();
        // Allow injecting an externally-minted pot+visitor (e.g. from bgutils-js)
        // to test whether a *fresh, valid* pot sustains where the stale sidecar's
        // does not: YOUGLIDETUBE_VISITOR=… YOUGLIDETUBE_POT=… cargo test … sabr_client_probe …
        let (visitor_data, pot) = match (
            std::env::var("YOUGLIDETUBE_VISITOR"),
            std::env::var("YOUGLIDETUBE_POT"),
        ) {
            (Ok(v), Ok(p)) if !v.is_empty() && !p.is_empty() => {
                println!("USING injected visitor+pot (bgutils-js)");
                (Some(v), Some(p))
            }
            _ => {
                let vd = client.fetch_visitor_data().await;
                let p = match vd.as_deref() {
                    Some(vd) if !vd.is_empty() => {
                        crate::api::innertube::core::botguard::generate_po_token(vd).await
                    }
                    _ => None,
                };
                (vd, p)
            }
        };
        println!(
            "video={video_id} visitor={} pot={}\n",
            visitor_data.is_some(),
            pot.is_some()
        );

        // (candidate, send_pot) — the GVS/SABR endpoint validates the web pot
        // regardless of client, so the question is which client+pot combination
        // sustains a SABR stream past the attestation grace window.
        // VISIONOS leads the real ladder, so it is the one whose sustain behaviour
        // matters most here; the other two are the unattested clients it replaced.
        let candidates: [(&clients::YouTubeClient, bool); 6] = [
            (&clients::VISIONOS, false),
            (&clients::VISIONOS, true),
            (&clients::ANDROID, true),
            (&clients::ANDROID, false),
            (&clients::IPADOS, true),
            (&clients::IPADOS, false),
        ];

        for (c, send_pot) in candidates {
            let use_pot = if send_pot { pot.clone() } else { None };
            println!(
                "==== {} v{} pot_offered={} pot_sent={} ====",
                c.name,
                c.version,
                send_pot,
                send_pot && c.accepts_web_po_token()
            );
            let body = body_for(&video_id, c, visitor_data.clone(), use_pot.clone());
            let Some(res) = raw_player(c, body).await else {
                println!("  player request FAILED\n");
                continue;
            };
            let status = res["playabilityStatus"]["status"].as_str().unwrap_or("?");
            if !status.eq_ignore_ascii_case("OK") {
                println!(
                    "  playability={status} reason={:?}\n",
                    res["playabilityStatus"]["reason"].as_str()
                );
                continue;
            }
            let streaming_data = &res["streamingData"];
            let server_url = match extract_server_abr_url(streaming_data) {
                Some(u) => u,
                None => {
                    println!("  NO serverAbrStreamingUrl (cannot SABR)\n");
                    continue;
                }
            };
            let has_n = server_url.contains("&n=") || server_url.contains("?n=");
            let ustreamer_config = extract_ustreamer_config(&res);
            let formats = parse_sabr_formats(streaming_data);
            let langs: BTreeSet<String> = formats
                .iter()
                .filter(|f| f.is_audio)
                .filter_map(|f| {
                    f.audio_track_id
                        .as_deref()
                        .map(|id| id.split('.').next().unwrap_or(id).to_string())
                })
                .collect();
            let tracks = derive_audio_tracks(&formats);
            println!(
                "  OK formats={} audio_langs={} derived_tracks={} ustreamer={}B sabr_url_has_n={}",
                formats.len(),
                langs.len(),
                tracks.len(),
                ustreamer_config.len(),
                has_n
            );

            let selected = match select_formats(&formats, None, CodecSupport::default()) {
                Some(s) => s,
                None => {
                    println!("  no selectable formats\n");
                    continue;
                }
            };
            let duration_ms = extract_duration_seconds_from_player_response(&res)
                .map(|s| s * 1000)
                .unwrap_or(0);
            let descriptor = SabrSessionDescriptor {
                video_id: video_id.clone(),
                server_abr_streaming_url: server_url,
                visitor_data: visitor_data.clone(),
                po_token: use_pot.clone(),
                ustreamer_config,
                client_profile: ClientProfile::from_client(c),
                duration_ms,
                formats,
            };
            let config = SabrEngineConfig {
                mode: RequestMode::AudioOnly,
                segment_wait: Duration::from_secs(10),
                ..Default::default()
            };
            let engine = Arc::new(SabrEngine::new(
                video_id.clone(),
                descriptor,
                selected,
                config,
            ));
            engine.clone().spawn();

            // Drive continuous consumption: walk segments forward, ~realtime-ish,
            // for up to ~25s of wall time — long enough to blow past the grace
            // window. Stop on completion or a fatal (attestation) error.
            let start = Instant::now();
            let _ = engine.wait_timing(Duration::from_secs(12)).await;
            let mut next_seq = 1;
            let mut last_seq_ok = 0;
            loop {
                if start.elapsed() > Duration::from_secs(25) {
                    break;
                }
                let st = engine.debug_state().await;
                if st.done {
                    break;
                }
                if let Some(err) = &st.last_error {
                    if err.contains("Attestation") || st.last_protection_status == 3 {
                        break;
                    }
                }
                match engine.get_segment(SabrTrack::Audio, next_seq).await {
                    Ok(_) => {
                        last_seq_ok = next_seq;
                        next_seq += 1;
                    }
                    Err(_) => {
                        tokio::time::sleep(Duration::from_millis(300)).await;
                    }
                }
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
            let st = engine.debug_state().await;
            let err = st.last_error.clone().unwrap_or_default();
            let verdict = if st.last_protection_status == 3 || err.contains("Attestation") {
                "WALLED (attestation)"
            } else if err.contains("Reload") {
                "RELOAD-REQUIRED"
            } else if last_seq_ok >= 8 {
                "SUSTAINED"
            } else if err.is_empty() && st.done {
                "COMPLETED-EARLY"
            } else {
                "STALLED"
            };
            println!(
                "  -> {verdict} | segs_ok={} max_seq={} bytes={} reqs={} protection={} done={} err={:?}",
                last_seq_ok,
                st.audio_max_seq,
                st.bytes_used,
                st.request_count,
                st.last_protection_status,
                st.done,
                st.last_error
            );
            println!();
            engine.cancel();
        }
    }
}

#[cfg(test)]
mod ladder_decisions {
    use super::*;
    use serde_json::json;

    fn adaptive(mime: &str, url: Option<&str>) -> Value {
        let mut format = json!({ "itag": 137, "mimeType": mime, "bitrate": 1000 });
        if mime.starts_with("video/") {
            format["qualityLabel"] = json!("1080p");
            format["height"] = json!(1080);
        }
        if let Some(url) = url {
            format["url"] = json!(url);
        }
        format
    }

    #[test]
    fn ciphered_only_formats_are_not_a_win() {
        // ANDROID's usual answer: OK, but nothing carries a fetchable URL.
        let streaming_data = json!({
            "adaptiveFormats": [adaptive("video/mp4; codecs=\"avc1\"", None), adaptive("audio/mp4; codecs=\"mp4a\"", None)],
        });
        assert!(!has_playable_direct_streams(&streaming_data, "video"));
    }

    #[test]
    fn unsolved_n_urls_are_not_a_win() {
        let throttled = "https://rr1.googlevideo.com/videoplayback?expire=1&n=abc";
        let streaming_data = json!({
            "adaptiveFormats": [
                adaptive("video/mp4; codecs=\"avc1\"", Some(throttled)),
                adaptive("audio/mp4; codecs=\"mp4a\"", Some(throttled)),
            ],
        });
        assert!(!has_playable_direct_streams(&streaming_data, "video"));
    }

    #[test]
    fn direct_video_with_separate_audio_is_a_win() {
        let clean = "https://rr1.googlevideo.com/videoplayback?expire=1&c=VISIONOS";
        let streaming_data = json!({
            "adaptiveFormats": [
                adaptive("video/mp4; codecs=\"avc1\"", Some(clean)),
                adaptive("audio/mp4; codecs=\"mp4a\"", Some(clean)),
            ],
        });
        assert!(has_playable_direct_streams(&streaming_data, "video"));
    }

    #[test]
    fn video_without_any_audio_is_not_a_win() {
        let clean = "https://rr1.googlevideo.com/videoplayback?expire=1&c=VISIONOS";
        let streaming_data = json!({
            "adaptiveFormats": [adaptive("video/mp4; codecs=\"avc1\"", Some(clean))],
        });
        assert!(!has_playable_direct_streams(&streaming_data, "video"));
    }

    #[test]
    fn a_just_ended_stream_plays_as_live_but_is_not_on_air() {
        let dvr = json!({ "videoDetails": { "isPostLiveDvr": true } });
        assert!(is_live_response(&dvr));
        assert!(!is_on_air(&dvr));
        let streamability = json!({ "playabilityStatus": { "liveStreamability": {} } });
        assert!(is_live_response(&streamability));
        assert!(!is_on_air(&streamability));
    }

    #[test]
    fn either_field_means_on_air() {
        assert!(is_on_air(&json!({ "videoDetails": { "isLive": true } })));
        assert!(is_on_air(
            &json!({ "microformat": { "playerMicroformatRenderer": {
            "liveBroadcastDetails": { "isLiveNow": true }
        } } })
        ));
        assert!(!is_on_air(
            &json!({ "microformat": { "playerMicroformatRenderer": {
            "liveBroadcastDetails": { "isLiveNow": false }
        } } })
        ));
    }

    #[test]
    fn a_manifest_beside_adaptive_formats_needs_a_live_signal() {
        let vod = json!({ "streamingData": {
            "hlsManifestUrl": "https://manifest",
            "adaptiveFormats": [adaptive("video/mp4; codecs=\"avc1\"", None)]
        } });
        assert!(
            !has_live_manifest(&vod),
            "VISIONOS sends HLS for plain videos too"
        );
        let mut live = vod.clone();
        live["videoDetails"] = json!({ "isLive": true });
        assert!(has_live_manifest(&live));
        let mut dvr = vod.clone();
        dvr["videoDetails"] = json!({ "isPostLiveDvr": true });
        assert!(has_live_manifest(&dvr));
        let manifest_only = json!({ "streamingData": { "hlsManifestUrl": "https://manifest" } });
        assert!(has_live_manifest(&manifest_only));
    }
}

// Live checks of the client ladder against YouTube. Ignored by default; run with:
//   YOUGLIDETUBE_LADDER_VIDEO=eWKY0OnPByg cargo test --lib ladder_live -- --ignored --nocapture
#[cfg(test)]
mod ladder_live {
    use super::*;
    use crate::streaming::sabr::SabrTrack;
    use crate::streaming::sabr::engine::{SabrEngine, SabrEngineConfig};
    use std::sync::Arc;

    fn video_id() -> String {
        std::env::var("YOUGLIDETUBE_LADDER_VIDEO").unwrap_or_else(|_| "eWKY0OnPByg".to_string())
    }

    fn fresh_client() -> InnertubeClient {
        InnertubeClient::new()
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "hits the network"]
    async fn ladder_live_cold_start_resolves() {
        let client = fresh_client();
        let info = client
            .get_stream_info(&video_id(), false, None)
            .await
            .expect("a cold start must resolve");
        println!(
            "variants={} audio={} sabr_available={:?}",
            info.variants.len(),
            info.audio_tracks.len(),
            info.sabr.as_ref().map(|sabr| sabr.available)
        );
        assert!(
            info.variants.iter().any(|variant| variant.is_playable)
                || info.sabr.as_ref().is_some_and(|sabr| sabr.available)
        );
    }

    /// The proxy swaps a refused `VISIONOS` link for `TV_TIZEN`'s link to the same itag, `lmt` and
    /// `clen`, which only works while both clients are handed the same encodes.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "hits the network + nsig sidecar + remote signature decoder"]
    async fn swap_twins_live() {
        let client = fresh_client();
        let video_id = video_id();
        let visitor_data = client.fetch_visitor_data().await;
        let mut files = Vec::new();
        for candidate in [&clients::VISIONOS, &clients::TV_TIZEN] {
            let ClientOutcome::Won(attempt) = client
                .attempt_client(&video_id, candidate, visitor_data.as_deref(), None)
                .await
            else {
                panic!("{} did not resolve {video_id}", candidate.name);
            };
            let formats = attempt.response["streamingData"]["adaptiveFormats"]
                .as_array()
                .cloned()
                .unwrap_or_default();
            files.push(
                formats
                    .iter()
                    .map(|format| {
                        (
                            format["itag"].as_u64().unwrap_or_default(),
                            format["lastModified"]
                                .as_str()
                                .unwrap_or_default()
                                .to_string(),
                            format["contentLength"]
                                .as_str()
                                .unwrap_or_default()
                                .to_string(),
                        )
                    })
                    .collect::<std::collections::HashSet<_>>(),
            );
        }
        let shared = files[0].intersection(&files[1]).count();
        println!(
            "VISIONOS {} files, TV_TIZEN {} files, {shared} identical",
            files[0].len(),
            files[1].len()
        );
        assert!(shared > 0, "no file is served to both clients");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[ignore = "hits the network + botguard + nsig sidecars"]
    async fn ladder_live_each_client() {
        let _ = tracing_subscriber::fmt()
            .with_max_level(tracing::Level::DEBUG)
            .with_test_writer()
            .try_init();
        let client = fresh_client();
        let video_id = video_id();
        let visitor_data = client.fetch_visitor_data().await;
        for candidate in PLAYER_CLIENT_LADDER {
            let outcome = client
                .attempt_client(&video_id, candidate, visitor_data.as_deref(), None)
                .await;
            let verdict = match &outcome {
                ClientOutcome::Won(_) => "playable".to_string(),
                ClientOutcome::Refused(refusal) => {
                    format!("refused: {}", map_playability_error(&refusal.playability))
                }
                ClientOutcome::Unusable => "unusable".to_string(),
            };
            println!("{:<16} {:<9} {verdict}", candidate.name, candidate.version);

            // A web client's win is a SABR session; prove media flows from it.
            let ClientOutcome::Won(attempt) = outcome else {
                continue;
            };
            if !candidate.is_web_sabr() {
                continue;
            }
            let streaming_data = &attempt.response["streamingData"];
            let (_, descriptor) = build_sabr_metadata(
                &attempt.response,
                streaming_data,
                &video_id,
                attempt.visitor_data.clone(),
                attempt.po_token.clone(),
                candidate,
                extract_duration_seconds_from_player_response(&attempt.response),
            );
            let descriptor = descriptor.expect("a web win carries a SABR session");
            let selected = select_formats(&descriptor.formats, None, CodecSupport::default())
                .expect("selectable formats");
            let engine = Arc::new(SabrEngine::new(
                video_id.clone(),
                descriptor,
                selected,
                SabrEngineConfig {
                    segment_wait: std::time::Duration::from_secs(30),
                    ..Default::default()
                },
            ));
            engine.clone().spawn();
            engine
                .wait_timing(std::time::Duration::from_secs(30))
                .await
                .expect("SABR session opens");
            let first = engine.get_segment(SabrTrack::Video, 1).await;
            println!(
                "    SABR first video segment: {:?}",
                first.as_ref().map(Vec::len).map_err(ToString::to_string)
            );
            engine.cancel();
            assert!(first.is_ok(), "{} SABR must deliver media", candidate.name);
        }
    }
}

#[cfg(test)]
mod remote_signing {
    use super::*;
    use serde_json::json;

    fn start_ad(skip_offset: &Value) -> Value {
        json!({ "adPlacementRenderer": {
            "config": { "adPlacementConfig": { "kind": "AD_PLACEMENT_KIND_START" } },
            "renderer": { "instreamVideoAdRenderer": { "skipOffsetMilliseconds": skip_offset } }
        }})
    }

    #[test]
    fn a_start_ad_holds_the_streams_for_most_of_its_skip_offset() {
        assert_eq!(
            preroll_wait(&json!([start_ad(&json!(5000))])),
            Duration::from_millis(4000)
        );
        assert_eq!(
            preroll_wait(&json!([start_ad(&json!("5000"))])),
            Duration::from_millis(4000)
        );
        assert_eq!(
            preroll_wait(&json!([start_ad(&json!(60000))])),
            Duration::from_secs(8)
        );
        // An unskippable ad says no offset, so the full cap applies.
        assert_eq!(
            preroll_wait(&json!([start_ad(&Value::Null)])),
            Duration::from_secs(8)
        );
    }

    #[test]
    fn the_tallest_video_format_counts_with_or_without_a_url() {
        let streaming = json!({
            "formats": [{ "mimeType": "video/mp4", "height": 360, "url": "https://a" }],
            "adaptiveFormats": [
                { "mimeType": "video/webm", "height": 1080 },
                { "mimeType": "audio/webm", "height": 4320 }
            ]
        });
        assert_eq!(max_video_height(&streaming), 1080);
        assert_eq!(max_video_height(&Value::Null), 0);
    }

    #[test]
    fn a_short_is_portrait_or_square_and_three_minutes_at_most() {
        let frame = |width: u64, height: u64| {
            json!({ "adaptiveFormats": [
                { "mimeType": "audio/mp4" },
                { "mimeType": "video/mp4", "width": width, "height": height }
            ]})
        };
        assert_eq!(is_short_by_frame(&frame(1080, 1920), Some(170)), Some(true));
        assert_eq!(is_short_by_frame(&frame(720, 720), Some(45)), Some(true));
        assert_eq!(is_short_by_frame(&frame(1920, 1080), Some(45)), Some(false));
        assert_eq!(
            is_short_by_frame(&frame(1080, 1920), Some(181)),
            Some(false)
        );
        assert_eq!(is_short_by_frame(&frame(1080, 1920), None), None);
        assert_eq!(is_short_by_frame(&Value::Null, Some(45)), None);
    }

    #[test]
    fn only_start_ads_hold_the_streams() {
        let mid_roll = json!({ "adPlacementRenderer": {
            "config": { "adPlacementConfig": { "kind": "AD_PLACEMENT_KIND_MILLISECONDS" } }
        }});
        assert_eq!(preroll_wait(&json!([mid_roll])), Duration::ZERO);
        assert_eq!(preroll_wait(&Value::Null), Duration::ZERO);
    }

    #[test]
    fn a_signed_format_becomes_a_url_with_its_signature_and_solved_n() {
        let format = json!({
            "signatureCipher": "s=SIGNED&sp=sig&url=https%3A%2F%2Frr1.googlevideo.com%2Fvideoplayback%3Fitag%3D251%26n%3Draw%26expire%3D9"
        });
        let cipher = signed_format(&format).expect("cipher parses");
        assert_eq!(cipher.signature, "SIGNED");
        assert_eq!(cipher.parameter, "sig");
        let signed = cipher.signed_url("plain").expect("base URL parses");
        let solved_n = HashMap::from([("raw".to_string(), "solved".to_string())]);
        let url = with_solved_n(&signed, &solved_n).expect("n was solved");
        assert_eq!(
            url,
            "https://rr1.googlevideo.com/videoplayback?itag=251&n=solved&expire=9&sig=plain"
        );
        assert!(remote_decoder::was_solved(&url));
    }

    #[test]
    fn a_url_whose_n_was_not_solved_is_left_alone() {
        let url = "https://rr1.googlevideo.com/videoplayback?n=raw";
        assert!(with_solved_n(url, &HashMap::new()).is_none());
        let plain = "https://rr1.googlevideo.com/videoplayback?itag=18";
        assert_eq!(
            with_solved_n(plain, &HashMap::new()).as_deref(),
            Some(plain)
        );
        let format = json!({ "signatureCipher": "s=SIGNED&url=https%3A%2F%2Frr1.googlevideo.com%2Fvideoplayback" });
        assert_eq!(
            signed_format(&format).expect("cipher parses").parameter,
            "signature"
        );
    }
}

#[cfg(test)]
mod keyword_tag_tests {
    use super::*;

    #[test]
    fn keyword_tags_keep_the_uploaders_order_without_repeats_or_blanks() {
        let details = serde_json::json!({ "keywords": ["b", "a", "b", "  ", " c "] });
        assert_eq!(keyword_tags(&details), ["b", "a", "c"]);
        assert!(keyword_tags(&Value::Null).is_empty());
    }
}

#[cfg(test)]
mod projection_tests {
    use super::stream_projection;
    use serde_json::json;

    #[test]
    fn a_360_video_is_equirectangular_even_beside_rectangular_formats() {
        let data = json!({ "adaptiveFormats": [
            { "mimeType": "video/mp4; codecs=\"avc1\"", "projectionType": "RECTANGULAR" },
            { "mimeType": "video/webm; codecs=\"vp9\"", "projectionType": "EQUIRECTANGULAR" },
            { "mimeType": "audio/mp4", "projectionType": "EQUIRECTANGULAR_THREED_TOP_BOTTOM" },
        ]});
        assert_eq!(stream_projection(&data).as_deref(), Some("equirectangular"));
    }

    #[test]
    fn stereo_top_bottom_is_its_own_layout() {
        let data = json!({ "formats": [
            { "mimeType": "video/mp4", "projectionType": "EQUIRECTANGULAR_THREED_TOP_BOTTOM" },
        ]});
        assert_eq!(
            stream_projection(&data).as_deref(),
            Some("equirectangular_top_bottom")
        );
    }

    #[test]
    fn flat_and_cube_map_videos_have_none() {
        let flat = json!({ "adaptiveFormats": [{ "mimeType": "video/mp4", "projectionType": "RECTANGULAR" }] });
        let mesh =
            json!({ "adaptiveFormats": [{ "mimeType": "video/mp4", "projectionType": "MESH" }] });
        assert_eq!(stream_projection(&flat), None);
        assert_eq!(stream_projection(&mesh), None);
        assert_eq!(stream_projection(&json!({})), None);
    }
}

#[cfg(test)]
mod caption_translation_tests {
    use super::*;
    use serde_json::json;

    const BASE_URL: &str = "https://www.youtube.com/api/timedtext?v=x&lang=en";

    fn track(language: &str, kind: Option<&str>, url: &str) -> Value {
        let mut track = json!({
            "baseUrl": url,
            "languageCode": language,
            "isTranslatable": true,
        });
        if let Some(kind) = kind {
            track["kind"] = json!(kind);
        }
        track
    }

    fn translated_url(tracks: &[Value]) -> String {
        let response = json!({ "captions": { "playerCaptionsTracklistRenderer": {
            "captionTracks": tracks,
            "translationLanguages": [{ "languageCode": "ar", "languageName": { "simpleText": "Arabic" } }],
        } } });
        let translated = collect_caption_tracks(&response)
            .into_iter()
            .find(|caption| caption.is_translation)
            .expect("an Arabic translation is offered");
        assert!(translated.url.contains("tlang=ar"));
        translated.url
    }

    #[test]
    fn the_speech_track_is_translated_before_an_authored_one_as_youtubes_apps_do() {
        let url = translated_url(&[
            track("en", None, BASE_URL),
            track("en", Some("asr"), &format!("{BASE_URL}&kind=asr")),
        ]);
        assert!(
            url.contains("kind=asr"),
            "the asr track should be the source: {url}"
        );
        assert!(url.contains("fmt=vtt"));
    }

    #[test]
    fn an_auto_dub_transcript_is_not_the_translation_source() {
        let url = translated_url(&[
            track(
                "de",
                Some("asr"),
                &format!("{BASE_URL}&kind=asr&variant=timing-optimized"),
            ),
            track("en", Some("asr"), &format!("{BASE_URL}&kind=asr")),
        ]);
        assert!(!url.contains("variant=timing-optimized"), "{url}");
    }

    #[test]
    fn an_authored_track_is_the_source_when_only_a_dub_transcript_speaks() {
        let url = translated_url(&[
            track(
                "de",
                Some("asr"),
                &format!("{BASE_URL}&kind=asr&variant=timing-optimized"),
            ),
            track("en", None, &format!("{BASE_URL}&name=authored")),
        ]);
        assert!(url.contains("name=authored"), "{url}");
    }

    #[test]
    fn an_authored_only_source_is_still_asked_for_as_vtt() {
        let url = translated_url(&[track("en", None, BASE_URL)]);
        assert!(url.contains("fmt=vtt"));
        assert!(!url.contains("fmt=srv3"));
    }
}

#[cfg(test)]
mod video_channel_tests {
    use super::*;
    use serde_json::json;

    fn owner(id: Option<&str>, name: Option<&str>) -> watch_next::WatchOwner {
        watch_next::WatchOwner {
            channel_id: id.map(ToOwned::to_owned),
            name: name.map(ToOwned::to_owned),
            ..Default::default()
        }
    }

    #[test]
    fn the_watch_page_owner_beats_a_hidden_channel_in_the_player_response() {
        let details = json!({ "author": "CamilaCabelloVEVO", "channelId": "UCvevo" });
        let (name, id) = video_channel(&details, &owner(Some("UCreal"), Some("Camila Cabello")));
        assert_eq!(name, "Camila Cabello");
        assert_eq!(id.as_deref(), Some("UCreal"));
    }

    #[test]
    fn a_nameless_owner_keeps_its_id_and_borrows_the_author() {
        let details = json!({ "author": "Camila Cabello", "channelId": "UCvevo" });
        let (name, id) = video_channel(&details, &owner(Some("UCreal"), None));
        assert_eq!(name, "Camila Cabello");
        assert_eq!(id.as_deref(), Some("UCreal"));
    }

    #[test]
    fn the_player_response_stands_in_without_a_watch_page_owner() {
        let details = json!({ "author": "Rick Astley", "channelId": "UCuAXFkgsw1L7xaCfnd5JJOw" });
        let (name, id) = video_channel(&details, &owner(None, None));
        assert_eq!(name, "Rick Astley");
        assert_eq!(id.as_deref(), Some("UCuAXFkgsw1L7xaCfnd5JJOw"));

        let (name, id) = video_channel(&Value::Null, &owner(Some("UCreal"), Some("Real")));
        assert_eq!((name.as_str(), id.as_deref()), ("Real", Some("UCreal")));
    }

    #[test]
    fn streaming_pot_is_stamped_on_bare_format_urls() {
        let mut res = json!({
            "streamingData": {
                "formats": [
                    { "itag": 18, "url": "https://rr1.googlevideo.com/videoplayback?expire=1" },
                ],
                "adaptiveFormats": [
                    { "itag": 137, "url": "https://rr2.googlevideo.com/videoplayback?expire=1&n=abc" },
                    { "itag": 140, "url": "https://rr3.googlevideo.com/videoplayback?expire=1&pot=old" },
                    { "itag": 251, "signatureCipher": "s=xyz&url=https%3A%2F%2Frr4.googlevideo.com%2Fx" },
                ],
            },
        });
        assert_eq!(stamp_pot_on_formats(&mut res, "tok-en_123"), 2);
        let formats = res["streamingData"]["formats"].as_array().unwrap();
        assert_eq!(
            formats[0]["url"].as_str().unwrap(),
            "https://rr1.googlevideo.com/videoplayback?expire=1&pot=tok-en_123"
        );
        let adaptive = res["streamingData"]["adaptiveFormats"].as_array().unwrap();
        assert!(
            adaptive[0]["url"]
                .as_str()
                .unwrap()
                .ends_with("&pot=tok-en_123"),
            "{}",
            adaptive[0]["url"]
        );
        // A URL that already carries a pot is left alone, and a ciphered
        // format (no plain url) is untouched.
        assert!(
            adaptive[1]["url"].as_str().unwrap().ends_with("pot=old"),
            "{}",
            adaptive[1]["url"]
        );
        assert!(adaptive[2].get("url").is_none());
    }

    #[test]
    fn streaming_pot_stamping_is_a_noop_without_streaming_data() {
        let mut res = json!({ "playabilityStatus": { "status": "OK" } });
        assert_eq!(stamp_pot_on_formats(&mut res, "token"), 0);
    }

    #[test]
    fn pot_param_detection_matches_android_regex() {
        assert!(has_pot_param("https://x/?pot=abc"));
        assert!(has_pot_param("https://x/?expire=1&pot=abc"));
        assert!(!has_pot_param("https://x/?expire=1"));
        assert!(!has_pot_param("https://x/?potless=1"));
    }

    #[test]
    fn pot_is_appended_after_the_query_without_reparsing() {
        assert_eq!(
            append_pot_param(
                "https://rr1.googlevideo.com/videoplayback?expire=1&n=abc",
                "a-b_c.1~2"
            ),
            "https://rr1.googlevideo.com/videoplayback?expire=1&n=abc&pot=a-b_c.1~2"
        );
        assert_eq!(
            append_pot_param("https://rr1.googlevideo.com/videoplayback", "tok"),
            "https://rr1.googlevideo.com/videoplayback?pot=tok"
        );
    }

    #[test]
    fn pot_path_segment_goes_at_the_end_of_the_manifest_path() {
        assert_eq!(
            insert_pot_path_segment(
                "https://rr1.googlevideo.com/videoplayback/manifest.mpd?expire=1&x=2",
                "tok-en_123"
            ),
            "https://rr1.googlevideo.com/videoplayback/manifest.mpd/pot/tok-en_123?expire=1&x=2"
        );
        assert_eq!(
            insert_pot_path_segment(
                "https://rr1.googlevideo.com/videoplayback/manifest.mpd",
                "tok"
            ),
            "https://rr1.googlevideo.com/videoplayback/manifest.mpd/pot/tok"
        );
        // An empty token, or a URL that already carries a segment, is left alone.
        let bare = "https://rr1.googlevideo.com/videoplayback/manifest.mpd?expire=1";
        assert_eq!(insert_pot_path_segment(bare, ""), bare);
        let stamped = "https://rr1.googlevideo.com/x/pot/old?expire=1";
        assert_eq!(insert_pot_path_segment(stamped, "new"), stamped);
    }
}

#[cfg(test)]
mod ladder_reorder_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hdr_is_the_pq_or_hlg_transfer_only() {
        // HDR10: BT.2020 primaries, SMPTE ST 2084 (PQ) transfer.
        assert!(is_hdr_format(&json!({ "colorInfo": {
            "primaries": "COLOR_PRIMARIES_BT2020",
            "transferCharacteristics": "COLOR_TRANSFER_CHARACTERISTICS_SMPTE_ST_2084",
            "matrixCoefficients": "COLOR_MATRIX_COEFFICIENTS_BT2020_NCL"
        } })));
        // HLG: ARIB STD B67 transfer.
        assert!(is_hdr_format(&json!({ "colorInfo": {
            "primaries": "COLOR_PRIMARIES_BT2020",
            "transferCharacteristics": "COLOR_TRANSFER_CHARACTERISTICS_ARIB_STD_B67",
            "matrixCoefficients": "COLOR_MATRIX_COEFFICIENTS_BT2020_NCL"
        } })));
        // SDR: BT.709 transfer is never HDR, even with BT.2020 primaries.
        assert!(!is_hdr_format(&json!({ "colorInfo": {
            "primaries": "COLOR_PRIMARIES_BT709",
            "transferCharacteristics": "COLOR_TRANSFER_CHARACTERISTICS_BT709",
            "matrixCoefficients": "COLOR_MATRIX_COEFFICIENTS_BT709"
        } })));
        // No color info at all is not HDR: never guess from the title.
        assert!(!is_hdr_format(&json!({ "itag": 137 })));
    }

    #[test]
    fn kids_runs_once_the_fast_clients_are_done() {
        let remaining = [&clients::MWEB, &clients::WEB, &clients::TV_TIZEN];
        assert!(kids_step_due(&remaining, |_| false, true));
    }

    #[test]
    fn kids_waits_while_a_fast_client_is_still_open() {
        let remaining = [&clients::IOS_PRODUCER, &clients::MWEB, &clients::WEB];
        assert!(!kids_step_due(&remaining, |_| false, true));
        // A gated fast client does not hold Kids up.
        assert!(kids_step_due(
            &[&clients::VISIONOS, &clients::MWEB],
            |name| name == "VISIONOS",
            true
        ));
    }

    #[test]
    fn kids_stays_out_when_demoted_or_off_the_full_ladder() {
        let remaining = [&clients::MWEB, &clients::WEB];
        assert!(!kids_step_due(
            &remaining,
            |name| name == "ANDROID_KIDS",
            true
        ));
        assert!(!kids_step_due(&remaining, |_| false, false));
    }

    #[test]
    fn a_reroll_needs_every_refusal_to_be_a_wall() {
        assert!(earns_reroll(3, 3));
        assert!(!earns_reroll(3, 2));
        assert!(!earns_reroll(0, 0));
    }

    #[test]
    fn a_web_client_without_a_token_is_never_asked() {
        assert!(!may_attempt(&clients::WEB, None));
        assert!(!may_attempt(&clients::MWEB, Some("")));
        assert!(may_attempt(&clients::WEB, Some("token")));
        assert!(may_attempt(&clients::VISIONOS, None));
        assert!(may_attempt(&clients::ANDROID_KIDS, None));
    }

    #[test]
    fn an_answer_for_another_video_is_not_a_win() {
        let asked = "dQw4w9WgXcQ";
        let same = json!({ "videoDetails": { "videoId": asked } });
        assert!(answers_requested_video(&same, asked));
        let swapped = json!({ "videoDetails": { "videoId": "other_video" } });
        assert!(!answers_requested_video(&swapped, asked));
        let silent = json!({ "videoDetails": {} });
        assert!(answers_requested_video(&silent, asked));
        assert!(answers_requested_video(&Value::Null, asked));
    }
}

#[cfg(test)]
mod lite_ladder_tests {
    use super::*;

    fn variant(
        id: &str,
        width: u64,
        height: u64,
        fps: u64,
        bitrate: u64,
        mime: &str,
        hdr: bool,
    ) -> StreamVariant {
        StreamVariant {
            id: id.to_string(),
            local_url: format!("http://127.0.0.1/stream/{id}"),
            quality_label: format!("{}p", width.min(height)),
            mime_type: Some(mime.to_string()),
            width: Some(width),
            height: Some(height),
            fps: Some(fps),
            is_hdr: hdr,
            bitrate: Some(bitrate),
            content_length: None,
            is_default: false,
            is_playable: true,
            has_audio: false,
            is_video_only: true,
            delivery_method: "adaptive".to_string(),
            init_range_start: Some(0),
            init_range_end: Some(700),
            index_range_start: Some(701),
            index_range_end: Some(1200),
            approx_duration_ms: Some(300_000),
        }
    }

    #[test]
    fn one_variant_per_rung_lightest_in_the_preferred_family() {
        let ladder = lite_video_ladder(vec![
            variant(
                "137",
                1920,
                1080,
                30,
                4_000_000,
                "video/mp4; codecs=\"avc1.640028\"",
                false,
            ),
            variant(
                "248",
                1920,
                1080,
                30,
                2_500_000,
                "video/webm; codecs=\"vp09.00.40.08\"",
                false,
            ),
            variant(
                "399",
                1920,
                1080,
                30,
                1_800_000,
                "video/mp4; codecs=\"av01.0.08M.08\"",
                false,
            ),
            // The 60 fps AV1 twin is heavier; no frame-rate priority.
            variant(
                "400",
                1920,
                1080,
                60,
                3_000_000,
                "video/mp4; codecs=\"av01.0.08M.08\"",
                false,
            ),
            variant(
                "136",
                1280,
                720,
                30,
                2_000_000,
                "video/mp4; codecs=\"avc1.4d401f\"",
                false,
            ),
        ]);
        let ids: Vec<&str> = ladder.iter().map(|v| v.id.as_str()).collect();
        assert_eq!(ids, ["399", "136"]);
    }

    #[test]
    fn portrait_rungs_key_on_the_smaller_dimension() {
        let ladder = lite_video_ladder(vec![
            variant(
                "portrait",
                1080,
                1920,
                30,
                2_000_000,
                "video/mp4; codecs=\"av01.0.08M.08\"",
                false,
            ),
            variant(
                "landscape",
                1920,
                1080,
                30,
                4_000_000,
                "video/mp4; codecs=\"avc1.640028\"",
                false,
            ),
        ]);
        assert_eq!(ladder.len(), 1);
        assert_eq!(ladder[0].id, "portrait");
    }

    #[test]
    fn hdr_drops_only_where_an_sdr_sibling_exists() {
        let ladder = lite_video_ladder(vec![
            variant(
                "hdr1080",
                1920,
                1080,
                30,
                1_000_000,
                "video/mp4; codecs=\"av01.0.09M.10\"",
                true,
            ),
            variant(
                "sdr1080",
                1920,
                1080,
                30,
                1_800_000,
                "video/mp4; codecs=\"av01.0.08M.08\"",
                false,
            ),
            variant(
                "hdr2160",
                3840,
                2160,
                30,
                8_000_000,
                "video/mp4; codecs=\"av01.0.13M.10\"",
                true,
            ),
        ]);
        let ids: Vec<&str> = ladder.iter().map(|v| v.id.as_str()).collect();
        assert_eq!(ids, ["hdr2160", "sdr1080"]);
    }

    #[test]
    fn a_playable_rung_beats_a_ciphered_one() {
        let mut ciphered = variant(
            "ciphered",
            1920,
            1080,
            30,
            1_000_000,
            "video/mp4; codecs=\"av01.0.08M.08\"",
            false,
        );
        ciphered.is_playable = false;
        ciphered.local_url.clear();
        let ladder = lite_video_ladder(vec![
            ciphered,
            variant(
                "137",
                1920,
                1080,
                30,
                4_000_000,
                "video/mp4; codecs=\"avc1.640028\"",
                false,
            ),
        ]);
        assert_eq!(ladder[0].id, "137");
    }
}
