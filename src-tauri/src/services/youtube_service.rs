use std::sync::Arc;

use crate::api::innertube::InnertubeClient;
use crate::api::innertube::extractors::resolve::ResolvedEndpoint;
use crate::errors::AppResult;
use crate::models::channel::{ChannelAbout, ChannelDetails, ChannelPage, ChannelTabResponse};
use crate::models::comment::CommentsResponse;
use crate::models::explore::{ExploreGrid, ExplorePage, ExploreTarget};
use crate::models::live_chat::LiveChatResponse;
use crate::models::playlist::PlaylistDetailsResponse;
use crate::models::search::{SearchSuggestion, SearchVideosRequest, SearchVideosResponse};
use crate::models::shorts::{ShortItem, ShortsFeed};
use crate::models::video::{
    PaidPromotionLabel, RelatedPage, StoryboardLevel, StreamInfo, VideoBasics, VideoDetails,
    VideoMetadata,
};

#[derive(Clone)]
pub struct YoutubeService {
    extractor: Arc<InnertubeClient>,
}

impl YoutubeService {
    #[must_use]
    pub fn new(extractor: Arc<InnertubeClient>) -> Self {
        Self { extractor }
    }

    pub async fn search_videos(
        &self,
        request: SearchVideosRequest,
    ) -> AppResult<SearchVideosResponse> {
        self.extractor.search_videos(request).await
    }

    /// One page of the Home feed (`FEwhat_to_watch`): the signed-in
    /// account's personal feed when a session exists, the generic feed
    /// otherwise. `params` selects a server chip; `continuation` pages it.
    pub async fn browse_home_feed(
        &self,
        continuation: Option<&str>,
        params: Option<&str>,
    ) -> AppResult<crate::api::innertube::extractors::server_feed::ServerFeedPage> {
        self.extractor.browse_home_feed(continuation, params).await
    }

    /// One page of the account's notifications inbox (`FEnotifications`):
    /// the replies and likes to the user's own comments. Signed in only.
    pub async fn browse_notifications(
        &self,
    ) -> AppResult<crate::api::innertube::extractors::notifications_inbox::NotificationsInboxPage>
    {
        self.extractor.browse_notifications().await
    }

    /// Every channel the account follows, from the guide.
    pub async fn browse_guide_subscriptions(
        &self,
    ) -> AppResult<Vec<crate::models::channel::ChannelSummary>> {
        self.extractor.browse_guide_subscriptions().await
    }

    /// Whether the account session exists, for the signed-in-only checks.
    #[must_use]
    pub fn is_signed_in(&self) -> bool {
        self.extractor.is_signed_in()
    }

    /// The author channel of a community post, from its `FEpost_detail`
    /// page: `None` when the page carries no identifiable author.
    pub async fn post_author_channel_id(&self, post_id: &str) -> AppResult<Option<String>> {
        self.extractor.post_author_channel_id(post_id).await
    }

    pub async fn get_video_details(&self, video_id: &str) -> AppResult<VideoDetails> {
        self.extractor.get_video_details(video_id).await
    }

    /// Whether `video_id` carries the creator's AI disclosure.
    pub async fn check_ai_disclosure(&self, video_id: &str) -> AppResult<bool> {
        self.extractor.check_ai_disclosure(video_id).await
    }

    pub async fn get_video_basics(&self, video_id: &str) -> AppResult<VideoBasics> {
        self.extractor.get_video_basics(video_id).await
    }

    pub async fn get_related_videos(&self, video_id: &str) -> AppResult<RelatedPage> {
        self.extractor.get_related_videos(video_id).await
    }

    pub async fn get_video_metadata(&self, video_id: &str) -> AppResult<VideoMetadata> {
        self.extractor.get_video_metadata(video_id).await
    }

    pub async fn get_paid_promotion(
        &self,
        video_id: &str,
    ) -> AppResult<Option<PaidPromotionLabel>> {
        self.extractor.get_paid_promotion(video_id).await
    }

    pub async fn get_video_storyboard(&self, video_id: &str) -> AppResult<Vec<StoryboardLevel>> {
        self.extractor.get_video_storyboard(video_id).await
    }

    pub async fn get_video_category(&self, video_id: &str) -> AppResult<Option<String>> {
        self.extractor.get_video_category(video_id).await
    }

    pub async fn get_feed_related_videos(&self, video_id: &str) -> AppResult<RelatedPage> {
        self.extractor.get_feed_related_videos(video_id).await
    }

    pub async fn get_more_related_videos(&self, continuation: &str) -> AppResult<RelatedPage> {
        self.extractor.get_more_related_videos(continuation).await
    }

    pub async fn get_stream_info(
        &self,
        video_id: &str,
        refresh: bool,
        forced_method: Option<&str>,
    ) -> AppResult<StreamInfo> {
        self.extractor
            .get_stream_info(video_id, refresh, forced_method)
            .await
    }

    pub async fn get_channel_page(&self, channel_id: &str) -> AppResult<ChannelPage> {
        self.extractor.get_channel_page(channel_id).await
    }

    pub async fn get_channel_about(&self, token: &str) -> AppResult<ChannelAbout> {
        self.extractor.get_channel_about(token).await
    }

    pub async fn get_channel_details(&self, channel_id: &str) -> AppResult<ChannelDetails> {
        self.extractor.get_channel_details(channel_id).await
    }

