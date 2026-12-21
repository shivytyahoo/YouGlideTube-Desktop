// Codec- and browser-aware SABR format selection. SABR is only the healing
// fallback behind Lite's three direct clients, and inside it the selection
// follows Lite's ladder rule among the families this machine can decode:
// AV1 first, then VP9, then AVC, lightest stream in the family; AAC audio
// first. The frontend reports what it can decode; without that report the
// safe Chromium baseline (H.264) stands.
use crate::streaming::codec::VideoCodecFamily;

#[derive(Debug, Clone, Default)]
pub struct SabrFormat {
    pub itag: i32,
    pub last_modified: u64,
    pub xtags: Option<String>,
    pub mime_type: String,
    pub bitrate: u64,
    pub width: u64,
    pub height: u64,
    pub fps: u64,
    pub approx_duration_ms: u64,
    pub is_audio: bool,
    pub audio_track_id: Option<String>,
    pub audio_track_name: Option<String>,
    pub audio_is_default: bool,
}

impl SabrFormat {
    // The container/codec family, used both for selection and DASH codecs.
    pub fn is_webm(&self) -> bool {
        self.mime_type.contains("webm")
    }
    pub fn is_mp4(&self) -> bool {
        self.mime_type.contains("mp4")
    }
    pub fn is_av1(&self) -> bool {
        VideoCodecFamily::from_mime(&self.mime_type) == VideoCodecFamily::Av1
    }
    pub fn is_vp9(&self) -> bool {
        VideoCodecFamily::from_mime(&self.mime_type) == VideoCodecFamily::Vp9
    }
    pub fn is_h264(&self) -> bool {
        VideoCodecFamily::from_mime(&self.mime_type) == VideoCodecFamily::H264
    }
}

// What the playback surface (browser) can decode. Defaults are the universally
// safe Chromium baseline (H.264 + AAC/Opus); the frontend refines this.
#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodecSupport {
    pub h264: bool,
    pub vp9: bool,
    pub av1: bool,
    pub allow_webm_video: bool,
}

impl Default for CodecSupport {
    fn default() -> Self {
        Self {
            h264: true,
            vp9: false,
            av1: false,
            allow_webm_video: false,
        }
    }
}

impl CodecSupport {
    fn allows_video(&self, f: &SabrFormat) -> bool {
        if f.is_av1() {
            return self.av1;
        }
        if f.is_vp9() {
            return self.vp9 && (self.allow_webm_video || f.is_mp4());
        }
        if f.is_h264() {
            return self.h264;
        }
        // Unknown codec: only allow if H.264 is the fallback baseline.
        self.h264
    }
}

#[derive(Debug, Clone)]
pub struct SelectedFormats {
    pub audio: SabrFormat,
    pub video: SabrFormat,
}

#[derive(Debug, Clone)]
pub struct SabrAudioTrack {
    pub key: String,
    pub lang: String,
    pub label: String,
    pub is_default: bool,
    pub format: SabrFormat,
}

fn lang_from_track_id(id: &str) -> String {
    id.rsplit_once('.')
        .map(|(pre, _)| pre)
        .unwrap_or(id)
        .to_string()
}

fn sanitize_key(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' {
                c.to_ascii_lowercase()
            } else {
                '-'
            }
        })
        .collect()
}

fn lang_label(code: &str) -> String {
    let base = code.split('-').next().unwrap_or(code);
    let name = match base {
        "en" => "English",
        "ar" => "Arabic",
        "bn" => "Bengali",
        "zh" => "Chinese",
        "fr" => "French",
        "de" => "German",
        "hi" => "Hindi",
        "id" => "Indonesian",
        "it" => "Italian",
        "ja" => "Japanese",
        "ko" => "Korean",
        "ml" => "Malayalam",
        "mr" => "Marathi",
        "pl" => "Polish",
        "pa" => "Punjabi",
        "ru" => "Russian",
        "es" => "Spanish",
        "ta" => "Tamil",
        "te" => "Telugu",
        "th" => "Thai",
        "tr" => "Turkish",
        "vi" => "Vietnamese",
        "pt" => "Portuguese",
        "nl" => "Dutch",
        "uk" => "Ukrainian",
        "ro" => "Romanian",
        "hu" => "Hungarian",
        "cs" => "Czech",
        _ => return code.to_string(),
    };
    name.to_string()
}

