-- Comment interactions share the notifications inbox with new uploads, so
-- the rows carry what a reply or like needs to open the comment it is about.
-- All nullable: older rows never had them, and the video columns stay as they
-- are (`video_id` keeps the target video id, or "" for a community post).

ALTER TABLE notifications ADD COLUMN entry_id TEXT;
ALTER TABLE notifications ADD COLUMN actor_name TEXT;
ALTER TABLE notifications ADD COLUMN message TEXT;
ALTER TABLE notifications ADD COLUMN target_video_id TEXT;
ALTER TABLE notifications ADD COLUMN target_post_id TEXT;
ALTER TABLE notifications ADD COLUMN target_comment_id TEXT;
ALTER TABLE notifications ADD COLUMN target_channel_id TEXT;
ALTER TABLE notifications ADD COLUMN actor_avatar_url TEXT;
