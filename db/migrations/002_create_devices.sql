-- One row per device of an account. Each device has its own inbox, whose
-- sequence numbers come from next_inbox_seq (protocol/SPEC.md §5.1, §5.3).
CREATE TABLE devices (
    account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    device_id INTEGER NOT NULL,
    signing_key BYTEA NOT NULL,  -- Ed25519 public key: verifies AUTH signatures
    name TEXT NOT NULL,
    next_inbox_seq BIGINT NOT NULL DEFAULT 1,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    revoked_at TIMESTAMPTZ,      -- a revoked device can't authenticate and gets no messages
    PRIMARY KEY (account_id, device_id),
    CHECK (device_id > 0),
    CHECK (octet_length(signing_key) = 32)
);
