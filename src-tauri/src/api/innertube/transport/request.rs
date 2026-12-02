//! Pure request building: URL, headers and body context for one call.

use serde_json::Value;

use crate::api::innertube::core::clients::YouTubeClient;
use crate::auth::sapisid::AuthHeaders;

/// Which `InnerTube` origin a request goes to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Host {
    /// `www.youtube.com`, for video metadata and every player request.
    Www,
    /// `music.youtube.com`, for music metadata.
    Music,
}

impl Host {
    #[must_use]
    pub const fn origin(self) -> &'static str {
        match self {
            Self::Www => "https://www.youtube.com",
            Self::Music => "https://music.youtube.com",
        }
    }

    #[must_use]
    pub const fn referer(self) -> &'static str {
        match self {
            Self::Www => "https://www.youtube.com/",
            Self::Music => "https://music.youtube.com/",
        }
    }
}

/// One request: where it goes and who it claims to be.
#[derive(Clone, Copy, Debug)]
pub struct RequestSpec<'a> {
    pub host: Host,
    pub endpoint: &'a str,
    pub client: &'a YouTubeClient,
    /// Overrides the host's referer, as the youtu.be retry does.
    pub referer: Option<&'a str>,
    /// Appended to the URL, such as the music search's `&ctoken=…`.
    pub extra_query: Option<&'a str>,
    /// Extra headers for this one call, such as the comment create's
    /// `X-Goog-AuthUser` retry. Empty for every other call.
    pub extra_headers: &'a [(&'static str, &'static str)],
}

impl RequestSpec<'_> {
    #[must_use]
    pub fn url(&self) -> String {
        format!(
            "{}/youtubei/v1/{}?prettyPrint=false{}",
            self.host.origin(),
            self.endpoint,
            self.extra_query.unwrap_or_default()
        )
    }

    /// Every header the request carries. The visitor header mirrors the body's
    /// `context.client.visitorData`, so the two can never disagree.
    /// When `auth` is present the request is signed in: the session cookies
    /// replace the anonymous `SOCS=CAE=` cookie (a request carries one
    /// `Cookie` header) and `Authorization: SAPISIDHASH …` is added. The
    /// headers are computed fresh per call, so sign-in/out takes effect on
    /// the very next request.
    #[must_use]
    pub fn headers(
        &self,
        visitor: Option<&str>,
        auth: Option<&AuthHeaders>,
    ) -> Vec<(&'static str, String)> {
        let origin = self.host.origin();
        let mut headers = vec![
            ("User-Agent", self.client.user_agent.to_string()),
            ("X-YouTube-Client-Name", self.client.client_id.to_string()),
            (
                "X-YouTube-Client-Version",
                self.client.effective_version().to_string(),
            ),
            ("X-Goog-Api-Format-Version", "1".to_string()),
            ("Origin", origin.to_string()),
            ("X-Origin", origin.to_string()),
            (
                "Referer",
                self.referer.unwrap_or(self.host.referer()).to_string(),
            ),
            ("Cookie", "SOCS=CAE=".to_string()),
        ];
        if let Some(visitor) = visitor.filter(|value| !value.is_empty()) {
            headers.push(("X-Goog-Visitor-Id", visitor.to_string()));
        }
        if let Some(auth) = auth {
            if let Some((_, cookie)) = headers.iter_mut().find(|(name, _)| *name == "Cookie") {
                *cookie = auth.cookie.clone();
            }
            headers.push(("Authorization", auth.authorization.clone()));
        }
        for (name, value) in self.extra_headers {
            headers.push((name, (*value).to_string()));
        }
        headers
    }

    /// Whether a failed attempt of this request may be repeated. Player and
    /// visitor requests have their own budgets in the ladder that sends them.
    #[must_use]
    pub fn is_retryable(&self) -> bool {
        !matches!(self.endpoint, "player" | "visitor_id")
    }
}

/// The visitor identity a body's context carries.
#[must_use]
pub fn body_visitor(payload: &Value) -> Option<&str> {
    payload["context"]["client"]["visitorData"]
        .as_str()
        .filter(|value| !value.is_empty())
}

/// Give `payload` this client's context in `language` and `country`, carrying
/// `visitor`, unless the caller built its own. Returns whether the context was added here.
pub fn ensure_context(
    payload: &mut Value,
    client: &YouTubeClient,
    visitor: Option<&str>,
    language: &str,
    country: &str,
) -> bool {
    let Some(object) = payload.as_object_mut() else {
        return false;
    };
    if object.contains_key("context") {
        return false;
    }
    object.insert(
        "context".to_string(),
        client.context_in(visitor, Some(country), language),
    );
    true
}