    pub async fn get_channel_tab(
        &self,
        channel_id: &str,
        params: Option<String>,
        page_token: Option<String>,
        query: Option<String>,
    ) -> AppResult<ChannelTabResponse> {
        self.extractor
            .get_channel_tab(channel_id, params, page_token, query)
            .await
    }

    pub async fn get_playlist_details(
        &self,
        playlist_id: &str,
        page_token: Option<String>,
    ) -> AppResult<PlaylistDetailsResponse> {
        self.extractor
            .get_playlist_details(playlist_id, page_token)
            .await
    }

    pub async fn get_mix_playlist(
        &self,
        playlist_id: &str,
        video_id: Option<&str>,
    ) -> AppResult<PlaylistDetailsResponse> {
        self.extractor.get_mix_playlist(playlist_id, video_id).await
    }

    pub async fn get_comments(
        &self,
        video_id: &str,
        page_token: Option<String>,
    ) -> AppResult<CommentsResponse> {
        self.extractor.get_comments(video_id, page_token).await
    }

    pub async fn get_post_comments(
        &self,
        post_id: &str,
        params: Option<String>,
        page_token: Option<String>,
    ) -> AppResult<CommentsResponse> {
        self.extractor
            .get_post_comments(post_id, params, page_token)
            .await
    }

    /// Posts a top-level comment on a video, with the create box token the
    /// comments page carried.
    pub async fn create_comment(
        &self,
        create_comment_params: &str,
        comment_text: &str,
    ) -> AppResult<()> {
        self.extractor
            .create_comment(create_comment_params, comment_text)
            .await
    }

    /// Posts a reply to a comment, with the reply dialog's own token.
    pub async fn create_comment_reply(
        &self,
        reply_params: &str,
        reply_path: Option<&str>,
        comment_text: &str,
    ) -> AppResult<Option<crate::models::comment::Comment>> {
        self.extractor
            .create_comment_reply(reply_params, reply_path, comment_text)
            .await
    }

    /// Deletes one of the viewer's own comments.
    pub async fn delete_comment(&self, delete_action: &str) -> AppResult<()> {
        self.extractor.delete_comment(delete_action).await
    }

    /// Saves an edited own comment, with the update params and path its menu
    /// carried.
    pub async fn update_comment(
        &self,
        update_params: &str,
        update_path: Option<&str>,
        is_reply: bool,
        comment_text: &str,
    ) -> AppResult<()> {
        self.extractor
            .update_comment(update_params, update_path, is_reply, comment_text)
            .await
    }

    /// Votes on a comment (like/dislike and their undos).
    pub async fn like_comment(&self, endpoint_json: &str) -> AppResult<()> {
        self.extractor.like_comment(endpoint_json).await
    }

    pub async fn like_post(&self, endpoint_json: &str) -> AppResult<()> {
        self.extractor.like_post(endpoint_json).await
    }

    pub async fn get_live_chat(
        &self,
        video_id: &str,
        continuation: Option<String>,
        replay_offset_ms: Option<u64>,
    ) -> AppResult<LiveChatResponse> {
        self.extractor
            .get_live_chat(video_id, continuation, replay_offset_ms)
            .await
    }

    /// Posts one message to a live chat.
    pub async fn send_live_chat_message(
        &self,
        video_id: &str,
        channel_id: &str,
        text: &str,
    ) -> AppResult<()> {
        self.extractor
            .send_live_chat_message(video_id, channel_id, text)
            .await
    }

    /// Deletes one of the viewer's own live chat messages, via its context-menu token.
    pub async fn delete_live_chat_message(
        &self,
        menu_params: &str,
        menu_api_url: Option<&str>,
    ) -> AppResult<()> {
        self.extractor
            .delete_live_chat_message(menu_params, menu_api_url)
            .await
    }

    pub async fn get_explore_destination(
        &self,
        destination: &str,
        region: Option<&str>,
    ) -> AppResult<ExplorePage> {
        self.extractor
            .get_explore_destination(destination, region)
            .await
    }

    pub async fn get_explore_page(
        &self,
        browse_id: &str,
        params: Option<&str>,
        region: Option<&str>,
    ) -> AppResult<ExplorePage> {
        self.extractor
            .get_explore_page(browse_id, params, region)
            .await
    }

    pub async fn get_explore_grid(
        &self,
        target: Option<&ExploreTarget>,
        continuation: Option<&str>,
        region: Option<&str>,
    ) -> AppResult<ExploreGrid> {
        self.extractor
            .get_explore_grid(target, continuation, region)
            .await
    }

    /// Title, channel and counts for the first reels in `items` that came without them.
    pub async fn fill_short_details(&self, items: &mut [ShortItem]) {
        self.extractor.fill_reel_overlays(items).await;
    }

    pub async fn resolve_url(&self, url: &str) -> AppResult<ResolvedEndpoint> {
        self.extractor.resolve_url(url).await
    }

    pub async fn get_search_suggestions(
        &self,
        query: &str,
        region: Option<&str>,
    ) -> AppResult<Vec<SearchSuggestion>> {
        self.extractor.get_search_suggestions(query, region).await
    }

    pub async fn get_shorts_sequence(
        &self,
        sequence_params: Option<String>,
        region: Option<String>,
    ) -> AppResult<ShortsFeed> {
        self.extractor
            .get_shorts_sequence(sequence_params, region)
            .await
    }

    pub fn parse_subscription_export(&self, data: &str) -> AppResult<Vec<(String, String)>> {
        self.extractor.parse_subscription_export(data)
    }
}
