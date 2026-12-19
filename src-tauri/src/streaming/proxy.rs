use futures_util::StreamExt;
use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tracing::{debug, error, info, warn};

use super::sabr::{SabrError, SabrSessionManager, SabrTrack};
use super::swap::{LinkResolver, RefusedStreamSwapper, StreamLink};
use crate::api::innertube::core::clients;

#[derive(Clone)]
pub enum StreamSessionKind {
    Remote { remote_url: String },
    Inline { body: Vec<u8> },
    Local { path: String },
}

#[derive(Clone)]
pub struct StreamSession {
    pub kind: StreamSessionKind,
    pub content_type: String,
    /// When the session was registered, close to when its links were issued.
    pub registered_at: u64,
    pub expires_at: u64,
    pub user_agent: String,
    /// The video a media link belongs to, so a refused link can be swapped for its twin.
    pub video_id: Option<String>,
}

#[derive(Clone)]
struct CachedResponse {
    status_code: u16,
    reason: String,
    content_type: String,
    content_range: Option<String>,
    accept_ranges: String,
    body: Vec<u8>,
    cached_at: u64,
}

/// The proxy's two listeners: one for media and manifests, one for artwork.
/// Both serve the same sessions; they exist only to be separate origins.
pub struct ProxyListeners {
    pub media: std::net::TcpListener,
    pub images: std::net::TcpListener,
}

#[derive(Clone)]
pub struct StreamingManager {
    sessions: Arc<Mutex<HashMap<String, StreamSession>>>,
    response_cache: Arc<Mutex<HashMap<String, Arc<CachedResponse>>>>,
    port: u16,
    image_port: u16,
    sabr: SabrSessionManager,
    swapper: Arc<RefusedStreamSwapper>,
}

const MAX_CACHED_RESPONSE_BYTES: usize = 32 * 1024 * 1024;
const MAX_TOTAL_CACHE_BYTES: usize = 192 * 1024 * 1024;
const CACHE_TTL_SECONDS: u64 = 30 * 60;
const MAX_UPSTREAM_RECOVERIES: u32 = 6;
const MAX_HEADER_BYTES: usize = 32 * 1024;
const LOCAL_FILE_CHUNK_BYTES: usize = 256 * 1024;
const IMAGE_UPSTREAM_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
/// A media edge that has not accepted a connection in this long is treated as
/// dead and swapped, instead of holding a segment for the old ten seconds and
/// then handing the player a 502 to retry against the same host.
const UPSTREAM_CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
/// Large media ranges are fetched upstream in slices of this size. A single
/// 2160p/4320p segment range is paced by the edge well below the link speed,
/// and the player cannot append any of it until the whole segment lands, so
/// a quality pick sat waiting on one throttled range. Fresh slices each get
/// the edge's opening burst; the player still receives one exact segment.
const MEDIA_RANGE_CHUNK_BYTES: u64 = 2 * 1024 * 1024;
// How long a video or audio body may go without a byte before the relay treats
// the connection as dead and resumes from the next byte. Scoped to media: a live
// HLS playlist can legitimately take longer than this on a congested link, and
// failing it stops the live stream.
#[cfg(not(test))]
const MEDIA_STALL_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(8);
#[cfg(test)]
const MEDIA_STALL_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(200);

static IMAGE_FETCH_SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(6);

const CORS_HEADERS: &str = "Access-Control-Allow-Origin: *\r\n\
Access-Control-Allow-Methods: GET, HEAD, OPTIONS\r\n\
Access-Control-Allow-Headers: Range, Content-Type, Origin, Accept\r\n\
Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges\r\n";

// googlevideo validates that the UA fetching a stream matches the client (`c=`)
// that minted the URL; a mismatch (e.g. a web UA on a `c=IOS` URL) is a known
// cause of 403s.
//
// The session UA is the one the winning client actually used, recorded at
// extraction time, so it is authoritative and used whenever it is set. The `c=`
// lookup is the fallback for URLs registered without one (manifest and caption
// proxy routes), and reads the same client registry the request was built from —
// previously these were hand-copied constants that had drifted a version behind.
fn user_agent_for_media_url(url: &str, session_user_agent: &str) -> String {
    if !session_user_agent.is_empty() {
        return session_user_agent.to_string();
    }

    reqwest::Url::parse(url)
        .ok()
        .and_then(|parsed| {
            parsed
                .query_pairs()
                .find(|(key, _)| key == "c")
                .map(|(_, value)| value.into_owned())
        })
        .and_then(|name| clients::by_name(&name))
        .map_or_else(
            || clients::WEB.user_agent.to_string(),
            |client| client.user_agent.to_string(),
        )
}

/// How long a session lives when its URL names no expiry, as a generated manifest
/// or an image does: as long as a googlevideo URL's own six hours.
const UNDATED_SESSION_SECS: u64 = 6 * 3600;

/// A remote session lives as long as its URL does. A fixed hour cut every video
/// still playing an hour after it resolved off mid-stream.
pub(crate) fn remote_session_expiry(remote_url: &str, now: u64) -> u64 {
    crate::api::innertube::core::gate_tracker::url_expiry_secs(remote_url)
        .filter(|expire| *expire > now)
        .unwrap_or(now + UNDATED_SESSION_SECS)
}

/// Media ranges must arrive byte-exact, but manifests and captions are text a
/// live stream refetches every few seconds: a live playlist is about 880 KB as
/// text and 12 KB compressed. The proxy's client never decodes, so the response's
/// `Content-Encoding` is relayed and the webview does. Only gzip is asked for
/// because the webview sees plain http here, where brotli support is uncertain.
fn upstream_accept_encoding(content_type: &str) -> &'static str {
    let content_type = content_type.to_ascii_lowercase();
    if content_type.contains("mpegurl")
        || content_type.contains("dash+xml")
        || content_type.contains("text/vtt")
    {
        "gzip"
    } else {
        "identity"
    }
}

fn session_link_age(session: &StreamSession) -> std::time::Duration {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs());
    std::time::Duration::from_secs(now.saturating_sub(session.registered_at))
}

impl StreamingManager {
    pub fn new() -> (Self, ProxyListeners) {
        let bind =
            || std::net::TcpListener::bind("127.0.0.1:0").expect("Failed to bind streaming proxy");
        let listeners = ProxyListeners {
            media: bind(),
            images: bind(),
        };

        let manager = Self {
            sessions: Arc::new(Mutex::new(HashMap::new())),
            response_cache: Arc::new(Mutex::new(HashMap::new())),
            port: listeners.media.local_addr().unwrap().port(),
            image_port: listeners.images.local_addr().unwrap().port(),
            sabr: SabrSessionManager::new(),
            swapper: Arc::new(RefusedStreamSwapper::default()),
        };

        (manager, listeners)
    }

    pub fn get_port(&self) -> u16 {
        self.port
    }

    /// The port artwork is served from. The web view allows only a handful of open
    /// connections per host and port, so images on the media port could fill
    /// them all and leave a song's request queued behind slow thumbnails.
    pub fn get_image_port(&self) -> u16 {
        self.image_port
    }

    pub fn sabr(&self) -> &SabrSessionManager {
        &self.sabr
    }

    pub fn register_session(
        &self,
        token: String,
        remote_url: String,
        content_type: String,
        user_agent: String,
    ) {
        self.register_remote_session(token, remote_url, content_type, user_agent, None);
    }

    /// A media link of `video_id`, which the proxy swaps for the same file from another client
    /// when googlevideo refuses it.
    pub fn register_video_stream(
        &self,
        video_id: &str,
        token: String,
        remote_url: String,
        content_type: String,
        user_agent: String,
    ) {
        self.register_remote_session(
            token,
            remote_url,
            content_type,
            user_agent,
            Some(video_id.to_string()),
        );
    }

    /// Where the proxy gets fresh links for a video one of whose links was refused.
    pub fn set_link_resolver(&self, resolver: LinkResolver) {
        self.swapper.set_resolver(resolver);
    }

    fn register_remote_session(
        &self,
        token: String,
        remote_url: String,
        content_type: String,
        user_agent: String,
        video_id: Option<String>,
    ) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let session = StreamSession {
            registered_at: now,
            expires_at: remote_session_expiry(&remote_url, now),
            kind: StreamSessionKind::Remote { remote_url },
            content_type,
            user_agent,
            video_id,
        };
        let mut lock = self.sessions.lock().unwrap();
        lock.insert(token, session);
        lock.retain(|_, s| s.expires_at > now);
    }

    pub fn register_inline_session(&self, token: String, body: Vec<u8>, content_type: String) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let session = StreamSession {
            kind: StreamSessionKind::Inline { body },
            content_type,
            registered_at: now,
            expires_at: now + UNDATED_SESSION_SECS,
            user_agent: String::new(),
            video_id: None,
        };
        let mut lock = self.sessions.lock().unwrap();
        lock.insert(token, session);
        lock.retain(|_, s| s.expires_at > now);
    }

    pub fn register_local_session(&self, token: String, path: String, content_type: String) {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let session = StreamSession {
            kind: StreamSessionKind::Local { path },
            content_type,
            registered_at: now,
            expires_at: now + 24 * 3600,
            user_agent: String::new(),
            video_id: None,
        };
        let mut lock = self.sessions.lock().unwrap();
        lock.insert(token, session);
        lock.retain(|_, s| s.expires_at > now);
    }

    /// Stops serving the local files under `folder`, which the library no longer holds.
    pub fn revoke_local_sessions_under(&self, folder: &Path) {
        self.sessions.lock().unwrap().retain(|_, session| {
            !matches!(&session.kind, StreamSessionKind::Local { path } if Path::new(path).starts_with(folder))
        });
    }

    pub fn get_session(&self, token: &str) -> Option<StreamSession> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let mut lock = self.sessions.lock().unwrap();

        if let Some(session) = lock.get(token) {
            if session.expires_at > now {
                return Some(session.clone());
            }
            lock.remove(token);
        }
        None
    }

    fn get_cached_response(&self, key: &str) -> Option<Arc<CachedResponse>> {
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs();
        let mut cache = self.response_cache.lock().unwrap();
        cache.retain(|_, response| now.saturating_sub(response.cached_at) <= CACHE_TTL_SECONDS);
        cache.get(key).map(Arc::clone)
    }

    fn store_cached_response(&self, key: String, response: CachedResponse) {
        if response.body.len() > MAX_CACHED_RESPONSE_BYTES {
            return;
        }

        let mut cache = self.response_cache.lock().unwrap();
        cache.insert(key, Arc::new(response));

        let mut total_bytes: usize = cache.values().map(|cached| cached.body.len()).sum();
        while total_bytes > MAX_TOTAL_CACHE_BYTES {
            let oldest_key = cache
                .iter()
                .min_by_key(|(_, cached)| cached.cached_at)
                .map(|(key, _)| key.clone());

            if let Some(oldest_key) = oldest_key {
                if let Some(removed) = cache.remove(&oldest_key) {
                    total_bytes = total_bytes.saturating_sub(removed.body.len());
                }
            } else {
                break;
            }
        }
    }
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

