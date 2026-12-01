//! The signed-in account's notifications inbox (`FEnotifications`): the
//! replies and likes to the user's own comments, on videos and on community
//! posts.
//!
//! The endpoint is unverified — no shipped code has ever fetched it — so
//! this walks the whole tree for `notificationRenderer` objects instead of
//! modelling one page shape, and drops anything it cannot fully describe
//! rather than inventing a notification. The census line in the log is the
//! record of the real response shape for the next report.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tracing::info;

use crate::api::innertube::InnertubeClient;
use crate::api::innertube::core::clients;
use crate::api::innertube::extractors::server_feed::FE_NOTIFICATIONS;
use crate::api::innertube::json::text::text_of;
use crate::api::innertube::json::thumbnail::normalize_youtube_image_url;
use crate::errors::{AppError, AppResult};

/// What someone did to the signed-in user's comment, as the inbox reports it.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum CommentInteractionKind {
    VideoReply,
    VideoLike,
    PostReply,
    PostLike,
}

impl CommentInteractionKind {
    /// The wire name, also the dedupe key's kind segment.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::VideoReply => "VIDEO_REPLY",
            Self::VideoLike => "VIDEO_LIKE",
            Self::PostReply => "POST_REPLY",
            Self::PostLike => "POST_LIKE",
        }
    }
}

/// One parsed notification about the user's own comment. Only items the
/// parser can fully describe — actor, action and target — ever reach here;
/// anything else is dropped and counted, never guessed at.
/// `notification_id` is the stable dedupe key: the server's own id when the
/// item carries one, otherwise a composite of the fields that identify it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommentInteractionItem {
    pub notification_id: String,
    pub kind: CommentInteractionKind,
    pub actor_name: String,
    /// The feed's own short message, e.g. "Alice replied to your comment on \"My video\"".
    pub message: String,
    pub target_video_id: Option<String>,
    pub target_post_id: Option<String>,
    pub target_comment_id: Option<String>,
    /// The quoted video/post title inside the message, when the message carries one.
    pub target_title: Option<String>,
    pub actor_avatar_url: Option<String>,
    /// Relative send time as the feed words it ("2 hours ago"); parsed by the check, not here.
    pub sent_text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationsInboxPage {
    pub items: Vec<CommentInteractionItem>,
    pub continuation: Option<String>,
    /// Notification renderers found in the response, parsed or not.
    pub renderer_count: usize,
    pub parsed_count: usize,
    pub dropped_count: usize,
    /// The feed's own unseen count, when it reports one; only logged, never trusted for dedupe.
    pub reported_unseen_count: Option<i64>,
}

#[derive(Default)]
struct InboxAccumulator {
    renderers: Vec<Value>,
    continuation: Option<String>,
    reported_unseen_count: Option<i64>,
}

/// Walk a browse response whole, collecting every `notificationRenderer`,
/// the page continuation and the feed's own unseen count.
fn walk(node: &Value, acc: &mut InboxAccumulator) {
    match node {
        Value::Array(items) => {
            for item in items {
                walk(item, acc);
            }
        }
        Value::Object(map) => {
            if let Some(renderer) = map.get("notificationRenderer") {
                acc.renderers.push(renderer.clone());
            }
            if acc.continuation.is_none()
                && let Some(token) = map
                    .get("continuationItemRenderer")
                    .and_then(|renderer| {
                        renderer["continuationEndpoint"]["continuationCommand"]["token"].as_str()
                    })
                    .filter(|token| !token.is_empty())
            {
                acc.continuation = Some(token.to_string());
            }
            if acc.reported_unseen_count.is_none() {
                for key in ["unseenCount", "notificationCount"] {
                    if let Some(count) = map
                        .get(key)
                        .and_then(|value| {
                            value
                                .as_i64()
                                .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
                        })
                    {
                        acc.reported_unseen_count = Some(count);
                        break;
                    }
                }
            }
            for value in map.values() {
                walk(value, acc);
            }
        }
        _ => {}
    }
}

