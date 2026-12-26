-- Per-device inboxes: the server is a relay, not an archive. An entry is
-- deleted when its device acknowledges it (DELIVER_ACK) or when it expires
-- undelivered (protocol/SPEC.md §5.3, §10).
CREATE TABLE inbox_entries (
    account_id BIGINT NOT NULL,
    device_id INTEGER NOT NULL,
    seq BIGINT NOT NULL,
    envelope BYTEA NOT NULL,  -- serialized ncp.v2.Envelope; the ciphertext inside is opaque to the server
    expires_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (account_id, device_id, seq),
    FOREIGN KEY (account_id, device_id) REFERENCES devices(account_id, device_id) ON DELETE CASCADE
);

CREATE INDEX inbox_entries_expiry ON inbox_entries (expires_at);

-- Idempotency: one row per accepted SEND, keyed by the sending device and its
-- msg_id. A retried SEND finds its row and gets the original SEND_ACK back
-- instead of being delivered twice (protocol/SPEC.md §5.2). Pruned after 7 days.
CREATE TABLE accepted_sends (
    account_id BIGINT NOT NULL,
    device_id INTEGER NOT NULL,
    msg_id BYTEA NOT NULL,
    conversation_id BYTEA NOT NULL,
    conv_seq BIGINT NOT NULL,
    server_time_ms BIGINT NOT NULL,
    accepted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (account_id, device_id, msg_id),
    CHECK (octet_length(msg_id) = 16)
);

CREATE INDEX accepted_sends_age ON accepted_sends (accepted_at);