// ---------------------------------------------------------------------------
// HTTP request parsing
// ---------------------------------------------------------------------------

struct RequestHead {
    method: String,
    // Path + query as received.
    target: String,
    range: Option<String>,
    /// The client asked for (or HTTP/1.1 defaults to) a reusable connection.
    keep_alive: bool,
    /// A request body follows the head; it is never drained, so the
    /// connection cannot be reused for a next request.
    has_body: bool,
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

/// Reads one request head, keeping any bytes read past its terminator in
/// `leftover` for the next request on a kept-alive connection. `None` is a
/// clean close between requests (or a head too large to be one).
async fn read_request_head(
    socket: &mut TcpStream,
    leftover: &mut Vec<u8>,
) -> std::io::Result<Option<RequestHead>> {
    let mut buf = std::mem::take(leftover);
    let mut tmp = [0u8; 4096];
    loop {
        if let Some(end) = find_header_end(&buf) {
            *leftover = buf.split_off(end + 4);
            return Ok(parse_head(&buf[..end]));
        }
        if buf.len() > MAX_HEADER_BYTES {
            return Ok(None);
        }
        let n = socket.read(&mut tmp).await?;
        if n == 0 {
            if buf.is_empty() {
                return Ok(None);
            }
            let mut head = parse_head(&buf);
            if let Some(head) = &mut head {
                head.keep_alive = false;
            }
            return Ok(head);
        }
        buf.extend_from_slice(&tmp[..n]);
    }
}

fn parse_head(bytes: &[u8]) -> Option<RequestHead> {
    let text = String::from_utf8_lossy(bytes);
    let mut lines = text.split("\r\n");
    let request_line = lines.next()?;
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();
    let version = parts.next().unwrap_or("HTTP/1.0");

    let mut range = None;
    let mut connection = String::new();
    let mut has_body = false;
    for line in lines {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        let value = value.trim();
        if name.trim().eq_ignore_ascii_case("range") {
            range = Some(value.to_string());
        } else if name.trim().eq_ignore_ascii_case("connection") {
            connection = value.to_ascii_lowercase();
        } else if name.trim().eq_ignore_ascii_case("transfer-encoding") {
            has_body = true;
        } else if name.trim().eq_ignore_ascii_case("content-length")
            && value.parse::<u64>().is_ok_and(|length| length > 0)
        {
            has_body = true;
        }
    }
    let keep_alive = if connection.contains("close") {
        false
    } else if connection.contains("keep-alive") {
        true
    } else {
        version.eq_ignore_ascii_case("HTTP/1.1")
    };
    Some(RequestHead {
        method,
        target,
        range,
        keep_alive,
        has_body,
    })
}

// ---------------------------------------------------------------------------
// Response writers
// ---------------------------------------------------------------------------

fn connection_header(keep_alive: bool) -> &'static str {
    if keep_alive {
        "Connection: keep-alive\r\n"
    } else {
        "Connection: close\r\n"
    }
}

/// Every writer returns whether the response was written whole, which is
/// what decides whether the socket may serve the next request. A response
/// cut short (a truncated relay) must close: the client reads the missing
/// bytes as the failure they are instead of parsing them as a new response.
async fn write_status_only(
    socket: &mut TcpStream,
    status: u16,
    reason: &str,
    body: &str,
    keep_alive: bool,
) -> std::io::Result<bool> {
    let headers = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\n{CORS_HEADERS}{}\r\n",
        body.len(),
        connection_header(keep_alive)
    );
    socket.write_all(headers.as_bytes()).await?;
    socket.write_all(body.as_bytes()).await?;
    Ok(true)
}

async fn write_options(socket: &mut TcpStream, keep_alive: bool) -> std::io::Result<bool> {
    let headers = format!(
        "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n{CORS_HEADERS}Access-Control-Max-Age: 600\r\n{}\r\n",
        connection_header(keep_alive)
    );
    socket.write_all(headers.as_bytes()).await?;
    Ok(true)
}

// Write a complete in-memory body (200/inline/SABR segment). The body is
// length-delimited, so the connection can stay open for the next segment:
// one localhost TCP connection per segment was pure handshake latency, and
// GStreamer's HTTP source (WebKitGTK's media stack) stalls mid-stream on a
// connection that vanishes under a keep-alive it was promised.
async fn write_full_body(
    socket: &mut TcpStream,
    content_type: &str,
    cache_control: &str,
    body: &[u8],
    head_only: bool,
    keep_alive: bool,
) -> std::io::Result<bool> {
    let headers = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nAccept-Ranges: bytes\r\n{CORS_HEADERS}Cache-Control: {cache_control}\r\n{}\r\n",
        body.len(),
        connection_header(keep_alive)
    );
    socket.write_all(headers.as_bytes()).await?;
    if !head_only {
        socket.write_all(body).await?;
    }
    Ok(true)
}

