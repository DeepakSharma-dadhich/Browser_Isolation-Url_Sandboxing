-- =========================================================
-- BrowseGuard Schema Migration 005: Organization RBI DLP Policy
-- =========================================================

ALTER TABLE organizations
ADD COLUMN IF NOT EXISTS rbi_dlp_policy JSONB NOT NULL DEFAULT '{
  "readOnly": false,
  "blockClipboard": true,
  "blockDownloads": true,
  "blockRightClick": true,
  "watermark": true,
  "locked": false
}'::jsonb;
