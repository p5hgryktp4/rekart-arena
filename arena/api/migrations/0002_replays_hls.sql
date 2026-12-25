-- ReKart Arena Gateway — Add column-isolated CMAF HLS asset columns to `replays`
-- Allows parallel primary (`hls`) and battle champion-chase (`hls_chase`) HLS bundle
-- uploads to commit atomically without clobbering sibling MP4/poster/ksvx columns.

ALTER TABLE replays ADD COLUMN hls_asset_json TEXT;
ALTER TABLE replays ADD COLUMN hls_chase_asset_json TEXT;