pub fn derive_audio_tracks(formats: &[SabrFormat]) -> Vec<SabrAudioTrack> {
    use std::collections::HashMap;
    let mut by_lang: HashMap<String, SabrFormat> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for f in formats.iter().filter(|f| f.is_audio) {
        let lang = match f.audio_track_id.as_deref() {
            Some(id) if !id.is_empty() => lang_from_track_id(id),
            _ => "und".to_string(),
        };
        // AAC first (Lite's audio rule), then the highest bitrate.
        let better = |a: &SabrFormat, b: &SabrFormat| {
            let aac = |x: &SabrFormat| x.mime_type.contains("mp4a");
            match (aac(a), aac(b)) {
                (true, false) => true,
                (false, true) => false,
                _ => a.bitrate >= b.bitrate,
            }
        };
        match by_lang.get(&lang) {
            Some(existing) if better(existing, f) => {}
            _ => {
                if !by_lang.contains_key(&lang) {
                    order.push(lang.clone());
                }
                by_lang.insert(lang.clone(), f.clone());
            }
        }
    }

    let mut tracks: Vec<SabrAudioTrack> = order
        .into_iter()
        .map(|lang| {
            let format = by_lang.remove(&lang).unwrap();
            let is_default = format.audio_is_default;
            let label = format
                .audio_track_name
                .clone()
                .filter(|s| !s.is_empty())
                .unwrap_or_else(|| {
                    if is_default {
                        format!("{} (original)", lang_label(&lang))
                    } else {
                        lang_label(&lang)
                    }
                });
            SabrAudioTrack {
                key: sanitize_key(&lang),
                label,
                lang: lang.clone(),
                is_default,
                format,
            }
        })
        .collect();

    // De-duplicate keys (two langs sanitizing to the same key) by suffixing.
    let mut seen = std::collections::HashSet::new();
    for (idx, t) in tracks.iter_mut().enumerate() {
        if !seen.insert(t.key.clone()) {
            t.key = format!("{}-{idx}", t.key);
            seen.insert(t.key.clone());
        }
    }

    tracks.sort_by(|a, b| {
        b.is_default
            .cmp(&a.is_default)
            .then_with(|| a.label.cmp(&b.label))
    });
    tracks
}

// Choose the best audio format: AAC first (Lite's rule — Opus only when
// the track has no AAC), then the highest bitrate.
pub fn select_audio(formats: &[SabrFormat]) -> Option<&SabrFormat> {
    let audio: Vec<&SabrFormat> = formats.iter().filter(|f| f.is_audio).collect();
    if audio.is_empty() {
        return None;
    }
    let aac: Vec<&SabrFormat> = audio
        .iter()
        .copied()
        .filter(|f| f.mime_type.contains("mp4a"))
        .collect();
    let pool = if aac.is_empty() { audio } else { aac };
    pool.into_iter().max_by_key(|f| f.bitrate)
}

// Choose the best video format under codec constraints and an optional target
// height. `target_height == None` means "auto" (highest supported).
pub fn select_video(
    formats: &[SabrFormat],
    target_height: Option<u64>,
    support: CodecSupport,
) -> Option<&SabrFormat> {
    let mut candidates: Vec<&SabrFormat> = formats
        .iter()
        .filter(|f| !f.is_audio && support.allows_video(f))
        .collect();
    if candidates.is_empty() {
        return None;
    }

    // Lite's family preference among decodable families, then the lightest
    // stream in that family at the rung.
    let codec_rank =
        |f: &SabrFormat| -> u8 { VideoCodecFamily::from_mime(&f.mime_type).lite_rank() };
    let rung = |f: &SabrFormat| {
        if f.width > 0 && f.height > 0 {
            f.width.min(f.height)
        } else {
            f.height
        }
    };

    match target_height {
        None => {
            // Auto: highest rung, then Lite family rank, then lightest.
            candidates.sort_by(|a, b| {
                rung(b)
                    .cmp(&rung(a))
                    .then_with(|| codec_rank(a).cmp(&codec_rank(b)))
                    .then_with(|| a.bitrate.cmp(&b.bitrate))
            });
            candidates.into_iter().next()
        }
        Some(target) => {
            // Nearest rung, then Lite family rank, then lightest.
            candidates.sort_by(|a, b| {
                let da = rung(a).abs_diff(target);
                let db = rung(b).abs_diff(target);
                da.cmp(&db)
                    .then_with(|| codec_rank(a).cmp(&codec_rank(b)))
                    .then_with(|| a.bitrate.cmp(&b.bitrate))
            });
            candidates.into_iter().next()
        }
    }
}

