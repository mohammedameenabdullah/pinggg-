-- Account recovery (protocol/SPEC.md §5.10): a device that lost its keys asks
-- for the account back with a code sent to the account's email address. The new
-- device's key is recorded here and becomes the account's primary device once
-- the code is confirmed.
--
-- Rows are kept for a day, used up or not, because they're also what limits how
-- many codes an account can be sent, and so how many guesses anyone gets.
CREATE TABLE account_recoveries (
    id UUID PRIMARY KEY,
    account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    signing_key BYTEA NOT NULL CHECK (octet_length(signing_key) = 32),  -- Ed25519 public key
    device_name TEXT NOT NULL,
    code_hash BYTEA NOT NULL,    -- SHA-256 of the 6-digit code
    attempts INTEGER NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX account_recoveries_account ON account_recoveries (account_id, created_at);
CREATE INDEX account_recoveries_age ON account_recoveries (created_at);
