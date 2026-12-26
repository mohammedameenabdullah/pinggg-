-- The media service (protocol/SPEC.md §5.9): encrypted blobs uploaded over
-- HTTPS in resumable chunks, apart from the real-time channel. The bytes live
-- in the blob store (files on disk); this table holds what the upload protocol
-- needs: who is uploading, how long the blob will be, and how much of it the
-- server has stored.
--
-- The server can't tell which message a blob belongs to (that pointer is inside
-- the end-to-end encrypted message), so blobs aren't deleted when a message is
-- acknowledged. They expire by age instead.
CREATE TABLE media_uploads (
    id BYTEA PRIMARY KEY CHECK (octet_length(id) = 16),
    account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    device_id INTEGER NOT NULL,
    length BIGINT NOT NULL CHECK (length >= 0),                    -- Upload-Length, in bytes of ciphertext
    upload_offset BIGINT NOT NULL DEFAULT 0 CHECK (upload_offset >= 0 AND upload_offset <= length),
    sha256 BYTEA NOT NULL CHECK (octet_length(sha256) = 32),       -- the digest the uploader declared, checked on completion
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    completed_at TIMESTAMPTZ,                                       -- set once upload_offset = length and the digest matched
    expires_at TIMESTAMPTZ NOT NULL                                 -- 24 h while incomplete, then the blob's lifetime
);

-- Uploads a device has in progress (each device may have only a few).
CREATE INDEX media_uploads_in_progress ON media_uploads (account_id, device_id) WHERE completed_at IS NULL;
CREATE INDEX media_uploads_expiry ON media_uploads (expires_at);
