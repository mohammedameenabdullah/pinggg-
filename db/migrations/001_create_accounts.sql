-- An account is a username and a verified email. There is no password: each
-- device proves itself with its own Ed25519 key (protocol/SPEC.md §4).
CREATE TABLE accounts (
    id BIGSERIAL PRIMARY KEY,
    username TEXT NOT NULL,
    email TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ  -- set when the account's last connection goes away
);

CREATE UNIQUE INDEX accounts_username_key ON accounts (lower(username));
CREATE UNIQUE INDEX accounts_email_key ON accounts (lower(email));

-- A registration waiting for its emailed code. The first device's key is
-- recorded here and becomes device 1 once the code is confirmed.
CREATE TABLE account_registrations (
    id UUID PRIMARY KEY,
    username TEXT NOT NULL,
    email TEXT NOT NULL,
    signing_key BYTEA NOT NULL,  -- Ed25519 public key, 32 bytes
    device_name TEXT NOT NULL,
    code_hash BYTEA NOT NULL,    -- SHA-256 of the 6-digit code
    attempts INTEGER NOT NULL DEFAULT 0,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX account_registrations_expiry ON account_registrations (expires_at);