// Pick a coherent audio+video pair.
pub fn select_formats(
    formats: &[SabrFormat],
    target_height: Option<u64>,
    support: CodecSupport,
) -> Option<SelectedFormats> {
    let audio = select_audio(formats)?.clone();
    let video = select_video(formats, target_height, support)?.clone();
    Some(SelectedFormats { audio, video })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn audio(itag: i32, mime: &str, bitrate: u64) -> SabrFormat {
        SabrFormat {
            itag,
            last_modified: 1,
            mime_type: mime.into(),
            bitrate,
            is_audio: true,
            ..Default::default()
        }
    }
    fn video(itag: i32, mime: &str, height: u64, bitrate: u64) -> SabrFormat {
        SabrFormat {
            itag,
            last_modified: 1,
            mime_type: mime.into(),
            bitrate,
            width: height * 16 / 9,
            height,
            fps: 30,
            is_audio: false,
            ..Default::default()
        }
    }

    #[test]
    fn prefers_aac_audio() {
        let formats = vec![
            audio(140, "audio/mp4; codecs=\"mp4a.40.2\"", 130_000),
            audio(251, "audio/webm; codecs=\"opus\"", 140_000),
        ];
        assert_eq!(select_audio(&formats).unwrap().itag, 140);
    }

    #[test]
    fn lite_family_order_and_lightest_win_when_supported() {
        let support = CodecSupport {
            h264: true,
            vp9: true,
            av1: true,
            allow_webm_video: true,
        };
        let formats = vec![
            video(137, "video/mp4; codecs=\"avc1.640028\"", 1080, 4_000_000),
            video(248, "video/webm; codecs=\"vp09.00.40.08\"", 1080, 2_500_000),
            video(399, "video/mp4; codecs=\"av01.0.08M.08\"", 1080, 1_800_000),
            video(398, "video/mp4; codecs=\"av01.0.08M.08\"", 1080, 2_200_000),
        ];
        let chosen = select_video(&formats, None, support).unwrap();
        assert_eq!(chosen.itag, 399);
    }

    #[test]
    fn falls_back_to_highest_bitrate_audio() {
        let formats = vec![
            audio(600, "audio/weird", 100_000),
            audio(601, "audio/weird", 200_000),
        ];
        assert_eq!(select_audio(&formats).unwrap().itag, 601);
    }

    #[test]
    fn auto_video_prefers_h264_at_top_res_when_only_h264_supported() {
        let formats = vec![
            video(248, "video/webm; codecs=\"vp9\"", 1080, 3_000_000),
            video(137, "video/mp4; codecs=\"avc1.640028\"", 1080, 4_000_000),
            video(136, "video/mp4; codecs=\"avc1.4d401f\"", 720, 2_000_000),
        ];
        let chosen = select_video(&formats, None, CodecSupport::default()).unwrap();
        assert_eq!(chosen.itag, 137); // vp9 excluded by default support
    }

    #[test]
    fn fixed_height_picks_nearest() {
        let formats = vec![
            video(137, "video/mp4; codecs=\"avc1\"", 1080, 4_000_000),
            video(136, "video/mp4; codecs=\"avc1\"", 720, 2_000_000),
            video(135, "video/mp4; codecs=\"avc1\"", 480, 1_000_000),
        ];
        let chosen = select_video(&formats, Some(700), CodecSupport::default()).unwrap();
        assert_eq!(chosen.height, 720);
    }

    #[test]
    fn vp9_allowed_when_supported_and_webm_enabled() {
        let support = CodecSupport {
            h264: true,
            vp9: true,
            av1: false,
            allow_webm_video: true,
        };
        let formats = vec![
            video(248, "video/webm; codecs=\"vp9\"", 1440, 6_000_000),
            video(137, "video/mp4; codecs=\"avc1\"", 1080, 4_000_000),
        ];
        let chosen = select_video(&formats, None, support).unwrap();
        assert_eq!(chosen.height, 1440); // vp9 now eligible and highest
    }

    #[test]
    fn no_video_when_nothing_supported() {
        let support = CodecSupport {
            h264: false,
            vp9: false,
            av1: false,
            allow_webm_video: false,
        };
        let formats = vec![video(137, "video/mp4; codecs=\"avc1\"", 1080, 4_000_000)];
        assert!(select_video(&formats, None, support).is_none());
    }
}
