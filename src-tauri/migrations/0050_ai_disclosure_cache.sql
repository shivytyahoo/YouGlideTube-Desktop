-- Whether a video carries the creator's AI disclosure ("How this was made"),
-- checked through its watch-page answer. List feeds carry no AI signal, so
-- the filter looks videos up here first and only fetches the ones it has
-- never checked. A row is a proven answer either way: `is_ai_disclosed = 0`
-- means checked and not disclosed, never "unknown".
CREATE TABLE IF NOT EXISTS ai_disclosure_cache (
    video_id TEXT PRIMARY KEY,
    is_ai_disclosed INTEGER NOT NULL,
    checked_at_ms INTEGER NOT NULL
);
