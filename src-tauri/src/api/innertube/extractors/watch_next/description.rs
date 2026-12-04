//! The description as the watch page shows it: the text with its links, and
//! the structured panel under it (headline numbers, credited songs, the
//! creator's links). Ported from the Android app's `VideoDescriptionPage`.

use serde_json::Value;

use super::info_renderers;
use crate::api::innertube::json::rich_text::{rich_text, unwrap_redirect};
use crate::api::innertube::json::text::text_of;
use crate::api::innertube::json::thumbnail::largest_url;
use crate::models::rich_text::RichText;
use crate::models::video::{AiDisclosure, CreatorLink, DescriptionExtras, Factoid, MusicCard};

/// The description with its links. The watch answer's text can be a machine
/// translation of the player's, so its offsets only apply when both read the
/// same; otherwise the page links the plain text itself.
#[must_use]
pub fn description_rich(next: &Value, shown: Option<&str>, video_id: &str) -> Option<RichText> {
    let rich = rich_text(
        &info_renderers(next).1["attributedDescription"],
        Some(video_id),
    )?;
    (shown.is_none_or(|shown| shown == rich.text) && !rich.spans.is_empty()).then_some(rich)
}

/// The structured-description panel's items, shared by the extras and the AI
/// disclosure below. The watch page names the panel by `panelIdentifier`;
/// a reel answer names it by its identifier tag instead.
fn structured_description_items(next: &Value) -> Vec<&Value> {
    next["engagementPanels"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|panel| &panel["engagementPanelSectionListRenderer"])
        .filter(|panel| {
            panel["panelIdentifier"] == "engagement-panel-structured-description"
                || panel["identifier"]["tag"] == "engagement-panel-structured-description"
        })
        .filter_map(|panel| {
            panel["content"]["structuredDescriptionContentRenderer"]["items"].as_array()
        })
        .flatten()
        .collect()
}

#[must_use]
pub fn description_extras(next: &Value) -> DescriptionExtras {
    let items = structured_description_items(next);
    DescriptionExtras {
        factoids: items
            .iter()
            .filter_map(|item| item["videoDescriptionHeaderRenderer"]["factoid"].as_array())
            .flatten()
            .filter_map(factoid)
            .collect(),
        music: items
            .iter()
            .map(|item| &item["horizontalCardListRenderer"])
            .filter(|list| text_of(&list["header"]["richListHeaderRenderer"]["title"]).is_some())
            .filter_map(|list| list["cards"].as_array())
            .flatten()
            .filter_map(|card| music_card(&card["videoAttributeViewModel"]))
            .collect(),
        links: items
            .iter()
            .filter_map(|item| {
                item["videoDescriptionInfocardsSectionRenderer"]["creatorCustomUrlButtons"]
                    .as_array()
            })
            .flatten()
            .filter_map(|button| creator_link(&button["buttonViewModel"]))
            .collect(),
    }
}

/// A headline number. View and upload-time factoids wrap the plain one.
fn factoid(entry: &Value) -> Option<Factoid> {
    let renderer = entry.get("factoidRenderer").or_else(|| {
        entry
            .as_object()?
            .values()
            .find_map(|wrapper| wrapper["factoid"].get("factoidRenderer"))
    })?;
    Some(Factoid {
        value: text_of(&renderer["value"])?,
        label: text_of(&renderer["label"])?,
    })
}

fn music_card(card: &Value) -> Option<MusicCard> {
    Some(MusicCard {
        title: card["title"]
            .as_str()
            .filter(|title| !title.is_empty())?
            .to_string(),
        artist: card["subtitle"].as_str().map(ToOwned::to_owned),
        album: text_of(&card["secondarySubtitle"]),
        thumbnail_url: largest_url(&card["image"]["sources"]),
    })
}

/// What a "How this was made" section says. AI-made and auto-dubbed are
/// different disclosures — an auto-dubbed video is not AI-made — so each
/// section is classified on its own and never merged.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DisclosureKind {
    Ai,
    AutoDubbed,
}

