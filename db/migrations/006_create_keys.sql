-- End-to-end encryption and device linking (protocol/SPEC.md §5.7, §5.8).
-- The server stores public keys and signed statements only; it holds no key
-- that can decrypt a message.

-- Device ids are never reused: a reused id would inherit another device's
-- inbox, sessions, and place in signed lists.
ALTER TABLE accounts ADD COLUMN next_device_id INTEGER NOT NULL DEFAULT 2;

-- The account's device list, as signed by its primary device (device 1).
CREATE TABLE device_lists (
    account_id BIGINT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK (version > 0),
    list BYTEA NOT NULL,       -- a serialized DeviceList
    signature BYTEA NOT NULL,  -- Ed25519 by the account key
    published_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Each device's current signed prekey (X25519), replaced from time to time.
CREATE TABLE signed_prekeys (
    account_id BIGINT NOT NULL,
    device_id INTEGER NOT NULL,
    key_id INTEGER NOT NULL,
    public_key BYTEA NOT NULL CHECK (octet_length(public_key) = 32),
    signature BYTEA NOT NULL CHECK (octet_length(signature) = 64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (account_id, device_id),
    FOREIGN KEY (account_id, device_id) REFERENCES devices ON DELETE CASCADE
);

-- One-time prekeys: each is handed out once, then deleted.
CREATE TABLE one_time_prekeys (
    account_id BIGINT NOT NULL,
    device_id INTEGER NOT NULL,
    key_id INTEGER NOT NULL,
    public_key BYTEA NOT NULL CHECK (octet_length(public_key) = 32),
    PRIMARY KEY (account_id, device_id, key_id),
    FOREIGN KEY (account_id, device_id) REFERENCES devices ON DELETE CASCADE
);

-- A code the primary device created for linking a new one. Stored hashed;
-- good for one use.
CREATE TABLE link_codes (
    code_hash BYTEA PRIMARY KEY,  -- SHA-256 of the code
    account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL
);

-- A new device waiting for the primary to approve it. Once approved, the
-- device row exists and the new device's poll returns its address.
CREATE TABLE device_link_requests (
    id UUID PRIMARY KEY,
    account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    device_id INTEGER NOT NULL,   -- reserved from accounts.next_device_id
    signing_key BYTEA NOT NULL CHECK (octet_length(signing_key) = 32),
    name TEXT NOT NULL,
    prekeys BYTEA NOT NULL,       -- a serialized KeysUpload, installed on approval
    approved_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ NOT NULL,
    UNIQUE (account_id, device_id)
);

CREATE INDEX link_codes_expiry ON link_codes (expires_at);
CREATE INDEX device_link_requests_expiry ON device_link_requests (expires_at);
