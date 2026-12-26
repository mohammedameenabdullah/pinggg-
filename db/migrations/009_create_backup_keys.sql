-- Backup keys (protocol/SPEC.md §5.11): each account has a random key that
-- opens the encrypted backups its devices keep. The server holds the key and
-- never sees a backup; a device holds the backup and, after a reinstall, gets
-- the key by signing in again. Deleting the account deletes the key, and makes
-- its backups unreadable wherever they are.
CREATE TABLE backup_keys (
    account_id BIGINT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    key BYTEA NOT NULL CHECK (octet_length(key) = 32),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