/// Reads a `FEnotifications` browse response into a [`NotificationsInboxPage`].
#[must_use]
pub fn parse_notifications_inbox_page(response: &Value) -> NotificationsInboxPage {
    let mut acc = InboxAccumulator::default();
    walk(response, &mut acc);
    let mut items = Vec::new();
    let mut dropped = 0;
    for renderer in &acc.renderers {
        match parse_notification_renderer(renderer) {
            Some(item) => items.push(item),
            None => dropped += 1,
        }
    }
    info!(
        renderers = acc.renderers.len(),
        parsed = items.len(),
        dropped,
        unseen = acc.reported_unseen_count.unwrap_or(-1),
        has_continuation = acc.continuation.is_some(),
        "notifications inbox page parsed"
    );
    let parsed_count = items.len();
    NotificationsInboxPage {
        items,
        continuation: acc.continuation,
        renderer_count: acc.renderers.len(),
        parsed_count,
        dropped_count: dropped,
        reported_unseen_count: acc.reported_unseen_count,
    }
}

/// One `notificationRenderer`, fully described — or `None` when any of
/// actor, action or target is missing.
fn parse_notification_renderer(renderer: &Value) -> Option<CommentInteractionItem> {
    let message = text_of(&renderer["shortMessage"])?
        .trim()
        .to_string();
    if message.is_empty() {
        return None;
    }
    let actor_name = extract_actor(&message, renderer)?;
    let lower = message.to_lowercase();
    let is_reply = lower.contains("replied");
    let is_like = lower.contains("liked");
    if !is_reply && !is_like {
        return None;
    }

    let endpoint = &renderer["navigationEndpoint"];
    let watch_endpoint = &endpoint["watchEndpoint"];
    let browse_endpoint = &endpoint["browseEndpoint"];
    let url = endpoint["commandMetadata"]["webCommandMetadata"]["url"].as_str();
    let target_video_id = watch_endpoint["videoId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(ToOwned::to_owned)
        .or_else(|| url.and_then(|url| extract_query_param(url, "v")));
    let target_post_id = url
        .and_then(extract_post_id_from_url)
        .or_else(|| {
            let browse_id = browse_endpoint["browseId"].as_str();
            let params = browse_endpoint["params"].as_str()?;
            (browse_id == Some("FEpost_detail") && params.starts_with("Ug"))
                .then(|| params.to_string())
        });
    if target_video_id
        .as_deref()
        .is_none_or(str::is_empty)
        && target_post_id.as_deref().is_none_or(str::is_empty)
    {
        return None;
    }
    let kind = match (
        target_post_id.as_deref().is_some_and(|id| !id.is_empty()),
        is_reply,
    ) {
        (true, true) => CommentInteractionKind::PostReply,
        (true, false) => CommentInteractionKind::PostLike,
        (false, true) => CommentInteractionKind::VideoReply,
        (false, false) => CommentInteractionKind::VideoLike,
    };
    let target_comment_id = url
        .and_then(|url| extract_query_param(url, "lc"))
        .or_else(|| find_key_string(renderer, "commentId"));
    let sent_text = text_of(&renderer["sentTimeText"])
        .map(|text| text.trim().to_string())
        .filter(|text| !text.is_empty());
    let actor_avatar_url = renderer["icon"]["thumbnails"]
        .as_array()
        .and_then(|thumbnails| thumbnails.last())
        .and_then(|thumbnail| thumbnail["url"].as_str())
        .map(normalize_youtube_image_url);
    let notification_id = renderer["notificationId"]
        .as_str()
        .filter(|id| !id.trim().is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| {
            let target = target_video_id
                .clone()
                .or_else(|| target_post_id.clone())
                .unwrap_or_default();
            let composite = format!(
                "{target}:{}:{actor_name}:{}",
                kind.as_str(),
                sent_text.clone().unwrap_or_default()
            );
            format!("fallback:{composite}:{}", fnv1a_hex(&composite))
        });
    Some(CommentInteractionItem {
        notification_id,
        kind,
        actor_name,
        message: message.clone(),
        target_video_id: target_video_id.filter(|id| !id.is_empty()),
        target_post_id: target_post_id.filter(|id| !id.is_empty()),
        target_comment_id: target_comment_id.filter(|id| !id.is_empty()),
        target_title: extract_quoted_title(&message),
        actor_avatar_url,
        sent_text,
    })
}

/// The actor is the first run of the short message ("Alice replied to your
/// comment…"). A plain-text message has no runs, so the name is read off the
/// English lead-in instead; anything else has no identifiable actor and is
/// dropped by the caller.
fn extract_actor(message: &str, renderer: &Value) -> Option<String> {
    if let Some(runs) = renderer["shortMessage"]["runs"].as_array()
        && runs.len() >= 2
        && let Some(first) = runs
            .first()
            .and_then(|run| run["text"].as_str())
            .map(str::trim)
            .filter(|text| !text.is_empty())
    {
        return Some(first.to_string());
    }
    [" replied to", " liked", " also replied"]
        .iter()
        .find_map(|marker| {
            let before = message.split(marker).next()?;
            let trimmed = before.trim();
            (!trimmed.is_empty() && trimmed != message).then(|| trimmed.to_string())
        })
}

/// The quoted video/post title inside the message, when the message carries one.
fn extract_quoted_title(message: &str) -> Option<String> {
    let rest = message.split_once('"')?.1;
    let title = rest.split_once('"')?.0;
    (!title.trim().is_empty()).then(|| title.to_string())
}

/// One query value out of a webCommandMetadata url ("/watch?v=…&lc=…" or "/post/…?lc=…").
fn extract_query_param(url: &str, name: &str) -> Option<String> {
    let query = url.split_once('?')?.1;
    query.split('&').find_map(|pair| {
        let (key, value) = pair.split_once('=')?;
        (key == name)
            .then(|| percent_decode(value))
            .filter(|decoded| !decoded.is_empty())
    })
}

/// The post id out of a "/post/<id>" url path.
fn extract_post_id_from_url(url: &str) -> Option<String> {
    let rest = url.split("/post/").nth(1)?;
    let id = rest.split(['/', '?', '#']).next()?;
    (!id.is_empty()).then(|| id.to_string())
}

/// The first string stored under `key` anywhere inside this element, depth-first.
fn find_key_string(node: &Value, key: &str) -> Option<String> {
    match node {
        Value::Object(map) => {
            if let Some(value) = map
                .get(key)
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
            {
                return Some(value.to_string());
            }
            map.values().find_map(|value| find_key_string(value, key))
        }
        Value::Array(items) => items
            .iter()
            .find_map(|value| find_key_string(value, key)),
        _ => None,
    }
}

/// A query value with `%XX` escapes and `+` spaces decoded.
fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' if index + 2 < bytes.len() => {
                match std::str::from_utf8(&bytes[index + 1..index + 3])
                    .ok()
                    .and_then(|hex| u8::from_str_radix(hex, 16).ok())
                {
                    Some(byte) => {
                        out.push(byte);
                        index += 3;
                    }
                    None => {
                        out.push(bytes[index]);
                        index += 1;
                    }
                }
            }
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A stable 64-bit FNV-1a hash, hex-encoded: the fallback dedupe id must
/// survive Rust upgrades, so no hasher whose algorithm may change is used.
fn fnv1a_hex(input: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in input.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// The first post renderer in the response: `backstagePostRenderer` or
/// `postRenderer`, wherever the page nests it.
fn find_post_renderer(node: &Value) -> Option<&Value> {
    match node {
        Value::Array(items) => items.iter().find_map(find_post_renderer),
        Value::Object(map) => {
            if let Some(renderer) = map
                .get("backstagePostRenderer")
                .or_else(|| map.get("postRenderer"))
            {
                return Some(renderer);
            }
            map.values().find_map(find_post_renderer)
        }
        _ => None,
    }
}

/// The first `browseEndpoint.browseId` starting with `UC` inside `node`,
/// depth-first: the post author's channel link when the renderer carries no
/// `authorChannelId` of its own.
fn find_uc_browse_id(node: &Value) -> Option<String> {
    match node {
        Value::Array(items) => items.iter().find_map(find_uc_browse_id),
        Value::Object(map) => {
            if let Some(id) = map
                .get("browseEndpoint")
                .and_then(|endpoint| endpoint["browseId"].as_str())
                .filter(|id| id.starts_with("UC"))
            {
                return Some(id.to_string());
            }
            map.values().find_map(find_uc_browse_id)
        }
        _ => None,
    }
}

/// The author channel of a `FEpost_detail` response: the post renderer
/// carries the author as a channel link (authorText run) or an
/// `authorChannelId`; the first UC id found inside the post renderer is the
/// post's owner.
#[must_use]
pub fn find_post_author_channel_id(response: &Value) -> Option<String> {
    let renderer = find_post_renderer(response)?;
    if let Some(channel_id) = renderer["authorChannelId"]
        .as_str()
        .filter(|id| id.starts_with("UC"))
    {
        return Some(channel_id.to_string());
    }
    find_uc_browse_id(renderer)
}

impl InnertubeClient {
    /// Whether the account session exists: the notifications inbox is the
    /// account's own, and a guest browse of it answers with the anonymous page.
    #[must_use]
    pub fn is_signed_in(&self) -> bool {
        self.auth
            .as_ref()
            .is_some_and(|session| session.is_signed_in())
    }

    /// One page of the account's notifications inbox (`FEnotifications`),
    /// newest first as the server lists it. Signed in only.
    pub async fn browse_notifications(&self) -> AppResult<NotificationsInboxPage> {
        self.require_signed_in()?;
        let mut payload = json!({ "browseId": FE_NOTIFICATIONS });
        let response = self
            .post_innertube("browse", &clients::WEB, &mut payload)
            .await?;
        Ok(parse_notifications_inbox_page(&response))
    }

    /// The author channel of a community post, from its `FEpost_detail`
    /// page: `None` when the page carries no identifiable author.
    pub async fn post_author_channel_id(&self, post_id: &str) -> AppResult<Option<String>> {
        let post_id = post_id.trim();
        if post_id.is_empty() {
            return Err(AppError::Validation("Post ID cannot be empty".into()));
        }
        let mut payload = json!({
            "browseId": "FEpost_detail",
            "canonicalBaseUrl": format!("/post/{post_id}"),
        });
        let response = self
            .post_innertube("browse", &clients::WEB, &mut payload)
            .await?;
        Ok(find_post_author_channel_id(&response))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn video_reply_renderer() -> Value {
        json!({
            "notificationRenderer": {
                "notificationId": "srv-1",
                "shortMessage": { "runs": [
                    { "text": "Alice" },
                    { "text": " replied to your comment on " },
                    { "text": "\"My video\"" }
                ] },
                "sentTimeText": { "simpleText": "2 hours ago" },
                "navigationEndpoint": {
                    "watchEndpoint": { "videoId": "abc123" },
                    "commandMetadata": { "webCommandMetadata": { "url": "/watch?v=abc123&lc=UgyAAA" } }
                },
                "icon": { "thumbnails": [ { "url": "https://i.ytimg.com/avatar.jpg" } ] }
            }
        })
    }

    fn post_like_renderer() -> Value {
        json!({
            "notificationRenderer": {
                "shortMessage": { "simpleText": "Bob liked your comment on \"Hello\"" },
                "sentTimeText": { "simpleText": "3 days ago" },
                "navigationEndpoint": {
                    "commandMetadata": { "webCommandMetadata": { "url": "/post/Ugkx999?lc=UgzBBB" } }
                }
            }
        })
    }

    #[test]
    fn a_video_reply_parses_with_actor_action_and_target() {
        let page = parse_notifications_inbox_page(&json!({
            "contents": { "sectionListRenderer": { "contents": [ video_reply_renderer() ] } }
        }));
        assert_eq!(page.renderer_count, 1);
        assert_eq!(page.parsed_count, 1);
        assert_eq!(page.dropped_count, 0);
        let item = &page.items[0];
        assert_eq!(item.notification_id, "srv-1");
        assert_eq!(item.kind, CommentInteractionKind::VideoReply);
        assert_eq!(item.actor_name, "Alice");
        assert_eq!(item.target_video_id.as_deref(), Some("abc123"));
        assert_eq!(item.target_comment_id.as_deref(), Some("UgyAAA"));
        assert_eq!(item.target_title.as_deref(), Some("My video"));
        assert_eq!(item.sent_text.as_deref(), Some("2 hours ago"));
        assert_eq!(
            item.message,
            "Alice replied to your comment on \"My video\""
        );
    }

    #[test]
    fn a_post_like_parses_from_a_plain_text_message_and_post_url() {
        let page = parse_notifications_inbox_page(&json!({
            "contents": [ post_like_renderer() ]
        }));
        assert_eq!(page.parsed_count, 1);
        let item = &page.items[0];
        assert_eq!(item.kind, CommentInteractionKind::PostLike);
        assert_eq!(item.actor_name, "Bob");
        assert_eq!(item.target_post_id.as_deref(), Some("Ugkx999"));
        assert_eq!(item.target_video_id, None);
        assert_eq!(item.target_comment_id.as_deref(), Some("UgzBBB"));
    }

    #[test]
    fn the_census_counts_renderers_parsed_and_dropped() {
        let page = parse_notifications_inbox_page(&json!({
            "contents": [
                video_reply_renderer(),
                post_like_renderer(),
                { "notificationRenderer": {
                    "shortMessage": { "simpleText": "Carol subscribed to you" },
                    "navigationEndpoint": { "commandMetadata": { "webCommandMetadata": { "url": "/channel/UCzzz" } } }
                } },
                { "continuationItemRenderer": {
                    "continuationEndpoint": { "continuationCommand": { "token": "tok-1" } }
                } }
            ],
            "unseenCount": 5
        }));
        assert_eq!(page.renderer_count, 3);
        assert_eq!(page.parsed_count, 2);
        assert_eq!(page.dropped_count, 1);
        assert_eq!(page.continuation.as_deref(), Some("tok-1"));
        assert_eq!(page.reported_unseen_count, Some(5));
    }

    #[test]
    fn a_reply_with_no_target_and_a_message_with_no_actor_are_dropped() {
        let page = parse_notifications_inbox_page(&json!({
            "contents": [
                { "notificationRenderer": {
                    "shortMessage": { "simpleText": "Dave replied to your comment" },
                    "navigationEndpoint": {}
                } },
                { "notificationRenderer": {
                    "shortMessage": { "simpleText": "replied to your comment on \"X\"" },
                    "navigationEndpoint": {
                        "watchEndpoint": { "videoId": "v1" }
                    }
                } }
            ]
        }));
        assert_eq!(page.parsed_count, 0);
        assert_eq!(page.dropped_count, 2);
    }

    #[test]
    fn the_fallback_id_is_stable_and_identifies_the_interaction() {
        let first = parse_notifications_inbox_page(&json!({ "contents": [ post_like_renderer() ] }));
        let second = parse_notifications_inbox_page(&json!({ "contents": [ post_like_renderer() ] }));
        let first_id = &first.items[0].notification_id;
        let second_id = &second.items[0].notification_id;
        assert_eq!(first_id, second_id);
        assert!(first_id.starts_with("fallback:Ugkx999:POST_LIKE:Bob:3 days ago:"));
        let other = parse_notifications_inbox_page(&json!({
            "contents": [{ "notificationRenderer": {
                "shortMessage": { "simpleText": "Eve liked your comment on \"Hello\"" },
                "navigationEndpoint": {
                    "commandMetadata": { "webCommandMetadata": { "url": "/post/Ugkx999?lc=UgzBBB" } }
                }
            } }]
        }));
        assert_ne!(&other.items[0].notification_id, first_id);
    }

    #[test]
    fn reply_and_like_classify_across_video_and_post() {
        let reply_on_post = json!({ "notificationRenderer": {
            "shortMessage": { "simpleText": "Fay replied to your comment" },
            "navigationEndpoint": {
                "browseEndpoint": { "browseId": "FEpost_detail", "params": "Ugkx777" }
            }
        } });
        let page = parse_notifications_inbox_page(&json!({ "contents": [ reply_on_post ] }));
        assert_eq!(page.items[0].kind, CommentInteractionKind::PostReply);
        assert_eq!(page.items[0].target_post_id.as_deref(), Some("Ugkx777"));
    }

    #[test]
    fn the_post_author_comes_from_the_post_renderer_or_its_channel_link() {
        let direct = json!({
            "contents": { "backstagePostRenderer": { "authorChannelId": "UCauthor1" } }
        });
        assert_eq!(
            find_post_author_channel_id(&direct).as_deref(),
            Some("UCauthor1")
        );
        let via_link = json!({
            "contents": { "postRenderer": {
                "authorText": { "runs": [ {
                    "text": "Owner",
                    "navigationEndpoint": { "browseEndpoint": { "browseId": "UCowner2" } }
                } ] }
            } }
        });
        assert_eq!(
            find_post_author_channel_id(&via_link).as_deref(),
            Some("UCowner2")
        );
        assert_eq!(
            find_post_author_channel_id(&json!({ "contents": {} })),
            None
        );
    }
}