async fn write_cached_response(
    socket: &mut TcpStream,
    cached: &CachedResponse,
    head_only: bool,
    keep_alive: bool,
) -> std::io::Result<bool> {
    let mut response_headers = format!(
        "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nContent-Length: {}\r\n",
        cached.status_code,
        cached.reason,
        cached.content_type,
        cached.body.len()
    );
    if let Some(content_range) = cached.content_range.as_deref() {
        response_headers.push_str(&format!("Content-Range: {content_range}\r\n"));
    }
    response_headers.push_str(&format!("Accept-Ranges: {}\r\n", cached.accept_ranges));
    response_headers.push_str(CORS_HEADERS);
    response_headers.push_str("Cache-Control: private, max-age=1800\r\n");
    response_headers.push_str(connection_header(keep_alive));
    response_headers.push_str("\r\n");

    socket.write_all(response_headers.as_bytes()).await?;
    if !head_only {
        socket.write_all(&cached.body).await?;
    }
    Ok(true)
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

pub async fn start_proxy_server(manager: StreamingManager, std_listener: std::net::TcpListener) {
    std_listener
        .set_nonblocking(true)
        .expect("Failed to set nonblocking");
    let listener = TcpListener::from_std(std_listener).expect("Failed to convert TcpListener");

    info!(
        "Starting local media proxy on {}",
        listener
            .local_addr()
            .map_or_else(|_| "an unknown port".to_string(), |addr| addr.to_string())
    );
    let client = crate::api::app_proxy::with_app_network(reqwest::Client::builder())
        .connect_timeout(UPSTREAM_CONNECT_TIMEOUT)
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .build()
        .unwrap_or_default();

    loop {
        match listener.accept().await {
            Ok((socket, _)) => {
                let mgr = manager.clone();
                let clt = client.clone();
                tokio::spawn(async move {
                    if let Err(e) = handle_connection(socket, mgr, clt).await {
                        debug!("Streaming connection closed: {:?}", e);
                    }
                });
            }
            Err(e) => {
                error!("Proxy server accept failed: {:?}", e);
            }
        }
    }
}

/// How long a kept-alive socket may sit idle between requests before the
/// proxy closes it. Segments arrive seconds apart; a minute is generous
/// without holding sockets for a player that has gone away.
const KEEP_ALIVE_IDLE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(60);

async fn handle_connection(
    mut socket: TcpStream,
    manager: StreamingManager,
    client: reqwest::Client,
) -> std::io::Result<()> {
    let _ = socket.set_nodelay(true);
    let mut leftover = Vec::new();
    let mut first = true;
    loop {
        let head = if first {
            read_request_head(&mut socket, &mut leftover).await?
        } else {
            match tokio::time::timeout(
                KEEP_ALIVE_IDLE_TIMEOUT,
                read_request_head(&mut socket, &mut leftover),
            )
            .await
            {
                Ok(head) => head?,
                Err(_) => return Ok(()),
            }
        };
        let Some(head) = head else {
            if first {
                write_status_only(&mut socket, 400, "Bad Request", "Malformed request", false)
                    .await?;
            }
            return Ok(());
        };
        first = false;
        // Reuse needs a client that wants it, no undrained request body,
        // and a method whose response is delimited by length or chunking.
        let method = head.method.to_ascii_uppercase();
        let keep_alive = head.keep_alive
            && !head.has_body
            && matches!(method.as_str(), "GET" | "HEAD" | "OPTIONS");
        let completed =
            handle_one_request(&mut socket, &manager, &client, &head, keep_alive).await?;
        if !keep_alive || !completed {
            return Ok(());
        }
    }
}

/// Serves one request; `true` when the response was written whole and the
/// socket may serve the next request on it.
async fn handle_one_request(
    socket: &mut TcpStream,
    manager: &StreamingManager,
    client: &reqwest::Client,
    head: &RequestHead,
    keep_alive: bool,
) -> std::io::Result<bool> {
    let method = head.method.to_ascii_uppercase();
    if method == "OPTIONS" {
        return write_options(socket, keep_alive).await;
    }
    // POST is permitted for the in-page extraction sink (`/ytresult`); media
    // routes ignore the body and behave as GET.
    if method != "GET" && method != "HEAD" && method != "POST" {
        write_status_only(
            socket,
            405,
            "Method Not Allowed",
            "Unsupported method",
            keep_alive,
        )
        .await?;
        return Ok(true);
    }
    let head_only = method == "HEAD";

    let request_url = match reqwest::Url::parse(&format!("http://localhost{}", head.target)) {
        Ok(url) => url,
        Err(_) => {
            write_status_only(socket, 400, "Bad Request", "Bad request target", keep_alive).await?;
            return Ok(true);
        }
    };
    let path = request_url.path().to_string();

    // Hidden WebView jobs (see api::innertube::core::hidden_webview): the pages
    // they open, the player script the n solver runs, and the result sink.
    if path == "/potmint" || path == "/nsolve" {
        let page = if path == "/potmint" {
            crate::api::innertube::core::webview_pot::MINT_PAGE_HTML
        } else {
            crate::api::innertube::core::webview_nsig::SOLVE_PAGE_HTML
        };
        return write_full_body(
            socket,
            "text/html; charset=utf-8",
            "no-store",
            page.as_bytes(),
            head_only,
            keep_alive,
        )
        .await;
    }
    // The BotGuard challenge the mint page fetches first (see
    // webview_pot::cached_challenge_json) — homepage first, tv_config
    // second: 404 when none is cached, and the page falls back to the
    // legacy WAA Create challenge.
    if path == "/potchallenge" {
        return match crate::api::innertube::core::webview_pot::cached_challenge_json() {
            Some(json) => {
                write_full_body(
                    socket,
                    "application/json; charset=utf-8",
                    "no-store",
                    json.as_bytes(),
                    head_only,
                    keep_alive,
                )
                .await
            }
            None => {
                write_status_only(socket, 404, "Not Found", "No challenge cached", keep_alive).await
            }
        };
    }
    if path == "/nsolve/player.js" {
        let script = request_url
            .query_pairs()
            .find_map(|(key, value)| (key == "player").then(|| value.into_owned()))
            .and_then(|id| crate::api::innertube::core::player_js::script_path(&id));
        let body = match script {
            Some(path) => tokio::fs::read(path).await.ok(),
            None => None,
        };
        return match body {
            Some(body) => {
                write_full_body(
                    socket,
                    "text/javascript; charset=utf-8",
                    "no-store",
                    &body,
                    head_only,
                    keep_alive,
                )
                .await
            }
            None => write_status_only(socket, 404, "Not Found", "No such player", keep_alive).await,
        };
    }
    if path == crate::api::innertube::core::hidden_webview::RESULT_PATH {
        crate::api::innertube::core::hidden_webview::resolve(
            request_url
                .query_pairs()
                .map(|(key, value)| (key.into_owned(), value.into_owned()))
                .collect(),
        );
        return write_full_body(
            socket,
            "text/plain",
            "no-store",
            b"ok",
            head_only,
            keep_alive,
        )
        .await;
    }
    if path.starts_with("/sabr/") {
        return handle_sabr_route(socket, manager, &path, head_only, keep_alive).await;
    }

    if let Some(token) = path.strip_prefix("/img/") {
        let url = request_url
            .query_pairs()
            .find_map(|(key, value)| (key == "u").then(|| value.into_owned()))
            .unwrap_or_default();
        let Some(target_url) = super::images::image_route_target(token, &url) else {
            write_status_only(
                socket,
                403,
                "Forbidden",
                "Image URL not allowed",
                keep_alive,
            )
            .await?;
            return Ok(true);
        };
        let session = StreamSession {
            kind: StreamSessionKind::Remote {
                remote_url: target_url.clone(),
            },
            content_type: super::images::image_content_type(&target_url),
            registered_at: 0,
            expires_at: 0,
            user_agent: crate::api::http::BROWSER_USER_AGENT.to_string(),
            video_id: None,
        };
        return relay_remote(
            socket,
            client,
            manager,
            &session,
            &target_url,
            head.range.as_deref(),
            &path,
            head_only,
            keep_alive,
        )
        .await;
    }

    // Legacy direct/inline routes ------------------------------------------------
    let (token, target_url_override) = if let Some(token) = path.strip_prefix("/stream/") {
        (token.trim_start_matches('/').to_string(), None)
    } else if let Some(token) = path.strip_prefix("/proxy/") {
        let override_url = request_url
            .query_pairs()
            .find_map(|(key, value)| (key == "url").then(|| value.into_owned()));
        (token.trim_start_matches('/').to_string(), override_url)
    } else {
        write_status_only(socket, 404, "Not Found", "Unknown proxy route", keep_alive).await?;
        return Ok(true);
    };

    let session = match manager.get_session(&token) {
        Some(s) => s,
        None => {
            write_status_only(
                socket,
                404,
                "Not Found",
                "Video stream session not found or expired",
                keep_alive,
            )
            .await?;
            return Ok(true);
        }
    };

    if let StreamSessionKind::Inline { body } = &session.kind {
        return write_full_body(
            socket,
            &session.content_type,
            "no-store",
            body,
            head_only,
            keep_alive,
        )
        .await;
    }

    if let StreamSessionKind::Local { path } = &session.kind {
        return relay_local_file(
            socket,
            path,
            &session.content_type,
            head.range.as_deref(),
            head_only,
            keep_alive,
        )
        .await;
    }

    let target_url = target_url_override.unwrap_or_else(|| match &session.kind {
        StreamSessionKind::Remote { remote_url } => remote_url.clone(),
        StreamSessionKind::Inline { .. } | StreamSessionKind::Local { .. } => String::new(),
    });

    relay_remote(
        socket,
        client,
        manager,
        &session,
        &target_url,
        head.range.as_deref(),
        &path,
        head_only,
        keep_alive,
    )
    .await
}

fn valid_resume_range(
    status: u16,
    content_range: Option<&str>,
    start: u64,
    end: Option<u64>,
) -> bool {
    if status != 206 {
        return false;
    }
    let Some(spec) = content_range.and_then(|value| value.strip_prefix("bytes ")) else {
        return false;
    };
    let Some((range, total)) = spec.split_once('/') else {
        return false;
    };
    let Some((first, last)) = range.split_once('-') else {
        return false;
    };
    let (Ok(first), Ok(last)) = (first.parse::<u64>(), last.parse::<u64>()) else {
        return false;
    };
    first == start
        && last >= first
        && end.is_none_or(|end| last == end)
        && (total == "*" || total.parse::<u64>().is_ok_and(|total| last < total))
}

// Parse a `bytes=START-END` style range spec into (start, end_inclusive).
fn parse_range_spec(range: Option<&str>) -> (u64, Option<u64>) {
    let Some(range) = range else {
        return (0, None);
    };
    let spec = range.split('=').nth(1).unwrap_or(range).trim();
    let mut parts = spec.split('-');
    let start = parts
        .next()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0);
    let end = parts.next().and_then(|s| {
        if s.trim().is_empty() {
            None
        } else {
            s.trim().parse::<u64>().ok()
        }
    });
    (start, end)
}

async fn relay_local_file(
    socket: &mut TcpStream,
    path: &str,
    content_type: &str,
    client_range: Option<&str>,
    head_only: bool,
    keep_alive: bool,
) -> std::io::Result<bool> {
    let mut file = match tokio::fs::File::open(path).await {
        Ok(file) => file,
        Err(_) => {
            return write_status_only(socket, 404, "Not Found", "Local file not found", keep_alive)
                .await;
        }
    };
    let total = match file.metadata().await {
        Ok(meta) => meta.len(),
        Err(_) => {
            return write_status_only(
                socket,
                500,
                "Internal Server Error",
                "Cannot read file",
                keep_alive,
            )
            .await;
        }
    };

    let is_range = client_range.is_some();
    let (range_start, range_end) = parse_range_spec(client_range);

    if is_range && total > 0 && range_start >= total {
        let headers = format!(
            "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{total}\r\nContent-Length: 0\r\n{CORS_HEADERS}{}\r\n",
            connection_header(keep_alive)
        );
        socket.write_all(headers.as_bytes()).await?;
        return Ok(true);
    }

    let last_byte = total.saturating_sub(1);
    let start = range_start.min(last_byte);
    let end_inclusive = range_end.map_or(last_byte, |end| end.min(last_byte));
    let length = if total == 0 {
        0
    } else {
        end_inclusive - start + 1
    };

    let (status, reason) = if is_range {
        (206, "Partial Content")
    } else {
        (200, "OK")
    };
    let mut headers = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: {content_type}\r\nContent-Length: {length}\r\nAccept-Ranges: bytes\r\n"
    );
    if is_range {
        headers.push_str(&format!(
            "Content-Range: bytes {start}-{end_inclusive}/{total}\r\n"
        ));
    }
    headers.push_str(CORS_HEADERS);
    headers.push_str("Cache-Control: private, max-age=3600\r\n");
    headers.push_str(connection_header(keep_alive));
    headers.push_str("\r\n");
    socket.write_all(headers.as_bytes()).await?;

    if head_only || length == 0 {
        return Ok(true);
    }

    if start > 0 && file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
        // Headers promised bytes that will not arrive: close.
        return Ok(false);
    }

    let mut remaining = length;
    let mut buf = vec![0u8; LOCAL_FILE_CHUNK_BYTES];
    while remaining > 0 {
        let want = remaining.min(buf.len() as u64) as usize;
        let read = match file.read(&mut buf[..want]).await {
            Ok(0) => break,
            Ok(read) => read,
            Err(_) => break,
        };
        if socket.write_all(&buf[..read]).await.is_err() {
            return Ok(false);
        }
        remaining -= read as u64;
    }
    Ok(remaining == 0)
}

/// For testing recovery: with `YOUGLIDETUBE_DEBUG_REFUSE_AFTER_BYTES=N` set, media past
/// byte N is refused as googlevideo refuses a walled client.
fn debug_refusal_due(offset: u64) -> bool {
    static AFTER: std::sync::OnceLock<Option<u64>> = std::sync::OnceLock::new();
    AFTER
        .get_or_init(|| {
            std::env::var("YOUGLIDETUBE_DEBUG_REFUSE_AFTER_BYTES")
                .ok()
                .and_then(|value| value.parse().ok())
        })
        .is_some_and(|after| offset >= after)
}

/// Notes googlevideo's refusal of `url` and finds the same file on another client's link.
async fn on_refused(
    manager: &StreamingManager,
    session: &StreamSession,
    url: &str,
    swapped_at: Option<std::time::Instant>,
) -> Option<StreamLink> {
    let link_age = swapped_at.map_or_else(|| session_link_age(session), |at| at.elapsed());
    crate::api::innertube::core::gate_tracker::record_refused_url(url, link_age);
    let video_id = session.video_id.as_deref()?;
    manager.swapper.replace(video_id, url).await
}