/// One "How this was made" section, classified.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClassifiedDisclosure {
    pub kind: DisclosureKind,
    pub disclosure: AiDisclosure,
}

/// Every "How this was made" section in the structured description, each
/// classified. A video can carry both disclosures at once.
#[must_use]
pub fn how_this_was_made(next: &Value) -> Vec<ClassifiedDisclosure> {
    structured_description_items(next)
        .into_iter()
        .filter_map(|item| item.get("howThisWasMadeSectionViewModel"))
        .filter_map(|section| {
            let disclosure = disclosure_from_section(section)?;
            let kind = classify_disclosure(section, &disclosure)?;
            Some(ClassifiedDisclosure { kind, disclosure })
        })
        .collect()
}

/// The AI disclosure alone, when the video carries one. Auto-dubbed alone
/// is not AI: it yields `None` here.
#[must_use]
pub fn ai_disclosure(next: &Value) -> Option<AiDisclosure> {
    how_this_was_made(next)
        .into_iter()
        .find(|classified| classified.kind == DisclosureKind::Ai)
        .map(|classified| classified.disclosure)
}

/// The auto-dubbed disclosure alone, when the video carries one.
#[must_use]
pub fn auto_dubbed_disclosure(next: &Value) -> Option<AiDisclosure> {
    how_this_was_made(next)
        .into_iter()
        .find(|classified| classified.kind == DisclosureKind::AutoDubbed)
        .map(|classified| classified.disclosure)
}

/// The support answer a section's "Learn more" link points at decides what
/// it is: 15447836 is the AI disclosure, 15569972 the auto-dubbed one. With
/// no link, the English header decides; an unknown link is neither, never AI.
fn classify_disclosure(section: &Value, disclosure: &AiDisclosure) -> Option<DisclosureKind> {
    match &disclosure.learn_more_url {
        Some(url) if url.contains("/answer/15447836") => Some(DisclosureKind::Ai),
        Some(url) if url.contains("/answer/15569972") => Some(DisclosureKind::AutoDubbed),
        Some(_) => None,
        None => match text_of(&section["bodyHeader"]).as_deref() {
            Some("Made with AI") => Some(DisclosureKind::Ai),
            Some("Auto-dubbed") => Some(DisclosureKind::AutoDubbed),
            _ => None,
        },
    }
}

/// The disclosure a "How this was made" section carries, unclassified.
/// Keyed off the view-model key, never the English text, so a translated
/// answer still yields it; the label and detail are the server's own words.
fn disclosure_from_section(section: &Value) -> Option<AiDisclosure> {
    let label = text_of(&section["bodyHeader"])?;
    let body = &section["bodyText"];
    let content = text_of(body).unwrap_or_default();
    let runs: Vec<(usize, usize)> = body["commandRuns"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|run| {
            let start = run["startIndex"].as_u64()? as usize;
            let length = run["length"].as_u64()? as usize;
            Some((start, length))
        })
        .collect();
    // The linked runs (the "Learn more" tail) are the link, not the detail:
    // cut them out by character, since the server counts its offsets in
    // UTF-16 code units and the detail is plain prose.
    let detail = if runs.is_empty() {
        content.trim().to_string()
    } else {
        let chars: Vec<char> = content.chars().collect();
        let detail: String = chars
            .iter()
            .enumerate()
            .filter(|(index, _)| {
                !runs.iter().any(|(start, length)| {
                    *index >= *start && *index < start.saturating_add(*length)
                })
            })
            .map(|(_, ch)| *ch)
            .collect();
        detail.trim().to_string()
    };
    let learn_more_url = body["commandRuns"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|run| {
            let command = &run["onTap"]["innertubeCommand"];
            command["urlEndpoint"]["url"]
                .as_str()
                .or_else(|| command["commandMetadata"]["webCommandMetadata"]["url"].as_str())
                .map(unwrap_redirect)
        });
    Some(AiDisclosure {
        label,
        detail: (!detail.is_empty()).then_some(detail),
        learn_more_url,
    })
}

