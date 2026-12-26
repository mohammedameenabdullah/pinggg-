-- Direct chats and groups are both conversations. A direct chat has two members,
-- and a 16-byte id that both clients derive from the two account ids
-- (protocol/SPEC.md §5.1).
CREATE TABLE conversations (
    id BYTEA PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('direct', 'group')),
    next_seq BIGINT NOT NULL DEFAULT 1,  -- source of conv_seq, the per-conversation display order
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (octet_length(id) = 16)
);

CREATE TABLE conversation_members (
    conversation_id BYTEA NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    account_id BIGINT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
    joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (conversation_id, account_id)
);

-- "Which conversations is this account in?" (presence and typing checks).
CREATE INDEX conversation_members_account ON conversation_members (account_id, conversation_id);