/// Notes that the host serving `url` stopped answering and finds the same
/// file on another host. The client is benched briefly first, so the fresh
/// resolve does not simply mint another link back to the dead edge.
async fn on_unreachable(
    manager: &StreamingManager,
    session: &StreamSession,
    url: &str,
) -> Option<StreamLink> {
    crate::api::innertube::core::gate_tracker::record_unreachable_url(url);
    let video_id = session.video_id.as_deref()?;
    manager.swapper.replace_avoiding_host(video_id, url).await
}

/// A bounded segment range as googlevideo's `range` query parameter, the
/// mobile player's segment method: the range rides in the URL, so the
/// upstream connection stays reusable and no Range header is sent. Only
/// googlevideo honours the parameter — other hosts (artwork, manifests on
/// other CDNs) keep the header — and the rest of the signed URL is preserved
/// byte for byte. `None` means: use the Range header.
fn range_in_url(target_url: &str, start: u64, end: u64) -> Option<String> {
    if end < start || target_url.contains('#') {
        return None;
    }
    let parsed = reqwest::Url::parse(target_url).ok()?;
    let host = parsed.host_str()?;
    if host != "googlevideo.com" && !host.ends_with(".googlevideo.com") {
        return None;
    }
    let (base, query) = match target_url.split_once('?') {
        Some((base, query)) => (base, Some(query)),
        None => (target_url, None),
    };
    let mut url = String::with_capacity(target_url.len() + 24);
    url.push_str(base);
    url.push('?');
    let mut first = true;
    if let Some(query) = query {
        for part in query.split('&') {
            if part.is_empty() || part.split('=').next() == Some("range") {
                continue;
            }
            if !first {
                url.push('&');
            }
            first = false;
            url.push_str(part);
        }
    }
    if !first {
        url.push('&');
    }
    url.push_str(&format!("range={start}-{end}"));
    Some(url)
}

/// The file's total size from a googlevideo link's `clen`, for a
/// Content-Range the proxy has to synthesise itself.
fn url_content_length(target_url: &str) -> Option<u64> {
    reqwest::Url::parse(target_url)
        .ok()?
        .query_pairs()
        .find_map(|(key, value)| (key == "clen").then(|| value.parse().ok()))
        .flatten()
}