/// The same body without its visitor identity.
pub fn strip_visitor(payload: &mut Value) {
    if let Some(client) = payload["context"]["client"].as_object_mut() {
        client.remove("visitorData");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::innertube::core::clients::{MWEB, VISIONOS, WEB, WEB_REMIX};
    use serde_json::json;

    fn header<'a>(headers: &'a [(&'static str, String)], name: &str) -> Option<&'a str> {
        headers
            .iter()
            .find(|(key, _)| *key == name)
            .map(|(_, value)| value.as_str())
    }

    #[test]
    fn www_and_music_requests_share_one_header_set() {
        for (host, client) in [(Host::Www, &VISIONOS), (Host::Music, &WEB_REMIX)] {
            let spec = RequestSpec {
                host,
                endpoint: "browse",
                client,
                referer: None,
                extra_query: None,
                extra_headers: &[],
            };
            let headers = spec.headers(Some("visitor-1"), None);
            assert_eq!(header(&headers, "User-Agent"), Some(client.user_agent));
            assert_eq!(
                header(&headers, "X-YouTube-Client-Name"),
                Some(client.client_id)
            );
            assert_eq!(
                header(&headers, "X-YouTube-Client-Version"),
                Some(client.version)
            );
            assert_eq!(header(&headers, "X-Goog-Api-Format-Version"), Some("1"));
            assert_eq!(header(&headers, "X-Origin"), Some(host.origin()));
            assert_eq!(header(&headers, "Referer"), Some(host.referer()));
            assert_eq!(header(&headers, "X-Goog-Visitor-Id"), Some("visitor-1"));
        }
    }

    #[test]
    fn the_version_header_matches_the_context_version() {
        // The header must name the build the context names, including once
        // the live WEB version has refreshed past the frozen one.
        for client in [&WEB, &VISIONOS, &WEB_REMIX] {
            let spec = RequestSpec {
                host: Host::Www,
                endpoint: "player",
                client,
                referer: None,
                extra_query: None,
                extra_headers: &[],
            };
            assert_eq!(
                header(&spec.headers(None, None), "X-YouTube-Client-Version"),
                Some(client.effective_version())
            );
            assert_eq!(
                client.context(None, None)["client"]["clientVersion"].as_str(),
                Some(client.effective_version())
            );
        }
    }

    #[test]
    fn no_visitor_header_without_a_visitor() {
        let spec = RequestSpec {
            host: Host::Www,
            endpoint: "visitor_id",
            client: &WEB,
            referer: Some("https://youtu.be/abc"),
            extra_query: None,
            extra_headers: &[],
        };
        let headers = spec.headers(None, None);
        assert!(header(&headers, "X-Goog-Visitor-Id").is_none());
        assert_eq!(header(&headers, "Referer"), Some("https://youtu.be/abc"));
        assert!(!spec.is_retryable());
    }

    #[test]
    fn url_carries_the_endpoint_and_extra_query() {
        let spec = RequestSpec {
            host: Host::Music,
            endpoint: "search",
            client: &WEB_REMIX,
            referer: None,
            extra_query: Some("&ctoken=abc"),
            extra_headers: &[],
        };
        assert_eq!(
            spec.url(),
            "https://music.youtube.com/youtubei/v1/search?prettyPrint=false&ctoken=abc"
        );
    }

    #[test]
    fn context_is_added_only_when_missing() {
        let mut body = json!({ "browseId": "FEwhat_to_watch" });
        assert!(ensure_context(&mut body, &WEB, Some("v1"), "en", "DE"));
        assert_eq!(body["context"]["client"]["gl"], "DE");
        assert_eq!(body_visitor(&body), Some("v1"));
        assert_eq!(body["context"]["client"]["platform"], "DESKTOP");

        let mut own = json!({ "context": { "client": { "clientName": "X" } } });
        assert!(!ensure_context(&mut own, &WEB, Some("v1"), "en", "DE"));
        assert_eq!(body_visitor(&own), None);

        strip_visitor(&mut body);
        assert_eq!(body_visitor(&body), None);
    }

    #[test]
    fn only_mweb_repeats_its_user_agent_in_the_context() {
        assert_eq!(
            MWEB.context(None, None)["client"]["userAgent"],
            MWEB.user_agent
        );
        assert!(WEB.context(None, None)["client"].get("userAgent").is_none());
        assert!(
            VISIONOS.context(None, None)["client"]
                .get("platform")
                .is_none()
        );
    }

    #[test]
    fn signed_in_request_replaces_the_consent_cookie_and_adds_auth() {
        let spec = RequestSpec {
            host: Host::Www,
            endpoint: "browse",
            client: &WEB,
            referer: None,
            extra_query: None,
            extra_headers: &[],
        };
        let auth = crate::auth::sapisid::AuthHeaders {
            authorization: "SAPISIDHASH 1000_deadbeef".to_string(),
            cookie: "SAPISID=abc; SID=def".to_string(),
        };
        let headers = spec.headers(Some("visitor-1"), Some(&auth));
        // One Cookie header, carrying the session — not SOCS=CAE=.
        assert_eq!(
            headers.iter().filter(|(name, _)| *name == "Cookie").count(),
            1
        );
        assert_eq!(header(&headers, "Cookie"), Some("SAPISID=abc; SID=def"));
        assert_eq!(
            header(&headers, "Authorization"),
            Some("SAPISIDHASH 1000_deadbeef")
        );
        assert_eq!(header(&headers, "X-Goog-Visitor-Id"), Some("visitor-1"));
    }

    #[test]
    fn anonymous_request_keeps_the_consent_cookie_and_no_auth() {
        let spec = RequestSpec {
            host: Host::Www,
            endpoint: "browse",
            client: &WEB,
            referer: None,
            extra_query: None,
            extra_headers: &[],
        };
        let headers = spec.headers(None, None);
        assert_eq!(header(&headers, "Cookie"), Some("SOCS=CAE="));
        assert!(header(&headers, "Authorization").is_none());
    }

    #[test]
    fn extra_headers_ride_alongside_auth() {
        // The comment create's delegated-channel retry carries
        // X-Goog-AuthUser; nothing else sends extra headers.
        let spec = RequestSpec {
            host: Host::Www,
            endpoint: "comment/create_comment",
            client: &WEB,
            referer: None,
            extra_query: None,
            extra_headers: &[("X-Goog-AuthUser", "0")],
        };
        let auth = crate::auth::sapisid::AuthHeaders {
            authorization: "SAPISIDHASH 1000_deadbeef".to_string(),
            cookie: "SAPISID=abc; SID=def".to_string(),
        };
        let headers = spec.headers(None, Some(&auth));
        assert_eq!(header(&headers, "X-Goog-AuthUser"), Some("0"));
        assert_eq!(
            header(&headers, "Authorization"),
            Some("SAPISIDHASH 1000_deadbeef")
        );
    }
}