fn creator_link(button: &Value) -> Option<CreatorLink> {
    let command = &button["onTap"]["innertubeCommand"];
    let url = command["urlEndpoint"]["url"]
        .as_str()
        .or_else(|| command["commandMetadata"]["webCommandMetadata"]["url"].as_str())?;
    Some(CreatorLink {
        title: button["title"]
            .as_str()
            .filter(|title| !title.is_empty())?
            .to_string(),
        url: unwrap_redirect(url),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn with_panel(items: &Value) -> Value {
        json!({ "engagementPanels": [{ "engagementPanelSectionListRenderer": {
            "panelIdentifier": "engagement-panel-structured-description",
            "content": { "structuredDescriptionContentRenderer": { "items": items } }
        } }] })
    }

    #[test]
    fn factoids_songs_and_links_are_read_from_the_panel() {
        let next = with_panel(&json!([
            { "videoDescriptionHeaderRenderer": { "factoid": [
                { "factoidRenderer": { "value": { "simpleText": "19M" }, "label": { "simpleText": "Likes" } } },
                { "viewCountFactoidRenderer": { "factoid": { "factoidRenderer": {
                    "value": { "simpleText": "1,829,262,761" }, "label": { "simpleText": "Views" } } } } }
            ] } },
            { "horizontalCardListRenderer": {
                "header": { "richListHeaderRenderer": { "title": { "simpleText": "Music" } } },
                "cards": [{ "videoAttributeViewModel": {
                    "title": "Never Gonna Give You Up",
                    "subtitle": "Rick Astley",
                    "secondarySubtitle": { "content": "Whenever You Need Somebody" },
                    "image": { "sources": [{ "url": "https://yt3.googleusercontent.com/song" }] }
                } }]
            } },
            { "videoDescriptionInfocardsSectionRenderer": { "creatorCustomUrlButtons": [
                { "buttonViewModel": { "title": "Instagram", "onTap": { "innertubeCommand": { "urlEndpoint": {
                    "url": "https://www.youtube.com/redirect?event=x&q=https%3A%2F%2Fwww.instagram.com%2Frick%2F"
                } } } } }
            ] } }
        ]));
        let extras = description_extras(&next);
        assert_eq!(
            extras.factoids,
            [
                Factoid {
                    value: "19M".into(),
                    label: "Likes".into()
                },
                Factoid {
                    value: "1,829,262,761".into(),
                    label: "Views".into()
                },
            ]
        );
        assert_eq!(extras.music.len(), 1);
        assert_eq!(extras.music[0].artist.as_deref(), Some("Rick Astley"));
        assert_eq!(
            extras.music[0].album.as_deref(),
            Some("Whenever You Need Somebody")
        );
        assert_eq!(
            extras.links,
            [CreatorLink {
                title: "Instagram".into(),
                url: "https://www.instagram.com/rick/".into(),
            }]
        );
    }

    #[test]
    fn ai_disclosure_is_read_from_the_how_this_was_made_section() {
        let next = with_panel(&json!([
            { "howThisWasMadeSectionViewModel": {
                "sectionTitle": { "content": "How this was made" },
                "bodyHeader": { "content": "Made with AI" },
                "bodyText": {
                    "content": "Sounds or visuals were altered or fully generated. Learn more",
                    "commandRuns": [{ "startIndex": 51, "length": 10, "onTap": { "innertubeCommand": {
                        "urlEndpoint": { "url": "//support.google.com/youtube/answer/15447836?hl=en" }
                    } } }]
                },
                "attributionText": {}
            } }
        ]));
        assert_eq!(
            ai_disclosure(&next),
            Some(AiDisclosure {
                label: "Made with AI".into(),
                detail: Some("Sounds or visuals were altered or fully generated.".into()),
                learn_more_url: Some(
                    "https://support.google.com/youtube/answer/15447836?hl=en".into()
                ),
            })
        );
        // A video without the section carries no disclosure.
        assert_eq!(ai_disclosure(&with_panel(&json!([]))), None);
        // A section without its header is not a label.
        let headerless = with_panel(&json!([
            { "howThisWasMadeSectionViewModel": {
                "bodyText": { "content": "Sounds or visuals were altered or fully generated." }
            } }
        ]));
        assert_eq!(ai_disclosure(&headerless), None);
    }

    fn made_section(header: &str, body: &str, answer_id: Option<&str>) -> Value {
        let runs = answer_id.map(|id| {
            json!([{ "startIndex": body.len() - "Learn more".len(), "length": "Learn more".len(), "onTap": { "innertubeCommand": {
                "urlEndpoint": { "url": format!("//support.google.com/youtube/answer/{id}?hl=en") }
            } } }])
        });
        json!({ "howThisWasMadeSectionViewModel": {
            "sectionTitle": { "content": "How this was made" },
            "bodyHeader": { "content": header },
            "bodyText": { "content": format!("{body} Learn more"), "commandRuns": runs.unwrap_or(json!([])) },
            "attributionText": {}
        } })
    }

    #[test]
    fn auto_dubbed_is_not_ai_and_both_sections_are_kept() {
        // The live auto-dubbed shape (eMc3JzSbD6k): same section key, its own
        // support answer, no AI badge anywhere.
        let dubbed = with_panel(&json!([made_section(
            "Auto-dubbed",
            "Audio tracks for some languages were automatically generated.",
            Some("15569972"),
        )]));
        assert_eq!(ai_disclosure(&dubbed), None);
        let auto_dubbed = auto_dubbed_disclosure(&dubbed);
        assert_eq!(
            auto_dubbed
                .as_ref()
                .map(|disclosure| disclosure.label.as_str()),
            Some("Auto-dubbed")
        );
        assert_eq!(
            auto_dubbed
                .as_ref()
                .and_then(|disclosure| disclosure.learn_more_url.as_deref()),
            Some("https://support.google.com/youtube/answer/15569972?hl=en"),
        );

        // A video carrying both sections keeps both, unmerged.
        let both = with_panel(&json!([
            made_section(
                "Made with AI",
                "Sounds or visuals were altered or fully generated.",
                Some("15447836"),
            ),
            made_section(
                "Auto-dubbed",
                "Audio tracks for some languages were automatically generated.",
                Some("15569972"),
            ),
        ]));
        assert_eq!(
            how_this_was_made(&both)
                .iter()
                .map(|classified| classified.kind)
                .collect::<Vec<_>>(),
            [DisclosureKind::Ai, DisclosureKind::AutoDubbed],
        );
        assert!(ai_disclosure(&both).is_some());
        assert!(auto_dubbed_disclosure(&both).is_some());

        // No section means neither disclosure.
        let neither = with_panel(&json!([]));
        assert_eq!(how_this_was_made(&neither), []);
        assert_eq!(ai_disclosure(&neither), None);
        assert_eq!(auto_dubbed_disclosure(&neither), None);

        // An unknown support answer is neither disclosure, never AI.
        let unknown = with_panel(&json!([made_section(
            "Made with AI",
            "Sounds or visuals were altered or fully generated.",
            Some("99999999"),
        )]));
        assert_eq!(how_this_was_made(&unknown), []);
        assert_eq!(ai_disclosure(&unknown), None);

        // With no link at all, the English header decides.
        let header_only = with_panel(&json!([made_section(
            "Auto-dubbed",
            "Audio tracks for some languages were automatically generated.",
            None,
        )]));
        assert_eq!(ai_disclosure(&header_only), None);
        assert!(auto_dubbed_disclosure(&header_only).is_some());
    }

    #[test]
    fn a_translated_description_keeps_no_offsets() {
        let next = json!({ "contents": { "twoColumnWatchNextResults": { "results": { "results": {
            "contents": [{ "videoSecondaryInfoRenderer": { "attributedDescription": {
                "content": "Hola https://a.b",
                "commandRuns": [{ "startIndex": 5, "length": 11, "onTap": { "innertubeCommand": {
                    "urlEndpoint": { "url": "https://a.b" } } } }]
            } } }]
        } } } } });
        assert!(description_rich(&next, Some("Hello https://a.b"), "v").is_none());
        assert!(description_rich(&next, Some("Hola https://a.b"), "v").is_some());
    }
}