#[allow(clippy::too_many_arguments)]
async fn relay_remote(
    socket: &mut TcpStream,
    client: &reqwest::Client,
    manager: &StreamingManager,
    session: &StreamSession,
    target_url: &str,
    client_range: Option<&str>,
    path: &str,
    head_only: bool,
    keep_alive: bool,
) -> std::io::Result<bool> {
    let (range_start, range_end) = parse_range_spec(client_range);
    let started = std::time::Instant::now();
    // Match the fetch UA to the URL's `c=` client (mobile parity).
    let mut upstream_user_agent = user_agent_for_media_url(target_url, &session.user_agent);
    let mut target_url = target_url.to_string();
    // When a link of this file was refused before, its replacement is asked straight away.
    let mut swapped_at = None;
    if let Some(link) = session
        .video_id
        .as_deref()
        .and_then(|video_id| manager.swapper.current(video_id, &target_url))
    {
        (target_url, upstream_user_agent, swapped_at) =
            (link.url, link.user_agent, Some(link.issued_at));
    }
    let range_key = match (range_start, range_end) {
        (s, Some(e)) => format!("{s}-{e}"),
        (s, None) if client_range.is_some() => format!("{s}-"),
        _ => "full".to_string(),
    };
    let cache_key = format!("{target_url}|{range_key}");

    if let Some(cached) = manager.get_cached_response(&cache_key) {
        return write_cached_response(socket, &cached, head_only, keep_alive).await;
    }

    // Artwork that fails is better shown as a fallback than retried for a
    // minute while it holds one of the few connections the page has.
    let max_recoveries = if session.content_type.starts_with("image/") {
        1
    } else {
        MAX_UPSTREAM_RECOVERIES
    };
    let mut headers_written = false;
    let mut bytes_relayed: u64 = 0;
    let mut attempt: u32 = 0;
    let mut content_length_value: usize = 0;
    let mut content_type_value = session.content_type.clone();
    let mut content_range_value: Option<String> = None;
    let mut accept_ranges_value = "bytes".to_string();
    let mut status_code_value: u16 = 200;
    let mut reason_value = "OK".to_string();
    let mut cached_body: Option<Vec<u8>> = None;
    // An upstream body with no length (live HLS) is re-framed chunked
    // downstream so the connection can still be reused; without framing
    // the body would only be delimited by closing the socket.
    let mut downstream_chunked = false;
    let mut last_clean_finish;
    // The exact segment the player asked for, however many upstream slices
    // it is fetched in.
    let downstream_length = range_end.map(|end| end.saturating_sub(range_start) + 1);

    loop {
        let effective_start = range_start + bytes_relayed;
        let needs_range = client_range.is_some() || bytes_relayed > 0;
        let is_image = session.content_type.starts_with("image/");
        let stall_guarded = session.content_type.starts_with("video/")
            || session.content_type.starts_with("audio/");
        // One upstream slice of the segment (see MEDIA_RANGE_CHUNK_BYTES).
        let chunk_end = range_end.map(|end| {
            if stall_guarded && end.saturating_sub(effective_start) + 1 > MEDIA_RANGE_CHUNK_BYTES {
                effective_start + MEDIA_RANGE_CHUNK_BYTES - 1
            } else {
                end
            }
        });
        // A bounded segment range rides in the googlevideo URL itself, with
        // no Range header; open-ended and non-googlevideo ranges keep the
        // header. The refused-stream swapper above still owns target_url,
        // so a swapped link gets the same range treatment on the next pass.
        let upstream_range_url = match (needs_range, chunk_end) {
            (true, Some(end)) => range_in_url(&target_url, effective_start, end),
            _ => None,
        };
        let range_header = if upstream_range_url.is_some() {
            None
        } else if needs_range {
            match chunk_end {
                Some(end) => Some(format!("bytes={effective_start}-{end}")),
                None => Some(format!("bytes={effective_start}-")),
            }
        } else {
            None
        };

        let mut req = client
            .get(upstream_range_url.as_deref().unwrap_or(&target_url))
            .header("User-Agent", &upstream_user_agent)
            .header(
                "Accept-Encoding",
                upstream_accept_encoding(&session.content_type),
            );
        if is_image {
            req = req
                .header(
                    "Accept",
                    "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
                )
                .header("Origin", "https://music.youtube.com")
                .header("Referer", "https://music.youtube.com/")
                .timeout(IMAGE_UPSTREAM_TIMEOUT);
        }
        if let Some(rh) = &range_header {
            req = req.header("Range", rh);
        }

        // Held for the whole relay so a slot covers the body too, not just the
        // response head. Media is never gated here — only artwork.
        let _image_slot = if is_image {
            IMAGE_FETCH_SLOTS.acquire().await.ok()
        } else {
            None
        };

        // Only the links first handed out are refused, so a swap can be tried out.
        if stall_guarded && swapped_at.is_none() && debug_refusal_due(effective_start) {
            warn!(
                effective_start,
                "YOUGLIDETUBE_DEBUG_REFUSE_AFTER_BYTES: refusing the relay"
            );
            if let Some(link) = on_refused(manager, session, &target_url, swapped_at).await {
                (target_url, upstream_user_agent, swapped_at) =
                    (link.url, link.user_agent, Some(link.issued_at));
                continue;
            }
            if headers_written {
                return Ok(false);
            }
            return write_status_only(socket, 403, "Forbidden", "Refused for testing", keep_alive)
                .await;
        }

        let response = match req.send().await {
            Ok(res) => res,
            Err(e) => {
                // A dead edge is a swap, not a 502 for the player to retry
                // against the same host: reopen this exact byte range on the
                // identical file from another host, cushion untouched.
                if stall_guarded
                    && (e.is_connect() || e.is_timeout())
                    && attempt < max_recoveries
                    && let Some(link) = on_unreachable(manager, session, &target_url).await
                {
                    attempt += 1;
                    (target_url, upstream_user_agent, swapped_at) =
                        (link.url, link.user_agent, Some(link.issued_at));
                    continue;
                }
                if headers_written {
                    warn!(error = ?e.without_url(), attempt, "Upstream re-request failed after partial relay");
                    attempt += 1;
                    if attempt > max_recoveries {
                        return Ok(false);
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(150 * u64::from(attempt)))
                        .await;
                    continue;
                }
                error!(error = ?e.without_url(), content_type = %session.content_type, "Failed to fetch upstream resource");
                return write_status_only(
                    socket,
                    502,
                    "Bad Gateway",
                    "Failed to proxy media stream",
                    keep_alive,
                )
                .await;
            }
        };

        let status = response.status();
        if stall_guarded && matches!(status.as_u16(), 401 | 403) {
            if let Some(link) = on_refused(manager, session, &target_url, swapped_at).await {
                (target_url, upstream_user_agent, swapped_at) =
                    (link.url, link.user_agent, Some(link.issued_at));
                continue;
            }
        }
        // A rate-limited or failing edge is the same class as a dead one:
        // the identical file from another host, at the same byte.
        if stall_guarded
            && matches!(status.as_u16(), 429 | 500 | 502 | 503 | 504)
            && attempt < max_recoveries
            && let Some(link) = on_unreachable(manager, session, &target_url).await
        {
            attempt += 1;
            (target_url, upstream_user_agent, swapped_at) =
                (link.url, link.user_agent, Some(link.issued_at));
            continue;
        }
        // googlevideo may answer a range parameter with a plain 200 whose
        // body is exactly the slice asked for. Downstream asked for a
        // partial response, so it is presented as one, with a synthesised
        // Content-Range; the same normalisation lets resume validation
        // accept it instead of rejecting a correct slice.
        let upstream_content_length = response
            .headers()
            .get("Content-Length")
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok());
        let synthesized_range = match (upstream_range_url.is_some(), status.as_u16(), chunk_end) {
            (true, 200, Some(end))
                if upstream_content_length == Some(end - effective_start + 1) =>
            {
                let total = url_content_length(&target_url)
                    .map_or_else(|| "*".to_string(), |total| total.to_string());
                Some(format!("bytes {effective_start}-{end}/{total}"))
            }
            _ => None,
        };
        let effective_status = if synthesized_range.is_some() {
            206
        } else {
            status.as_u16()
        };
        if headers_written {
            let end = chunk_end.or_else(|| {
                (content_length_value > 0).then(|| range_start + content_length_value as u64 - 1)
            });
            let content_range = response
                .headers()
                .get("Content-Range")
                .and_then(|value| value.to_str().ok())
                .or(synthesized_range.as_deref());
            // Nothing reached the client yet and it was promised the whole
            // resource, so a whole resource from the start is the right reply.
            let fresh_restart =
                bytes_relayed == 0 && status_code_value == 200 && effective_status == 200;
            if !fresh_restart
                && !valid_resume_range(effective_status, content_range, effective_start, end)
            {
                // Appending a full 200 response or the wrong offset corrupts the media.
                warn!(
                    status = status.as_u16(),
                    effective_start, "Invalid upstream range during recovery"
                );
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "Invalid upstream resume range",
                ));
            }
        }
        if !headers_written {
            status_code_value = effective_status;
            reason_value = if effective_status == 206 && synthesized_range.is_some() {
                "Partial Content".to_string()
            } else {
                status.canonical_reason().unwrap_or("OK").to_string()
            };
            if !status.is_success() && !status.is_redirection() {
                warn!(
                    status = status.as_u16(),
                    range = ?range_header,
                    ua = %upstream_user_agent,
                    "Upstream rejected stream relay"
                );
            }
            let headers = response.headers();
            content_type_value = headers
                .get("Content-Type")
                .and_then(|h| h.to_str().ok())
                .unwrap_or(session.content_type.as_str())
                .to_string();
            // Live HLS playlists/segments arrive chunked (no Content-Length); reqwest decodes
            // the framing, so the length is unknown to us here.
            let mut content_length_header = headers
                .get("Content-Length")
                .and_then(|h| h.to_str().ok())
                .map(ToOwned::to_owned);
            content_range_value = headers
                .get("Content-Range")
                .and_then(|h| h.to_str().ok())
                .map(ToOwned::to_owned)
                .or_else(|| synthesized_range.clone());
            // Fetched in upstream slices, promised downstream as the one
            // exact segment the player asked for.
            let planned_chunks = stall_guarded
                && downstream_length.is_some_and(|length| length > MEDIA_RANGE_CHUNK_BYTES);
            if planned_chunks && status.is_success() && client_range.is_some() {
                status_code_value = 206;
                reason_value = "Partial Content".to_string();
                content_length_header = downstream_length.map(|length| length.to_string());
                let total = url_content_length(&target_url)
                    .map_or_else(|| "*".to_string(), |total| total.to_string());
                content_range_value =
                    range_end.map(|end| format!("bytes {range_start}-{end}/{total}"));
            }
            content_length_value = content_length_header
                .as_deref()
                .and_then(|value| value.parse::<usize>().ok())
                .unwrap_or(0);
            accept_ranges_value = headers
                .get("Accept-Ranges")
                .and_then(|h| h.to_str().ok())
                .unwrap_or("bytes")
                .to_string();

            let ct_lower = content_type_value.to_ascii_lowercase();
            let is_manifest = ct_lower.contains("mpegurl")
                || ct_lower.contains("dash+xml")
                || ct_lower.contains("application/vnd.apple")
                || ct_lower.contains("text/vtt");
            let is_cacheable_kind = ct_lower.starts_with("image/");

            let should_cache = status.is_success()
                && !is_manifest
                && is_cacheable_kind
                && content_length_header.is_some()
                && content_length_value > 0
                && content_length_value <= MAX_CACHED_RESPONSE_BYTES
                && (client_range.is_some() || path.starts_with("/proxy/"));

            downstream_chunked = content_length_header.is_none()
                && !head_only
                && !(100..200).contains(&effective_status)
                && effective_status != 204
                && effective_status != 304;
            let mut response_headers = format!(
                "HTTP/1.1 {} {}\r\nContent-Type: {}\r\n",
                status_code_value, reason_value, content_type_value,
            );
            if let Some(ref content_length) = content_length_header {
                response_headers.push_str(&format!("Content-Length: {content_length}\r\n"));
            } else if downstream_chunked {
                response_headers.push_str("Transfer-Encoding: chunked\r\n");
            }
            if let Some(range_val) = content_range_value.as_deref() {
                response_headers.push_str(&format!("Content-Range: {range_val}\r\n"));
            }
            if let Some(encoding) = headers
                .get("Content-Encoding")
                .and_then(|h| h.to_str().ok())
            {
                response_headers.push_str("Content-Encoding: ");
                response_headers.push_str(encoding);
                response_headers.push_str("\r\n");
            }
            response_headers.push_str(&format!("Accept-Ranges: {accept_ranges_value}\r\n"));
            response_headers.push_str(CORS_HEADERS);
            if is_manifest {
                response_headers.push_str("Cache-Control: no-cache, no-store, must-revalidate\r\n");
            } else {
                response_headers.push_str("Cache-Control: private, max-age=1800\r\n");
            }
            response_headers.push_str(connection_header(keep_alive));
            response_headers.push_str("\r\n");

            socket.write_all(response_headers.as_bytes()).await?;
            headers_written = true;
            debug!(
                range = ?client_range,
                status = status.as_u16(),
                content_range = ?content_range_value,
                content_length = content_length_value,
                first_byte_ms = started.elapsed().as_millis(),
                "proxy answered"
            );

            if head_only {
                return Ok(true);
            }
            if should_cache {
                cached_body = Some(Vec::with_capacity(content_length_value));
            }
        }

        // Stream the body; on a clean finish we break, recover on a reset.
        let bytes_before_slice = bytes_relayed;
        let mut stream = response.bytes_stream();
        let mut clean_finish = true;
        loop {
            let next = if stall_guarded {
                if let Ok(next) = tokio::time::timeout(MEDIA_STALL_TIMEOUT, stream.next()).await {
                    next
                } else {
                    clean_finish = false;
                    warn!("Upstream media stalled after {bytes_relayed} bytes (attempt {attempt})");
                    cached_body = None;
                    break;
                }
            } else {
                stream.next().await
            };
            let Some(chunk_result) = next else { break };
            match chunk_result {
                Ok(chunk) => {
                    // Never relay past the segment the player asked for,
                    // even if an upstream slice ignored its range.
                    let chunk = match downstream_length {
                        Some(limit) if bytes_relayed + chunk.len() as u64 > limit => {
                            chunk.slice(..limit.saturating_sub(bytes_relayed) as usize)
                        }
                        _ => chunk,
                    };
                    if chunk.is_empty() {
                        break;
                    }
                    if let Some(body) = cached_body.as_mut() {
                        if body.len() + chunk.len() <= MAX_CACHED_RESPONSE_BYTES {
                            body.extend_from_slice(&chunk);
                        } else {
                            cached_body = None;
                        }
                    }
                    let write_result = if downstream_chunked {
                        let frame = format!("{:x}\r\n", chunk.len());
                        let mut result = socket.write_all(frame.as_bytes()).await;
                        if result.is_ok() {
                            result = socket.write_all(&chunk).await;
                        }
                        if result.is_ok() {
                            result = socket.write_all(b"\r\n").await;
                        }
                        result
                    } else {
                        socket.write_all(&chunk).await
                    };
                    if write_result.is_err() {
                        return Ok(false);
                    }
                    bytes_relayed += chunk.len() as u64;
                }
                Err(e) => {
                    clean_finish = false;
                    warn!(
                        "Upstream stream chunk error after {bytes_relayed} bytes (attempt {attempt}): {}",
                        e.without_url()
                    );
                    cached_body = None;
                    break;
                }
            }
        }

        last_clean_finish = clean_finish;
        if clean_finish
            && (content_length_value == 0 || bytes_relayed >= content_length_value as u64)
        {
            break;
        }

        // A finished upstream slice is not a recovery: fetch the next
        // slice of the same segment straight away.
        if clean_finish
            && bytes_relayed > bytes_before_slice
            && chunk_end.is_some_and(|end| range_end.is_some_and(|full| end < full))
            && downstream_length.is_some_and(|length| bytes_relayed < length)
        {
            continue;
        }

        attempt += 1;
        if attempt > max_recoveries {
            warn!("Giving up upstream recovery after {attempt} attempts");
            break;
        }
        if content_length_value > 0 && bytes_relayed as usize >= content_length_value {
            break;
        }
        // A body that stalled, reset or ended short is not retried against
        // the same edge first: the identical file resumes at the next byte
        // from another host, so the player's cushion survives.
        if stall_guarded && let Some(link) = on_unreachable(manager, session, &target_url).await {
            (target_url, upstream_user_agent, swapped_at) =
                (link.url, link.user_agent, Some(link.issued_at));
            continue;
        }
        tokio::time::sleep(std::time::Duration::from_millis(150 * u64::from(attempt))).await;
    }

    let completed = last_clean_finish
        && (content_length_value == 0 || bytes_relayed >= content_length_value as u64);
    if completed && downstream_chunked && socket.write_all(b"0\r\n\r\n").await.is_err() {
        return Ok(false);
    }
    debug!(
        range = ?client_range,
        bytes = bytes_relayed,
        completed,
        total_ms = started.elapsed().as_millis(),
        "proxy relay ended"
    );
    if let Some(body) = cached_body {
        if body.len() == content_length_value && content_length_value > 0 {
            manager.store_cached_response(
                cache_key,
                CachedResponse {
                    status_code: status_code_value,
                    reason: reason_value,
                    content_type: content_type_value,
                    content_range: content_range_value,
                    accept_ranges: accept_ranges_value,
                    body,
                    cached_at: now_secs(),
                },
            );
        }
    }

    Ok(completed)
}

// ---------------------------------------------------------------------------
// SABR routes
// ---------------------------------------------------------------------------

fn sabr_track_content_type(mime: &str, is_audio: bool) -> &'static str {
    let webm = mime.contains("webm");
    match (is_audio, webm) {
        (true, true) => "audio/webm",
        (true, false) => "audio/mp4",
        (false, true) => "video/webm",
        (false, false) => "video/mp4",
    }
}

fn sabr_error_status(err: &SabrError) -> (u16, &'static str) {
    match err {
        SabrError::SegmentTimeout | SabrError::BackoffExceeded => (503, "Service Unavailable"),
        SabrError::AttestationRequired | SabrError::ReloadRequired => (409, "Conflict"),
        SabrError::NoPlayableFormats | SabrError::NoStreamingData => (404, "Not Found"),
        SabrError::HttpStatus(code) => {
            if *code == 403 || *code == 401 {
                (403, "Forbidden")
            } else {
                (502, "Bad Gateway")
            }
        }
        _ => (502, "Bad Gateway"),
    }
}

