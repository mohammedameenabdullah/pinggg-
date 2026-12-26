-- Groups (protocol/SPEC.md §5.6): titles, shared payloads, aggregated receipts.

ALTER TABLE conversations ADD COLUMN title TEXT;  -- groups only

-- Fan-out stores references, not copies. A body that goes to many devices (a
-- group message, a membership notice) is stored once here, already encoded as
-- the protobuf Envelope field it becomes. Each inbox entry keeps a small
-- header, and DELIVER is that header with these bytes appended.
CREATE TABLE message_payloads (
    id BIGSERIAL PRIMARY KEY,
    body BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE inbox_entries ADD COLUMN payload_id BIGINT REFERENCES message_payloads(id);
-- Finds payloads that no inbox entry refers to any more, for cleanup.
CREATE INDEX inbox_entries_payload ON inbox_entries (payload_id) WHERE payload_id IS NOT NULL;

-- How many members other than the sender a message went to: the denominator
-- of "read by 3 of 5".
ALTER TABLE accepted_sends ADD COLUMN recipients INTEGER;
CREATE INDEX accepted_sends_message ON accepted_sends (account_id, msg_id);

-- Who has each group message, and who has read it. The sender gets counts
-- (ReceiptSummary) instead of one envelope per member; the detail is here for
-- RECEIPTS_GET. Pruned after 30 days.
CREATE TABLE group_receipts (
    conversation_id BYTEA NOT NULL,
    sender_account BIGINT NOT NULL,
    msg_id BYTEA NOT NULL,
    reader_account BIGINT NOT NULL,
    delivered_at TIMESTAMPTZ NOT NULL,
    read_at TIMESTAMPTZ,
    PRIMARY KEY (sender_account, msg_id, reader_account)
);

CREATE INDEX group_receipts_age ON group_receipts (delivered_at);