async fn handle_sabr_route(
    socket: &mut TcpStream,
    manager: &StreamingManager,
    path: &str,
    head_only: bool,
    keep_alive: bool,
) -> std::io::Result<bool> {
    // /sabr/{session}/{...}
    let segments: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    if segments.len() < 3 {
        return write_status_only(socket, 404, "Not Found", "Bad SABR route", keep_alive).await;
    }
    let session_id = segments[1];

    let handle = match manager.sabr().activate(session_id) {
        Ok(h) => h,
        Err(e) => {
            let (code, reason) = sabr_error_status(&e);
            return write_status_only(socket, code, reason, &format!("SABR: {e}"), keep_alive)
                .await;
        }
    };
    let engine = handle.engine.clone();

    // Resolve the content-type of an audio track by its manifest key.
    let audio_ct = |key: &str| -> &'static str {
        let mime = engine
            .audio_tracks()
            .iter()
            .find(|t| t.key == key)
            .map(|t| t.format.mime_type.as_str())
            .unwrap_or("audio/mp4");
        sabr_track_content_type(mime, true)
    };
    let video_ct = sabr_track_content_type(&engine.selected().video.mime_type, false);

    match segments[2..] {
        ["manifest.mpd"] => {
            let timing = match engine.wait_timing(std::time::Duration::from_secs(8)).await {
                Ok(t) => t,
                Err(e) => {
                    let (code, reason) = sabr_error_status(&e);
                    warn!(session = %session_id, error = %e, "sabr_manifest_timeout");
                    return write_status_only(
                        socket,
                        code,
                        reason,
                        &format!("SABR manifest: {e}"),
                        keep_alive,
                    )
                    .await;
                }
            };
            let base = format!(
                "http://127.0.0.1:{}/sabr/{}",
                manager.get_port(),
                session_id
            );
            let xml = super::sabr::manifest::build_dash_manifest(
                &base,
                engine.audio_tracks(),
                &engine.selected().video,
                &timing,
            );
            info!(session = %session_id, tracks = engine.audio_tracks().len(), "sabr_manifest_served");
            write_full_body(
                socket,
                "application/dash+xml",
                "no-store",
                xml.as_bytes(),
                head_only,
                keep_alive,
            )
            .await
        }
        ["video", "init"] => match engine.get_init(SabrTrack::Video).await {
            Ok(bytes) => {
                write_full_body(
                    socket,
                    video_ct,
                    "private, max-age=3600",
                    &bytes,
                    head_only,
                    keep_alive,
                )
                .await
            }
            Err(e) => {
                let (code, reason) = sabr_error_status(&e);
                write_status_only(socket, code, reason, &format!("SABR init: {e}"), keep_alive)
                    .await
            }
        },
        ["video", "seg", number] => {
            let Ok(sequence) = number.parse::<i32>() else {
                return write_status_only(
                    socket,
                    400,
                    "Bad Request",
                    "Bad segment number",
                    keep_alive,
                )
                .await;
            };
            match engine.get_segment(SabrTrack::Video, sequence).await {
                Ok(bytes) => {
                    write_full_body(socket, video_ct, "no-store", &bytes, head_only, keep_alive)
                        .await
                }
                Err(e) => {
                    let (code, reason) = sabr_error_status(&e);
                    debug!(session = %session_id, seq = sequence, error = %e, "sabr_segment_unavailable");
                    write_status_only(socket, code, reason, &format!("SABR seg: {e}"), keep_alive)
                        .await
                }
            }
        }
        ["audio", key, "init"] => {
            if !engine.set_active_audio(key).await {
                return write_status_only(
                    socket,
                    404,
                    "Not Found",
                    "Unknown audio track",
                    keep_alive,
                )
                .await;
            }
            match engine.get_init(SabrTrack::Audio).await {
                Ok(bytes) => {
                    write_full_body(
                        socket,
                        audio_ct(key),
                        "private, max-age=3600",
                        &bytes,
                        head_only,
                        keep_alive,
                    )
                    .await
                }
                Err(e) => {
                    let (code, reason) = sabr_error_status(&e);
                    write_status_only(socket, code, reason, &format!("SABR init: {e}"), keep_alive)
                        .await
                }
            }
        }
        ["audio", key, "seg", number] => {
            if !engine.set_active_audio(key).await {
                return write_status_only(
                    socket,
                    404,
                    "Not Found",
                    "Unknown audio track",
                    keep_alive,
                )
                .await;
            }
            let Ok(sequence) = number.parse::<i32>() else {
                return write_status_only(
                    socket,
                    400,
                    "Bad Request",
                    "Bad segment number",
                    keep_alive,
                )
                .await;
            };
            engine.ensure_audio_segment(sequence).await;
            match engine.get_segment(SabrTrack::Audio, sequence).await {
                Ok(bytes) => {
                    write_full_body(
                        socket,
                        audio_ct(key),
                        "no-store",
                        &bytes,
                        head_only,
                        keep_alive,
                    )
                    .await
                }
                Err(e) => {
                    let (code, reason) = sabr_error_status(&e);
                    debug!(session = %session_id, key, seq = sequence, error = %e, "sabr_segment_unavailable");
                    write_status_only(socket, code, reason, &format!("SABR seg: {e}"), keep_alive)
                        .await
                }
            }
        }
        ["health"] => {
            let state = engine.debug_state().await;
            let json = serde_json::to_string(&state).unwrap_or_else(|_| "{}".to_string());
            write_full_body(
                socket,
                "application/json",
                "no-store",
                json.as_bytes(),
                head_only,
                keep_alive,
            )
            .await
        }
        _ => write_status_only(socket, 404, "Not Found", "Unknown SABR route", keep_alive).await,
    }
}

#[cfg(test)]
mod range_recovery_tests {
    use super::valid_resume_range;
    use super::{StreamLink, StreamSession, StreamSessionKind, StreamingManager, relay_remote};
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    async fn interrupted_relay(resume_response: &'static [u8]) -> (std::io::Result<bool>, Vec<u8>) {
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/media", upstream.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for (index, response) in [
                b"HTTP/1.1 206 Partial Content\r\nContent-Length: 6\r\nContent-Range: bytes 0-5/6\r\nConnection: close\r\n\r\nabc".as_slice(),
                resume_response,
            ].into_iter().enumerate() {
                let (mut socket, _) = upstream.accept().await.unwrap();
                let mut request = Vec::new();
                loop {
                    let mut bytes = [0; 1024];
                    let count = socket.read(&mut bytes).await.unwrap();
                    assert!(count > 0);
                    request.extend_from_slice(&bytes[..count]);
                    if request.windows(4).any(|part| part == b"\r\n\r\n") { break; }
                }
                if index == 1 {
                    assert!(String::from_utf8_lossy(&request).to_lowercase().contains("range: bytes=3-5"));
                }
                socket.write_all(response).await.unwrap();
            }
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut downstream = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (mut socket, _) = listener.accept().await.unwrap();
        let relay = tokio::spawn(async move {
            let (manager, _) = StreamingManager::new();
            let session = StreamSession {
                kind: StreamSessionKind::Remote {
                    remote_url: url.clone(),
                },
                content_type: "audio/mp4".into(),
                registered_at: 0,
                expires_at: u64::MAX,
                user_agent: "test".into(),
                video_id: None,
            };
            relay_remote(
                &mut socket,
                &reqwest::Client::new(),
                &manager,
                &session,
                &url,
                Some("bytes=0-5"),
                "/stream/test",
                false,
                false,
            )
            .await
        });
        let mut received = Vec::new();
        downstream.read_to_end(&mut received).await.unwrap();
        server.await.unwrap();
        let result = relay.await.unwrap();
        let body_start = received
            .windows(4)
            .position(|part| part == b"\r\n\r\n")
            .unwrap()
            + 4;
        (result, received[body_start..].to_vec())
    }

    /// Relay one upstream exchange per entry, pausing `pause` before writing
    /// the bytes that follow each entry's split point.
    async fn slow_relay(
        content_type: &'static str,
        responses: Vec<(&'static [u8], std::time::Duration, &'static [u8])>,
    ) -> (std::io::Result<bool>, Vec<u8>) {
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/media", upstream.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for (head, pause, tail) in responses {
                let (mut socket, _) = upstream.accept().await.unwrap();
                let mut request = [0; 2048];
                let _ = socket.read(&mut request).await.unwrap();
                socket.write_all(head).await.unwrap();
                tokio::time::sleep(pause).await;
                let _ = socket.write_all(tail).await;
            }
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut downstream = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (mut socket, _) = listener.accept().await.unwrap();
        let relay = tokio::spawn(async move {
            let (manager, _) = StreamingManager::new();
            let session = StreamSession {
                kind: StreamSessionKind::Remote {
                    remote_url: url.clone(),
                },
                content_type: content_type.into(),
                registered_at: 0,
                expires_at: u64::MAX,
                user_agent: "test".into(),
                video_id: None,
            };
            relay_remote(
                &mut socket,
                &reqwest::Client::new(),
                &manager,
                &session,
                &url,
                Some("bytes=0-5"),
                "/stream/test",
                false,
                false,
            )
            .await
        });
        let mut received = Vec::new();
        downstream.read_to_end(&mut received).await.unwrap();
        let result = relay.await.unwrap();
        server.abort();
        let body_start = received
            .windows(4)
            .position(|part| part == b"\r\n\r\n")
            .unwrap()
            + 4;
        (result, received[body_start..].to_vec())
    }

    #[tokio::test]
    async fn resumes_a_stalled_media_body_at_the_next_byte() {
        let stall = super::MEDIA_STALL_TIMEOUT * 3;
        let (result, body) = slow_relay(
            "audio/mp4",
            vec![
                (
                    b"HTTP/1.1 206 Partial Content\r\nContent-Length: 6\r\nContent-Range: bytes 0-5/6\r\n\r\nabc",
                    stall,
                    b"",
                ),
                (
                    b"HTTP/1.1 206 Partial Content\r\nContent-Length: 3\r\nContent-Range: bytes 3-5/6\r\nConnection: close\r\n\r\ndef",
                    std::time::Duration::ZERO,
                    b"",
                ),
            ],
        )
        .await;
        assert!(result.is_ok());
        assert_eq!(body, b"abcdef");
    }

    #[test]
    fn artwork_is_served_from_its_own_origin() {
        let (manager, listeners) = StreamingManager::new();
        assert_ne!(manager.get_port(), manager.get_image_port());
        assert_eq!(
            listeners.images.local_addr().unwrap().port(),
            manager.get_image_port()
        );
    }

    #[tokio::test]
    async fn restarts_a_full_response_that_dropped_before_any_bytes() {
        let (result, body) = slow_relay(
            "image/jpeg",
            vec![
                (
                    b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\n",
                    std::time::Duration::ZERO,
                    b"",
                ),
                (
                    b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nabcdef",
                    std::time::Duration::ZERO,
                    b"",
                ),
            ],
        )
        .await;
        assert!(result.is_ok());
        assert_eq!(body, b"abcdef");
    }

    #[tokio::test]
    async fn relays_a_compressed_playlist_with_its_encoding() {
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/playlist", upstream.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = upstream.accept().await.unwrap();
            let mut request = [0; 2048];
            let count = socket.read(&mut request).await.unwrap();
            socket
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Encoding: gzip\r\nContent-Length: 4\r\nConnection: close\r\n\r\n\x1f\x8b\x08\x00")
                .await
                .unwrap();
            String::from_utf8_lossy(&request[..count]).to_lowercase()
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut downstream = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (mut socket, _) = listener.accept().await.unwrap();
        let relay = tokio::spawn(async move {
            let (manager, _) = StreamingManager::new();
            let session = StreamSession {
                kind: StreamSessionKind::Remote {
                    remote_url: url.clone(),
                },
                content_type: "application/vnd.apple.mpegurl".into(),
                registered_at: 0,
                expires_at: u64::MAX,
                user_agent: "test".into(),
                video_id: None,
            };
            let client = reqwest::Client::builder()
                .no_gzip()
                .no_brotli()
                .no_deflate()
                .build()
                .unwrap();
            relay_remote(
                &mut socket,
                &client,
                &manager,
                &session,
                &url,
                None,
                "/stream/test",
                false,
                false,
            )
            .await
        });
        let mut received = Vec::new();
        downstream.read_to_end(&mut received).await.unwrap();
        relay.await.unwrap().unwrap();
        assert!(server.await.unwrap().contains("accept-encoding: gzip"));
        let body_start = received
            .windows(4)
            .position(|part| part == b"\r\n\r\n")
            .unwrap()
            + 4;
        let head = String::from_utf8_lossy(&received[..body_start]);
        assert!(head.contains("Content-Encoding: gzip\r\n"));
        assert_eq!(&received[body_start..], b"\x1f\x8b\x08\x00");
    }

    #[test]
    fn only_text_sessions_ask_for_compression() {
        for text in [
            "application/vnd.apple.mpegurl",
            "application/x-mpegURL",
            "application/dash+xml",
            "text/vtt",
        ] {
            assert_eq!(super::upstream_accept_encoding(text), "gzip");
        }
        for media in ["video/mp4", "audio/webm", "image/jpeg"] {
            assert_eq!(super::upstream_accept_encoding(media), "identity");
        }
    }

    #[tokio::test]
    async fn waits_out_a_slow_playlist_instead_of_failing_it() {
        // Longer than the media stall window: a live playlist on a congested
        // link must still arrive whole.
        let pause = super::MEDIA_STALL_TIMEOUT * 3;
        let (result, body) = slow_relay(
            "application/vnd.apple.mpegurl",
            vec![(
                b"HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nContent-Length: 6\r\nConnection: close\r\n\r\n#EX",
                pause,
                b"TM3",
            )],
        )
        .await;
        assert!(result.is_ok());
        assert_eq!(body, b"#EXTM3");
    }

    /// Serves `/walled` as googlevideo serves a walled client: three bytes, a dropped
    /// connection, then refusals. `/open` serves any range of the same six bytes.
    async fn walled_upstream() -> (String, Arc<Mutex<Vec<String>>>) {
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", upstream.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        tokio::spawn(async move {
            let mut served_walled = false;
            loop {
                let (mut socket, _) = upstream.accept().await.unwrap();
                let mut request = Vec::new();
                while !request.windows(4).any(|part| part == b"\r\n\r\n") {
                    let mut bytes = [0; 1024];
                    let count = socket.read(&mut bytes).await.unwrap();
                    request.extend_from_slice(&bytes[..count]);
                }
                let request = String::from_utf8_lossy(&request).to_lowercase();
                let line = |name: &str| {
                    request
                        .lines()
                        .find_map(|line| line.strip_prefix(name))
                        .unwrap_or_default()
                        .trim()
                        .to_string()
                };
                let path = request.split_whitespace().nth(1).unwrap_or_default();
                let range = line("range:");
                log.lock().unwrap().push(format!(
                    "{} {range} {}",
                    path.split('?').next().unwrap(),
                    line("user-agent:")
                ));
                let response = if path.starts_with("/open") {
                    let start: usize = range
                        .trim_start_matches("bytes=")
                        .split('-')
                        .next()
                        .unwrap()
                        .parse()
                        .unwrap();
                    let body = &"abcdef"[start..];
                    format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {start}-5/6\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    )
                } else if !std::mem::replace(&mut served_walled, true) {
                    "HTTP/1.1 206 Partial Content\r\nContent-Length: 6\r\nContent-Range: bytes 0-5/6\r\nConnection: close\r\n\r\nabc".to_string()
                } else {
                    "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        .to_string()
                };
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });
        (base, seen)
    }

    async fn relay_once(manager: &StreamingManager, session: &StreamSession, url: &str) -> Vec<u8> {
        relay_range(manager, session, url, "bytes=0-5").await
    }

    async fn relay_range(
        manager: &StreamingManager,
        session: &StreamSession,
        url: &str,
        range: &str,
    ) -> Vec<u8> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut downstream = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (mut socket, _) = listener.accept().await.unwrap();
        let (manager, session, url, range) = (
            manager.clone(),
            session.clone(),
            url.to_string(),
            range.to_string(),
        );
        let relay = tokio::spawn(async move {
            relay_remote(
                &mut socket,
                &reqwest::Client::new(),
                &manager,
                &session,
                &url,
                Some(&range),
                "/stream/test",
                false,
                false,
            )
            .await
        });
        let mut received = Vec::new();
        downstream.read_to_end(&mut received).await.unwrap();
        relay.await.unwrap().unwrap();
        let body_start = received
            .windows(4)
            .position(|part| part == b"\r\n\r\n")
            .unwrap()
            + 4;
        received[body_start..].to_vec()
    }

    #[tokio::test]
    async fn a_refused_link_continues_on_the_same_file_at_the_same_byte() {
        let (base, seen) = walled_upstream().await;
        let walled = format!("{base}/walled?c=VISIONOS&itag=140&lmt=7&clen=6");
        let open = format!("{base}/open?c=TVHTML5&itag=140&lmt=7&clen=6");
        let (manager, _) = StreamingManager::new();
        manager.set_link_resolver(Arc::new(move |video_id| {
            assert_eq!(video_id, "vid");
            let links = vec![StreamLink::new(open.clone(), "tv".into())];
            Box::pin(async move { Some(links) })
        }));
        let session = StreamSession {
            kind: StreamSessionKind::Remote {
                remote_url: walled.clone(),
            },
            content_type: "audio/mp4".into(),
            registered_at: 0,
            expires_at: u64::MAX,
            user_agent: "vision".into(),
            video_id: Some("vid".into()),
        };

        assert_eq!(relay_once(&manager, &session, &walled).await, b"abcdef");
        assert_eq!(
            *seen.lock().unwrap(),
            [
                "/walled bytes=0-5 vision",
                "/walled bytes=3-5 vision",
                "/open bytes=3-5 tv"
            ]
        );

        // The next request for the file goes straight to the link that serves it.
        seen.lock().unwrap().clear();
        assert_eq!(relay_once(&manager, &session, &walled).await, b"abcdef");
        assert_eq!(*seen.lock().unwrap(), ["/open bytes=0-5 tv"]);
    }

    #[tokio::test]
    async fn a_large_segment_is_fetched_in_slices_and_relayed_exactly() {
        let total = (super::MEDIA_RANGE_CHUNK_BYTES * 2 + 123) as usize;
        let body: Vec<u8> = (0..total).map(|index| (index % 251) as u8).collect();
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!(
            "http://{}/media?c=VISIONOS&itag=313&lmt=7&clen={total}",
            upstream.local_addr().unwrap()
        );
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let served = body.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = upstream.accept().await else {
                    return;
                };
                let mut request = Vec::new();
                while !request.windows(4).any(|part| part == b"\r\n\r\n") {
                    let mut bytes = [0; 1024];
                    let count = socket.read(&mut bytes).await.unwrap();
                    if count == 0 {
                        break;
                    }
                    request.extend_from_slice(&bytes[..count]);
                }
                let request = String::from_utf8_lossy(&request).to_lowercase();
                let range = request
                    .lines()
                    .find_map(|line| line.strip_prefix("range:"))
                    .unwrap_or_default()
                    .trim()
                    .to_string();
                log.lock().unwrap().push(range.clone());
                let (start, end) = range
                    .trim_start_matches("bytes=")
                    .split_once('-')
                    .map(|(start, end)| {
                        (
                            start.parse::<usize>().unwrap(),
                            end.parse::<usize>().unwrap(),
                        )
                    })
                    .unwrap();
                let slice = &served[start..=end];
                let head = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Length: {}\r\nContent-Range: bytes {start}-{end}/{total}\r\nConnection: close\r\n\r\n",
                    slice.len()
                );
                socket.write_all(head.as_bytes()).await.unwrap();
                socket.write_all(slice).await.unwrap();
            }
        });

        let (manager, _) = StreamingManager::new();
        let session = StreamSession {
            kind: StreamSessionKind::Remote {
                remote_url: url.clone(),
            },
            content_type: "video/webm".into(),
            registered_at: 0,
            expires_at: u64::MAX,
            user_agent: "vision".into(),
            video_id: Some("vid".into()),
        };
        let received =
            relay_range(&manager, &session, &url, &format!("bytes=0-{}", total - 1)).await;
        assert_eq!(received, body);
        let chunk = super::MEDIA_RANGE_CHUNK_BYTES;
        assert_eq!(
            *seen.lock().unwrap(),
            [
                format!("bytes=0-{}", chunk - 1),
                format!("bytes={chunk}-{}", chunk * 2 - 1),
                format!("bytes={}-{}", chunk * 2, total - 1),
            ]
        );
    }

    #[tokio::test]
    async fn a_dead_host_continues_on_the_same_file_from_another_host() {
        // A port with nothing listening: the connect fails the way the dead
        // googlevideo edge failed, before any response headers.
        let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead_port = dead_listener.local_addr().unwrap().port();
        drop(dead_listener);
        let dead = format!("http://127.0.0.1:{dead_port}/media?c=VISIONOS&itag=313&lmt=7&clen=6");

        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let open = format!(
            "http://localhost:{}/open?c=TVHTML5&itag=313&lmt=7&clen=6",
            upstream.local_addr().unwrap().port()
        );
        tokio::spawn(async move {
            let (mut socket, _) = upstream.accept().await.unwrap();
            let mut request = [0; 2048];
            let _ = socket.read(&mut request).await.unwrap();
            socket
                .write_all(
                    b"HTTP/1.1 206 Partial Content\r\nContent-Length: 6\r\nContent-Range: bytes 0-5/6\r\nConnection: close\r\n\r\nabcdef",
                )
                .await
                .unwrap();
        });

        let (manager, _) = StreamingManager::new();
        manager.set_link_resolver(Arc::new(move |video_id| {
            assert_eq!(video_id, "vid");
            let links = vec![StreamLink::new(open.clone(), "tv".into())];
            Box::pin(async move { Some(links) })
        }));
        let session = StreamSession {
            kind: StreamSessionKind::Remote {
                remote_url: dead.clone(),
            },
            content_type: "video/webm".into(),
            registered_at: 0,
            expires_at: u64::MAX,
            user_agent: "vision".into(),
            video_id: Some("vid".into()),
        };

        assert_eq!(relay_once(&manager, &session, &dead).await, b"abcdef");
    }

    #[tokio::test]
    async fn reconnects_at_the_next_byte_without_duplicate_audio() {
        let (result, body) = interrupted_relay(b"HTTP/1.1 206 Partial Content\r\nContent-Length: 3\r\nContent-Range: bytes 3-5/6\r\nConnection: close\r\n\r\ndef").await;
        assert!(result.is_ok());
        assert_eq!(body, b"abcdef");
    }

    #[tokio::test]
    async fn refuses_to_append_an_ignored_resume_range() {
        let (result, body) = interrupted_relay(
            b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\nabcdef",
        )
        .await;
        assert!(result.is_err());
        assert_eq!(body, b"abc");
    }

    #[test]
    fn accepts_only_the_exact_remaining_partial_response() {
        assert!(valid_resume_range(
            206,
            Some("bytes 100-199/200"),
            100,
            Some(199)
        ));
        assert!(!valid_resume_range(200, None, 100, Some(199)));
        assert!(!valid_resume_range(
            206,
            Some("bytes 0-199/200"),
            100,
            Some(199)
        ));
        assert!(!valid_resume_range(
            206,
            Some("bytes 100-198/200"),
            100,
            Some(199)
        ));
        assert!(!valid_resume_range(
            403,
            Some("bytes 100-199/200"),
            100,
            Some(199)
        ));
        assert!(!valid_resume_range(
            206,
            Some("bytes 100-200/200"),
            100,
            None
        ));
    }
}

#[cfg(test)]
mod session_expiry_tests {
    use super::{UNDATED_SESSION_SECS, remote_session_expiry};

    #[test]
    fn a_session_lives_as_long_as_its_url() {
        let url = "https://rr1.googlevideo.com/videoplayback?expire=30000&c=VISIONOS";
        assert_eq!(remote_session_expiry(url, 1000), 30000);
    }

    #[test]
    fn an_undated_or_expired_url_gets_six_hours() {
        let undated = "https://example.com/manifest.mpd";
        assert_eq!(
            remote_session_expiry(undated, 1000),
            1000 + UNDATED_SESSION_SECS
        );
        let expired = "https://rr1.googlevideo.com/videoplayback?expire=500";
        assert_eq!(
            remote_session_expiry(expired, 1000),
            1000 + UNDATED_SESSION_SECS
        );
    }
}

#[cfg(test)]
mod local_session_tests {
    use super::StreamingManager;
    use std::path::Path;

    #[test]
    fn a_folder_leaving_the_library_stops_its_sessions_only() {
        let (manager, _) = StreamingManager::new();
        manager.register_local_session(
            "a".into(),
            "/music/hidden/a.mp3".into(),
            "audio/mpeg".into(),
        );
        manager.register_local_session("b".into(), "/music/kept/b.mp3".into(), "audio/mpeg".into());
        manager.register_local_session(
            "c".into(),
            "/music/hidden2/c.mp3".into(),
            "audio/mpeg".into(),
        );
        manager.revoke_local_sessions_under(Path::new("/music/hidden"));
        assert!(manager.get_session("a").is_none());
        assert!(manager.get_session("b").is_some());
        assert!(manager.get_session("c").is_some());
    }
}

#[cfg(test)]
mod keep_alive_tests {
    use super::{
        StreamSession, StreamSessionKind, StreamingManager, handle_connection, parse_head,
        range_in_url, relay_remote,
    };
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    #[test]
    fn a_bounded_googlevideo_range_rides_in_the_url() {
        assert_eq!(
            range_in_url(
                "https://rr1---sn.googlevideo.com/videoplayback?id=abc&itag=137&clen=1000",
                100,
                199
            )
            .as_deref(),
            Some(
                "https://rr1---sn.googlevideo.com/videoplayback?id=abc&itag=137&clen=1000&range=100-199"
            )
        );
        // An existing range parameter is replaced, not duplicated.
        assert_eq!(
            range_in_url(
                "https://rr1.googlevideo.com/videoplayback?range=0-9&id=abc",
                10,
                19
            )
            .as_deref(),
            Some("https://rr1.googlevideo.com/videoplayback?id=abc&range=10-19")
        );
        // Other hosts keep the Range header; so do impossible ranges.
        assert_eq!(range_in_url("https://i.ytimg.com/vi/x/hq.jpg", 0, 9), None);
        assert_eq!(
            range_in_url("https://rr1.googlevideo.com/videoplayback", 19, 10),
            None
        );
    }

    #[test]
    fn keep_alive_follows_the_http_version_and_connection_header() {
        let head = parse_head(b"GET /stream/x HTTP/1.1\r\nHost: 127.0.0.1").unwrap();
        assert!(head.keep_alive && !head.has_body);
        let head = parse_head(b"GET /stream/x HTTP/1.1\r\nConnection: close").unwrap();
        assert!(!head.keep_alive);
        let head = parse_head(b"GET /stream/x HTTP/1.0").unwrap();
        assert!(!head.keep_alive);
        let head = parse_head(b"POST /ytresult HTTP/1.1\r\nContent-Length: 3").unwrap();
        assert!(head.has_body);
    }

    async fn read_response(socket: &mut TcpStream) -> String {
        let mut received = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            let count = socket.read(&mut chunk).await.unwrap();
            assert!(count > 0, "connection closed mid-response");
            received.extend_from_slice(&chunk[..count]);
            let text = String::from_utf8_lossy(&received).into_owned();
            if let Some(head_end) = text.find("\r\n\r\n") {
                let length = text[..head_end]
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .and_then(|value| value.trim().parse::<usize>().ok())
                    })
                    .unwrap_or(0);
                if received.len() >= head_end + 4 + length {
                    return text;
                }
            }
        }
    }

    #[tokio::test]
    async fn one_connection_serves_two_segment_requests() {
        let (manager, _listeners) = StreamingManager::new();
        manager.register_inline_session(
            "tok".to_string(),
            b"hello".to_vec(),
            "text/plain".to_string(),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (socket, _) = listener.accept().await.unwrap();
            handle_connection(socket, manager, reqwest::Client::new())
                .await
                .unwrap();
        });
        let mut client = TcpStream::connect(address).await.unwrap();
        for _ in 0..2 {
            client
                .write_all(b"GET /stream/tok HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n")
                .await
                .unwrap();
            let response = read_response(&mut client).await;
            assert!(response.contains("Connection: keep-alive"), "{response}");
            assert!(response.ends_with("hello"), "{response}");
        }
        drop(client);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn an_upstream_body_without_length_is_chunked_downstream() {
        let upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/live", upstream.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = upstream.accept().await.unwrap();
            let mut request = [0u8; 2048];
            let _ = socket.read(&mut request).await.unwrap();
            socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Type: application/vnd.apple.mpegurl\r\nTransfer-Encoding: chunked\r\n\r\n3\r\n#EX\r\n0\r\n\r\n",
                )
                .await
                .unwrap();
        });
        let (manager, _listeners) = StreamingManager::new();
        let session = StreamSession {
            kind: StreamSessionKind::Remote {
                remote_url: url.clone(),
            },
            content_type: "application/vnd.apple.mpegurl".to_string(),
            registered_at: 0,
            expires_at: 0,
            user_agent: "test".to_string(),
            video_id: None,
        };
        let downstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let downstream_address = downstream_listener.local_addr().unwrap();
        let relay = tokio::spawn(async move {
            let (mut socket, _) = downstream_listener.accept().await.unwrap();
            relay_remote(
                &mut socket,
                &reqwest::Client::new(),
                &manager,
                &session,
                &url,
                None,
                "/proxy/test",
                false,
                true,
            )
            .await
        });
        let mut downstream = TcpStream::connect(downstream_address).await.unwrap();
        let mut received = Vec::new();
        downstream.read_to_end(&mut received).await.unwrap();
        let text = String::from_utf8_lossy(&received);
        assert!(text.contains("Transfer-Encoding: chunked"), "{text}");
        assert!(text.contains("Connection: keep-alive"), "{text}");
        assert!(text.ends_with("3\r\n#EX\r\n0\r\n\r\n"), "{text}");
        assert!(relay.await.unwrap().unwrap());
        server.await.unwrap();
    }
}
