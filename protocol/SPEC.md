# Network Chat Protocol, version 2 (NCP/2)

The wire protocol between clients and the relay: how they connect, what each
message looks like, and what each side can rely on. Section 13 lists the
problems a chat protocol runs into, and which part of this one solves each.

Key words: **must**, **must not**, and **may** are requirements; everything
else is explanation.

## 1. Layers and endpoints

```
┌───────────────────────────────────────────────────────────────┐
│ application: SEND, DELIVER, RECEIPT, PRESENCE …  (protobuf)    │
├───────────────────────────────────────────────────────────────┤
│ NCP frame: [length][type][flags][id] + payload                │
├──────────────────────────────┬────────────────────────────────┤
│ TLS 1.3 over TCP             │ WebSocket (RFC 6455) over TLS  │
│ port 5222                    │ wss://host:8765/v2/ws          │
│ native and CLI clients       │ browsers, subprotocol ncp.v2   │
└──────────────────────────────┴────────────────────────────────┘
```

- **Real-time channel:** one long-lived connection per device, carrying every
  frame type in section 3.
- **HTTPS bootstrap API** (port 8765): things a device does *before* it has
  credentials, such as registering (section 11).
- **Media service** (HTTPS, `/v2/media`): file blobs, uploaded and downloaded
  in resumable chunks, never over the real-time channel (section 5.9).
- **Web app** (HTTPS, every path outside `/v2/`): the browser client's static
  build. It isn't part of the protocol, but serving it from the same origin as
  the API, the WebSocket, and media means the page needs no CORS, and its
  Content-Security-Policy can limit connections to that one origin.
- **Raw TCP is TLS 1.3 only, with ALPN** (RFC 7301). The client offers the
  application protocol `ncp/2` in its ClientHello, the same mechanism browsers
  use to choose HTTP/2. A client that offers a different protocol fails during
  the handshake, and one that offers none is dropped right after it, so
  nothing but NCP ever reaches the frame decoder. Both ends are ours, so
  there's no legacy TLS 1.2 client to support.
- **WebSocket** requires the subprotocol `ncp.v2` (`Sec-WebSocket-Protocol`)
  at path `/v2/ws`. The connection carries no cookies, so cross-site pages gain
  nothing by opening one, and no Origin check is needed.
- **Byte order:** every multi-byte integer is big-endian (network byte order).

## 2. Frames

```
 0               1               2               3
 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7 0 1 2 3 4 5 6 7
+---------------------------------------------------------------+
|                     length (u32): 6 + payload                 |
+---------------+---------------+-------------------------------+
|  type (u8)    |  flags (u8)   |        id (u32), high half    |
+---------------+---------------+-------------------------------+
|        id (u32), low half     |   payload (protobuf) …        |
+-------------------------------+-------------------------------+
```

| Field | Size | Meaning |
| --- | --- | --- |
| `length` | 4 | Number of bytes after this field: 6 + payload length. **Must** be ≥ 6 |
| `type` | 1 | Frame type (section 3). Selects the payload's protobuf message |
| `flags` | 1 | Reserved. **Must** be 0 in v2. A receiver **must** reject frames with unknown flags |
| `id` | 4 | Request/response correlation. A client picks a non-zero id for each outstanding request, and the response echoes it. Frames that aren't responses use 0 |
| payload | length − 6 | One protobuf message (`protocol/proto/ncp/v2/ncp.proto`). May be empty |

Rules:

- **The stream is a byte stream.** A receiver keeps a buffer per
  connection and extracts every complete frame in it. One read may contain
  part of a frame, exactly one frame, or several frames. Bytes after a
  complete frame belong to the next frame and **must not** be discarded.
- **Maximum frame size** is announced in WELCOME as `max_frame_bytes` (default
  1 MiB). It counts the whole frame, length field included (4 + `length`). A
  receiver **must** check it as soon as the 4 length bytes arrive, *before*
  buffering the payload, and treat a larger frame as fatal:
  `ERROR FRAME_TOO_LARGE`, then close. This stops a peer from making the server
  allocate memory with a single 4-byte header.
- **Over WebSocket**, each binary message carries exactly one complete frame,
  length field included, so the bytes are identical on both transports. A text
  message closes the connection with status 1003, and a binary message that
  isn't exactly one frame closes it with 1002.

## 3. Frame types

C = client, S = server.

| Code | Name | Direction | Purpose | Answered by |
| --- | --- | --- | --- | --- |
| `0x01` | HELLO | C→S | Versions the client supports, client name, keepalive hint | WELCOME |
| `0x02` | WELCOME | S→C | Chosen version, a fresh 32-byte nonce, limits, heartbeat interval | — |
| `0x03` | AUTH | C→S | Account, device, Ed25519 signature over the nonce | AUTH_OK or ERROR |
| `0x04` | AUTH_OK | S→C | Session established; inbox backlog size | — |
| `0x05` | PING | either | Liveness probe with a nonce | PONG |
| `0x06` | PONG | either | Echoes the PING nonce | — |
| `0x07` | BYE | either | Reason and reconnect hint; the sender closes after flushing | — |
| `0x10` | SEND | C→S | A message for a conversation, encrypted per device or once for the group | SEND_ACK or ERROR |
| `0x11` | SEND_ACK | S→C | Durably accepted: conversation sequence number and server time | — |
| `0x12` | DELIVER | S→C | One inbox entry, with its inbox sequence number | DELIVER_ACK (cumulative) |
| `0x13` | DELIVER_ACK | C→S | "I have durably processed everything up to sequence n" | — |
| `0x14` | CAUGHT_UP | S→C | Everything queued before this session has now been sent | — |
| `0x15` | RECEIPT | C→S | Delivered or read receipts for messages from other people | OK |
| `0x20` | PRESENCE_SUBSCRIBE | C→S | Replace this connection's presence subscriptions | OK |
| `0x21` | PRESENCE | S→C | One account's online state or last-seen time | — |
| `0x22` | TYPING | C→S | Typing started or stopped in a conversation | — (best effort) |
| `0x23` | TYPING_NOTICE | S→C | Someone is typing in a conversation | — |
| `0x30` | DEVICES_GET | C→S | Current device lists of some accounts | DEVICES |
| `0x31` | DEVICES | S→C | Device lists | — |
| `0x32` | PROFILES_GET | C→S | Look up accounts by username or id | PROFILES |
| `0x33` | PROFILES | S→C | `{account_id, username}` for each one found | — |
| `0x40` | GROUP_CREATE | C→S | Create a group: title and first members | CONVERSATION |
| `0x41` | CONVERSATION | S→C | One conversation: kind, title, members and roles | — |
| `0x42` | GROUP_UPDATE | C→S | One membership, role, or title change, or leaving | CONVERSATION |
| `0x43` | CONVERSATIONS_GET | C→S | Look up conversations by id, or list all of mine | CONVERSATIONS |
| `0x44` | CONVERSATIONS | S→C | Conversations the requester belongs to | — |
| `0x45` | RECEIPTS_GET | C→S | "Message info": who has, and has read, one of my group messages | RECEIPTS |
| `0x46` | RECEIPTS | S→C | Per-member delivered and read times | — |
| `0x47`-`0x4F` | (reserved) | | More conversation features | |
| `0x50` | KEYS_UPLOAD | C→S | A new signed prekey and/or more one-time prekeys | KEYS_STATUS |
| `0x51` | KEYS_STATUS | S→C | How many one-time prekeys the server holds for this device | — |
| `0x52` | KEYS_GET | C→S | Key bundles for starting sessions with devices | KEY_BUNDLES |
| `0x53` | KEY_BUNDLES | S→C | Identity key, signed prekey, one one-time prekey per device | — |
| `0x54` | DEVICE_LIST_PUBLISH | C→S | The primary device's newly signed device list | OK |
| `0x55` | LINK_CREATE | C→S | A short-lived code for linking a new device | LINK_CODE |
| `0x56` | LINK_CODE | S→C | The code and its expiry | — |
| `0x57` | BACKUP_KEY_GET | C→S | The key of this account's encrypted backups | BACKUP_KEY |
| `0x58` | BACKUP_KEY | S→C | 32 bytes, the same for all the account's devices | — |
| `0x59`-`0x5F` | (reserved) | | More key management | |
| `0x60` | MEDIA_TOKEN_GET | C→S | A credential for the media service | MEDIA_TOKEN |
| `0x61` | MEDIA_TOKEN | S→C | Bearer token, its expiry, where the media service is, the largest blob it takes | — |
| `0x62`-`0x6F` | (reserved) | | More media | |
| `0x7E` | OK | S→C | Generic success for requests with nothing else to return | — |
| `0x7F` | ERROR | either | Failure of a request, or a fatal protocol error | — |

Unknown types: a server answers an unknown *request* type with
`ERROR UNKNOWN_TYPE` and keeps the connection open. A client ignores unknown
*pushes*. This lets either side be upgraded first.

## 4. Connection lifecycle

```
            connect                HELLO ok              AUTH ok
  ┌──────────────┐  ──────►  ┌──────────────┐  ──────►  ┌──────────┐
  │ AWAIT_HELLO  │           │ AWAIT_AUTH   │           │  ACTIVE  │──┐ BYE / error /
  └──────┬───────┘           └──────┬───────┘           └────┬─────┘  │ timeout
         │ 10 s timeout             │ 10 s timeout           │        ▼
         └──────────────────────────┴────────────────────────┴──► CLOSED
```

1. **HELLO** (C): `versions` (v2 clients send `[2]`), `client_name`,
   `keepalive_hint_ms` (how often this client can afford to send traffic; a
   phone would ask for a long interval).
2. **WELCOME** (S): `version`, a fresh random `server_nonce` (32 bytes),
   `heartbeat_ms`, `max_frame_bytes`, `delivery_window`, `server_time_ms`,
   `server_id`. If no version is shared: `ERROR UNSUPPORTED_VERSION`, then close.
3. **AUTH** (C): `account_id`, `device_id`, and `signature`, an Ed25519
   signature by the device's signing key over:
   ```
   "ncp/2 auth" || 0x00 || server_nonce (32) || account_id (u64) || device_id (u32)
   ```
4. **AUTH_OK** (S): `inbox_backlog` (entries waiting) and `server_time_ms`.
   From here the connection is ACTIVE and delivery starts (section 5.3).

Rules:
- Before ACTIVE, only HELLO, AUTH, PING, PONG, and BYE are allowed. Anything
  else is `ERROR NOT_AUTHENTICATED`, then close.
- Each step has a 10-second deadline. A connection that stalls is closed, so
  idle sockets can't use up server resources.
- **One connection per device.** When a device authenticates while it already
  has a connection, the old one gets `BYE REPLACED` and is closed. Two
  connections would otherwise share one delivery window.

**Why challenge and response instead of a bearer token or a session cookie:**
- No secret ever crosses the wire.
- A stolen server database holds only public keys.
- A recorded AUTH is useless on another connection, because the nonce is fresh
  each time.

## 5. Messages

### 5.1 Identifiers

| Identifier | Who assigns it | Size | Purpose |
| --- | --- | --- | --- |
| `account_id` | Server | u64 | An account |
| `device_id` | Server, per account | u32 | One device of an account, starting at 1 |
| `conversation_id` | Derived (direct) or server (group) | 16 bytes | For a direct chat, the first 16 bytes of `SHA-256("ncp/2 direct" ‖ 0x00 ‖ min(a,b) u64 ‖ max(a,b) u64)`, so both sides know it without asking. The server creates the conversation on first use |
| `msg_id` | Sending device | 16 bytes (UUIDv7) | **Idempotency key**. A retry reuses it |
| `conv_seq` | Server, per conversation | u64 | A total order of messages within one conversation, for display |
| `inbox seq` | Server, per device | u64 | Strictly increasing order of one device's inbox. Acks and sync use it |

### 5.2 SEND

```
SEND { msg_id, conversation_id, kind,
       oneof body { per_device: [ {account_id, device_id, ciphertext} ]   // pairwise sessions
                    shared:      ciphertext } }                            // groups, sender keys
```

The server handles a SEND **in one database transaction**:

1. **Dedup.** If `(sender device, msg_id)` was already accepted, return the
   original SEND_ACK and do nothing else. Retrying is always safe.
2. **Authorise.** The sender must be a member of the conversation.
   `shared` is only accepted in group conversations, where the server picks
   the targets: every current member device except the sending one.
3. **Check the device set** (`per_device` only). The targets must be exactly
   every device of every member except the sending device, *including the
   sender's own other devices*. Otherwise the answer is
   `ERROR MISMATCHED_DEVICES {missing[], extra[]}`. The client refreshes its
   lists with DEVICES_GET, re-encrypts, and retries with the **same** `msg_id`.
   This is how a sender learns that someone added or removed a device.
4. **Order.** Assign the next `conv_seq` and the server time.
5. **Fan out on write.** Append one inbox entry per target device, each with
   that device's next inbox sequence number. A `shared` ciphertext is stored
   **once**, and each inbox entry holds only a small header plus a reference
   to it (section 5.6).
6. **Commit**, then send SEND_ACK `{msg_id, conv_seq, server_time_ms}`. That is
   the single tick: the message is durable on the server.
7. **Notify.** Each online target device's connection wakes its delivery loop
   (section 5.3).

The server never reads `ciphertext`. Its limit is 64 KiB per device entry.

### 5.3 Delivery: a sliding window over the inbox

The inbox in the database is the only source of truth. A notification just
tells a connection's delivery loop to look, so losing one notification can't
lose a message.

```
 inbox for device d:   … 41 41 42 43 44 45 46 47 48 …
                         ▲ deleted   ▲acked     ▲ sent        ▲ not yet sent
                                     └─ in flight ≤ window ─┘
```

- The server sends DELIVER `{seq, envelope}` in increasing `seq` order. It has
  at most `delivery_window` frames (announced in WELCOME, default 64) sent and
  not yet acknowledged.
- The client sends **cumulative** DELIVER_ACK `{up_to_seq}`, like TCP's
  acknowledgement number. It may combine acks (for example every 16 frames or
  after 100 ms of quiet), but **must not** acknowledge an entry before it has
  durably processed it. For a message that means decrypted and stored.
- On an ack, the server deletes the device's inbox entries ≤ `up_to_seq` and
  slides the window forward.
- **Every new connection starts from the oldest entry still in the inbox.** An
  entry whose ack was lost is delivered again, and the client discards
  anything with `seq` ≤ the highest it has processed, then re-acknowledges.
  This is sync from a cursor: the cursor is the device's ack point,
  kept by the server.
- When the loop first finds nothing more to send after AUTH_OK, the server
  sends **CAUGHT_UP**. The client then knows the offline backlog is complete.
- **Pacing:** the window counts messages, not bytes, and 64 of the largest are
  over 4 MiB. So within the window the server also writes only as fast as the
  socket takes the bytes: when the socket's buffer is full, delivery to that
  device waits for it to drain. A long backlog or a slow link is then paced by
  TCP's own flow control, end to end, and never piles up in the server.
- **Slow consumers:** slow is fine, stuck isn't. If a socket takes nothing at
  all for 60 s while delivery waits, the device has stopped reading, and its
  connection is closed. So is one with more than 4 MiB unsent, which only a
  client that keeps making requests without reading the answers can reach.
  Neither gets a BYE, which would only wait behind the unread bytes. Other
  devices aren't held up meanwhile, and the entries stay in the inbox until
  the device reconnects.

```
envelope { msg_id, conversation_id, conv_seq, sender_account, sender_device,
           server_time_ms, kind,
           oneof body { ciphertext | receipt | system | receipt_summary } }
```

### 5.4 Receipts are end to end

| Tick | Meaning | Produced by |
| --- | --- | --- |
| ✓ | The server has the message durably | SEND_ACK |
| ✓✓ | A recipient **device** has decrypted and stored it | That device's `RECEIPT DELIVERED` |
| ✓✓ (blue) | A recipient has seen it | That device's `RECEIPT READ` |

The server never decides that something was delivered.
DELIVER_ACK is a *transport* acknowledgement that controls inbox deletion.
RECEIPT is the *application's* statement, and only the receiving endpoint can
make it, which is the end-to-end argument.

```
RECEIPT { conversation_id, type: DELIVERED | READ,
          refs: [ {sender_account, msg_id} ]  (≤ 256) }
```

The server puts an envelope of kind RECEIPT into the inbox of **each device of
each original sender**. A sender who's offline gets their receipts on
reconnect, in order with everything else. READ receipts also go to the
reader's own other devices, so their unread counts match.

In **groups** that would mean one envelope per member per message for the
sender (two, counting READ). So the server aggregates: section 5.6.

### 5.5 Content: what's inside `ciphertext`

The server never decodes `ciphertext`; clients agree on its format among
themselves. It's a protobuf `Content` message, end-to-end encrypted as
section 5.7 describes:
- `text`: the message;
- `attachment`: a file (section 5.9): where its encrypted blob is, the key to
  it, its digest, its real size, name, type, and a caption;
- `sender_key`: a member's group key, only in `key_distribution` (section 5.7);
- `sync_peer_account`: set only in the copies a sender sends to **its own other
  devices**. It names who a direct conversation is with, which those devices
  can't work out from the conversation id, because that's a one-way hash.
  Signal's "sync transcripts" solve the same problem.

### 5.6 Groups

**Creating.** GROUP_CREATE `{title (1-64 characters), member_account_ids}`
makes a group whose creator is its first admin; the answer is the new
CONVERSATION. Group ids are 16 random bytes chosen by the server. A group has
at most **1,024** members (WhatsApp's limit).

**Changing.** GROUP_UPDATE carries exactly one change, so each request has one
clear outcome and one notice:

| Change | Who may | Notes |
| --- | --- | --- |
| `add_members`, `remove_members` | Admins | Use `leave` to remove yourself |
| `make_admins`, `make_members` | Admins | The last admin can't demote themselves |
| `set_title` | Admins | 1-64 characters |
| `leave` | Any member | When the last admin leaves, the longest-standing member becomes admin |

Direct conversations can't be changed. Non-members get `FORBIDDEN`.

**Membership is announced, never silent.** Every change appends an envelope of
kind SYSTEM to the inbox of every device of every member, the acting device
included (that's how it learns the change's place in the conversation's
order), and of the members it removed, so they learn why messages stop. The body is a delta
`{event, actor_account, accounts, title}`, in the conversation's `conv_seq`
order like any message. This is the defence against a server that quietly
adds an eavesdropper (the "ghost member" problem): clients show every change
in the chat, and share their group keys only with members they have been told
about. A device that has lost track (a new device, an unknown conversation id)
asks for the current state with CONVERSATIONS_GET.

**Fan-out stores references, not copies.** For a `shared` SEND (and for
notices) the body is stored once in a payload table, encoded as the protobuf
field it will become. Each target device gets an inbox entry with a ~60-byte
envelope header and the payload's id. Protobuf messages can be concatenated,
so the server builds each DELIVER by appending the stored body bytes to the
header, without decoding anything. A 10 KB message to a 1,000-member group with
three devices each costs one 10 KB payload plus 3,000 small headers, not 30 MB.
A payload is deleted once no inbox entry refers to it.

**Receipts are aggregated.** Group receipts aren't forwarded one by one. The
server records who has each message (`delivered`) and who has read it, and at
most once per aggregation interval (default 1 s) it sends each of the
sender's devices one RECEIPT envelope with a `ReceiptSummary`: per message,
`recipients` (members other than the sender when it was sent), `delivered`, and
`read`. Clients show ✓✓ when every recipient has it and blue when every
recipient has read it. Per-member detail ("Message info") is fetched on demand
with RECEIPTS_GET, which only the message's sender may ask. READ receipts
still go individually to the reader's own other devices, which is cheap.

### 5.7 End-to-end encryption

The server stores and forwards only ciphertext, and holds no key that can
decrypt it. The algorithms follow Signal's published specifications (X3DH,
the Double Ratchet, sender keys), built on audited primitives from the
`@noble` libraries: X25519, Ed25519, HKDF-SHA-256, HMAC-SHA-256, AES-256-GCM.

**Identity.**
- Each device's Ed25519 key (the one it signs AUTH with) is also its identity
  key. Its X25519 form, by the standard birational map, is used for key
  agreement.
- An account's **primary** is the lowest-numbered of its current devices. Ids
  only go up, and only a recovery (section 5.10) removes a primary, along with
  every other device, so that's device 1, created at registration, until the
  account is recovered, and the recovered device from then on.
- The primary's key is the **account key**: clients pin it on first contact
  (trust on first use), and safety numbers are computed from it.

**Signed device lists.**
- The primary signs the account's device list: `DeviceList {account_id,
  version, devices: [{device_id, signing_key}]}`, signed by Ed25519 over
  `"ncp/2 device list" || 0x00 || list`.
- The server serves the list with DEVICES. Clients encrypt **only to devices on
  a list that verifies against the pinned account key**, so a device the
  server adds on its own (a "ghost device") gets nothing. The server's own
  device set check (§5.2) then refuses the send, which fails closed.
- Until the primary publishes version 1, a list containing only the primary is
  implied.
- The server accepts DEVICE_LIST_PUBLISH only from the primary, with a valid
  signature, a higher version, the primary still on it, and existing devices'
  keys unchanged. A device missing from the new list is revoked.

**Prekeys and session setup (X3DH).**
- Each device uploads a **signed prekey** (X25519, signed by its identity key
  over `"ncp/2 signed prekey" || 0x00 || key_id u32 || public_key`, replaced
  weekly) and a stock of **one-time prekeys**. KEYS_GET hands out each one-time
  prekey once. AUTH_OK reports how many are left, and the client tops them up.
- To start a session, the sender computes
  `DH(IK_A, SPK_B) || DH(EK_A, IK_B) || DH(EK_A, SPK_B) [|| DH(EK_A, OPK_B)]`
  and derives the shared secret with HKDF (info `"ncp/2 x3dh"`). It sends
  `PrekeyMessage {signed_prekey_id, one_time_prekey_id, base_key = EK_A}`
  wrapped around the first ratchet messages, until the recipient answers.

**Messages (the Double Ratchet).**
- Every message has its own key. A symmetric ratchet steps forward for each
  message, and a Diffie-Hellman ratchet turns whenever the direction of
  conversation changes. That gives **forward secrecy** (old keys are deleted)
  and **recovery after compromise** (new DH secrets).
- Keys of skipped messages are kept, up to 1,000 per session, so messages may
  arrive out of order or not at all.
- A replayed message finds its key already deleted and is rejected.
- The AEAD's associated data binds each ciphertext to both devices' identity
  keys, the conversation id, the `msg_id`, and the ratchet header. The server
  can't move a ciphertext to another conversation or message.

**Groups (sender keys).**
- Each member device holds, per group, a sender key: a hash-ratchet chain plus
  an Ed25519 signing key. Each message uses the next key in the chain and is
  signed, so other members can't forge it.
- A group SEND carries one `shared` SenderKeyMessage, plus `key_distribution`:
  the sender's key, pairwise-encrypted, for each device that doesn't have it
  yet. Each such device receives its copy inside the same envelope.
- `devices_hash` is the sender's view of the group's devices, from verified
  device lists. If it doesn't match the server's, the answer is
  MISMATCHED_DEVICES: the sender refreshes its lists, and refuses devices it
  can't verify.
- When a member is removed or leaves, every remaining member discards its own
  sender key and sends a new one with its next message, so the former member
  can't read what follows.

**Padding.** Plaintexts are padded to a multiple of 160 bytes (`0x80` then
zeros) before encryption, so sizes reveal only a coarse length.

**Safety numbers.** For each account, 5,200 iterations of SHA-512 over the
account key and the account id give 30 digits. The two accounts' digits,
ordered by account id, form a 60-digit number that both people see the same
way and can compare in person.

### 5.8 Linking a device

1. On the primary: LINK_CREATE returns a code, valid for 10 minutes and good
   for one use.
2. On the new device: `POST /v2/devices/link {code, signing_key, name, prekeys}`
   returns `{request_id}`. The primary receives a LinkRequest in its inbox
   (kind SYSTEM).
3. The primary checks the new device's key fingerprint with the user, then
   publishes a new signed device list that includes it, with
   `approve_request_id`. The server creates the device with the id the list
   gives it.
4. The new device polls `GET /v2/devices/link/{request_id}` until it gets
   `{account_id, device_id, username}`, then connects as usual.

Revoking a device is the same publish, with the device left out.

**What the server still sees.** Who talks to whom and when, group membership,
device lists, padded ciphertext sizes, receipts, and presence. It can't see
message contents, and it can't add a device or a member without it showing up
on every client.

### 5.9 Media

Files go to a separate media service over HTTPS, and only a small message
pointing at the file goes through the real-time channel. A 50 MB video on the
real-time connection would sit in front of every frame behind it (TCP
delivers a stream strictly in order, so one big transfer delays everything
after it); on a connection of its own, the chat isn't affected.

**Sending a file.**
1. The sending device encrypts the file under a new random 32-byte media key
   (below) and computes the SHA-256 digest of the encrypted blob.
2. It gets a token over the real-time channel (MEDIA_TOKEN_GET), unless it
   still holds a valid one.
3. It uploads the blob to the media service in chunks (below), which returns
   the blob's 16-byte random id.
4. It sends an ordinary message whose Content is an `Attachment {media_id, key,
   digest, size, content_type, file_name, caption}`. A group's file is
   uploaded once, and its message fans out like any other.
5. Recipients download the blob, check its digest, and decrypt it.

Clients upload in the background, beside their outbox: text sent while a file
uploads goes ahead of it.

**Tokens.** MEDIA_TOKEN gives `{token, expires_ms, base_url, max_bytes}`. The
token (1 hour) is `base64url(0x01 || account u64 || device u32 || expires_ms
u64 || HMAC-SHA256(secret, the preceding 21 bytes))`. Any media server holding
the secret can check it without the database, so media can run apart from the
gateways. Starting an upload also checks that the device hasn't been revoked.
`base_url` is where to send media requests; empty means the same host as the
HTTPS API.

**Uploads** follow the tus resumable upload protocol 1.0.0, with the creation,
expiration, checksum (sha256), and termination extensions. Every request
carries `Tus-Resumable: 1.0.0` and `Authorization: Bearer <token>`:

| Request | Answer |
| --- | --- |
| `OPTIONS /v2/media` | `204`: `Tus-Version`, `Tus-Extension`, `Tus-Max-Size`, `Tus-Checksum-Algorithm` |
| `POST /v2/media` with `Upload-Length: n` and `Upload-Metadata: sha256 <base64 digest>` | `201`, `Location: /v2/media/{id}`, `Upload-Expires` |
| `HEAD /v2/media/{id}` | `200`, `Upload-Offset`: how many bytes the server has stored |
| `PATCH /v2/media/{id}` with `Upload-Offset: o`, `Content-Type: application/offset+octet-stream`, optional `Upload-Checksum: sha256 <base64>`, and the next bytes | `204`, `Upload-Offset: o + bytes stored` |
| `DELETE /v2/media/{id}` | `204`: the upload or blob is gone |

- A PATCH must start exactly at the server's offset; otherwise `409`, with the
  server's `Upload-Offset`. The server's offset is the truth: after any
  failure the client asks `HEAD` and continues from there, so it never resends
  a byte the server already stored.
- Bytes are on disk (fsync) before the offset that counts them is recorded.
- If a PATCH's connection drops or stalls (30 s without bytes) mid-chunk, the
  server keeps the bytes that arrived, unless the chunk had an
  `Upload-Checksum`, which can't be checked against part of a chunk. Clients
  send one with every chunk, so a failure costs at most the chunk in flight.
- A chunk that fails its checksum is dropped: `460`. When the last byte
  arrives, the whole blob is checked against the digest given at creation; a
  mismatch deletes the upload (`460 DIGEST_MISMATCH`). Only then is the blob
  downloadable.
- With `Expect: 100-continue` the server checks a PATCH's headers (token,
  offset, length) before reading its body, and refuses a bad chunk before it is
  sent. A refusal whose body never came closes the connection.
- One PATCH at a time per upload (`423` otherwise). Only the uploading device
  can see or extend an upload (`404` for anyone else).
- Errors are `{"error": {"code", "message"}}`: `401` bad or expired token, `403`
  revoked device, `412` wrong tus version, `413` too large or past
  `Upload-Length`, `415` wrong content type, `429` too many unfinished uploads,
  `507 STORAGE_FULL` when the server has no room left. Blobs only expire after
  days, so a client doesn't retry a `507` by itself.

**Downloads** are plain HTTP range requests (RFC 9110 §14), with no token: the
128-bit random id is the capability, and the bytes are ciphertext. Not asking
who downloads also means the server can't link a download to an account.

| Request | Answer |
| --- | --- |
| `GET /v2/media/{id}` | `200`, the whole blob |
| … with `Range: bytes=a-b`, `bytes=a-` or `bytes=-n` | `206`, `Content-Range: bytes a-b/size` |
| … with a range that starts past the end | `416`, `Content-Range: bytes */size` |
| … with `If-Range: <etag>` that doesn't match | `200`, the whole blob |
| … with `If-None-Match: <etag>` that matches | `304` |
| `HEAD /v2/media/{id}` (without `Tus-Resumable`) | `200`, `Content-Length` |

The `ETag` is the blob's digest in base64url, a strong validator, and a blob
never changes: responses are `Cache-Control: public, max-age=<remaining
lifetime>, immutable`, so a CDN can serve them. A client downloads in ranges
(1 MiB at a time), appending each to a local partial copy; after a failure it
asks for the range after the bytes it has, with `If-Range` set to the ETag it
already knows from the digest. It checks the digest of the whole blob before
decrypting anything.

**Encryption.** The STREAM construction (Hoang, Reyhanitabar, Rogaway, and
Vizár, 2015), as in age and Tink:
- `key = HKDF-SHA256(media_key, salt = 32 zero bytes, info = "ncp/2 media", 32)`.
- The plaintext is padded with zeros to its Padmé length (at most 12% larger;
  the size reveals only O(log log n) bits), then split into 64 KiB segments.
- Segment `i` is `AES-256-GCM(key, nonce_i, segment)`, where `nonce_i` is `i`
  as 11 big-endian bytes followed by `0x01` for the last segment and `0x00`
  otherwise. The blob is the segments in order, each with its 16-byte tag.
- The counter stops segments from being moved or repeated, and the last-segment
  flag stops the blob from being cut short. Each segment can be decrypted on
  its own, so memory use is one segment. The media key is used for one file
  only, so no key and nonce pair is ever reused.
- The real size comes from the Attachment, which is end-to-end encrypted and
  authenticated like any message.

**Lifetimes.** An unfinished upload lasts 24 hours; a blob, 30 days. The server
can't delete a blob when its message is acknowledged, because it doesn't know
which message points at it (that's inside the encryption), so blobs expire by
age. The same blob may be forwarded by sending its Attachment again, with no
new upload.

**What the server sees.** Who uploads, each blob's padded size and upload
times, and download requests by IP address; not file names, types, contents,
keys, or which conversation a file belongs to.

### 5.10 Recovering an account

A device's keys exist only on that device, so clearing a browser or losing a
phone loses them. Whoever controls the account's email address can get the
account back, on a new key:

1. On the new device: `POST /v2/accounts/recover {email, device: {signing_key,
   name}}` returns `{pending_id}`, and a 6-digit code is emailed.
2. `POST /v2/accounts/recover/verify {pending_id, code, prekeys}` returns
   `{account_id, device_id, username}`. In one transaction, the server:
   - revokes every device the account had, deleting their inboxes and prekeys;
   - drops the signed device list, link codes, and link requests, which the old
     primary vouched for;
   - creates the new device under the account's **next** device id, which makes
     it the primary.
3. The new device connects as usual and asks for its conversations
   (CONVERSATIONS_GET with no ids). Links to other devices are made again.

**What comes back:** the username, and the account's place and role in every
conversation, since membership belongs to the account and not to a device.

**What doesn't:** message history (the server never had a readable copy; section
5.11 is how a phone keeps its own), and
messages still waiting for the old devices, which were encrypted to the lost
keys.

**Why the device id isn't reused.** A sender with a cached device list would go
on encrypting to "device 1" under the lost key. The server would accept that,
since the device set matches, and nobody could read it. With a new id the
device set doesn't match: the SEND is refused with MISMATCHED_DEVICES (section
5.2), the sender fetches the new list, and sees that the account key changed.

**What contacts see.** A new account key looks the same whether its owner
recovered the account or someone else did, so clients never accept it silently:
they report that the safety number changed, and hold messages to that account
(and to groups it's in) until the user accepts the new one. Anyone who can read
the account's email can recover it, which makes comparing safety numbers the
check that matters. They get none of the account's earlier messages.

**Limiting guesses.** An attempt is spent before the code is compared, so
parallel guesses can't exceed the limit of 5 per code. An account can be sent 5
recovery codes a day, so an attacker gets at most 25 guesses at a 1-in-1,000,000
code a day, whatever addresses they come from. The cost is that someone who
knows the email address can use up the day's codes. A completed recovery
cancels the account's other pending ones.

### 5.11 Encrypted backups

History lives only on devices (section 5.3), so reinstalling an app would lose
it. A device can keep an encrypted copy of its history somewhere that outlives
the app, such as a phone's shared storage or the phone maker's cloud backup.
Neither place is trusted, so the file and its key are never kept together:

| Who | Has the file | Has the key |
| --- | --- | --- |
| Someone with the phone's storage, or the cloud account | yes | no |
| The server | no | yes |
| The account's owner, signed in | yes | yes |

1. The device sends BACKUP_KEY_GET once and stores the answer. The server makes
   a random 32-byte key the first time an account asks, and returns the same one
   to every device of the account from then on.
2. As history changes, the device writes the whole of it to a new file:

   | Field | Size | |
   | --- | --- | --- |
   | magic | 8 | `NCPBACK1` |
   | account id | 8 | u64, big-endian |
   | created | 8 | u64, Unix milliseconds |
   | salt | 32 | random, new for every file |
   | ciphertext | rest | AES-256-GCM of the gzipped JSON history |

   The file key is `HKDF-SHA256(ikm = backup key, salt, info = "ncp/2 backup")`,
   used once with a zero nonce. The other fields are the associated data.
3. After a reinstall the user recovers the account (section 5.10). The new device
   gets the key with BACKUP_KEY_GET, opens the file, and adds the messages it
   doesn't have, ordered by `conv_seq` like any others.

**What's in it:** messages, with the media keys of their files, conversation
titles and members, and usernames. The files themselves aren't: the new device
downloads them again while the server has them (section 5.9).

**What isn't: the device's keys and sessions.** Restoring those would rewind the
Double Ratchet to an earlier point. The device would then encrypt new messages
with keys it had already used, and fail to read anything sent since. A restored
app is therefore a new device with old history, and contacts still see that the
safety number changed.

**What it costs.** Whoever takes over the email address can ask for the key, as
they can recover the account. They still need the file, which never leaves the
phone except into the owner's own cloud backup. An account that's deleted takes
its key with it, which makes every copy of its backups unreadable.

## 6. Presence and typing

- **PRESENCE_SUBSCRIBE** `{account_ids (≤ 64)}` *replaces* the connection's
  subscription set. A client subscribes to the people it's currently showing,
  such as the open chat and the visible part of the chat list, not to
  everyone. The server answers OK, sends the current PRESENCE for each, then
  sends changes. Accounts that share no conversation with the subscriber are
  left out silently. The filter applies when the subscription is made, so a
  client that watched someone before their first message must subscribe again
  once a message has created the conversation.
- **PRESENCE** `{account_id, online, last_seen_ms}`. An account is online
  while it has at least one ACTIVE connection. **Going offline is announced
  after a 10-second grace period**, so a quick reconnect (a page reload, a
  Wi-Fi blip) doesn't make the account flicker offline and online for every
  subscriber.
- **Cost:** a presence change reaches only its subscribers. Connecting costs
  O(1) presence work, however many accounts exist.
- **TYPING** `{conversation_id, active}` is forwarded as TYPING_NOTICE to other
  members' *online* devices only. It's never queued, and the server drops more
  than one per second per device and conversation. A client treats a typing
  notice as expired after 6 s without a refresh, or as soon as a message from
  that account arrives in the conversation: the "stopped" notice just before a
  quick reply is often the one dropped. This kind of traffic is fine to lose,
  and it's treated that way.

## 7. Heartbeats and liveness

- Each side sends **PING** `{nonce}` once it has received nothing for
  `heartbeat_ms`, and the peer answers PONG with the same nonce.
- A peer that has sent *nothing* for `2 × heartbeat_ms + 5 s` is treated as
  gone, and the connection is closed. That catches a NAT that silently dropped
  the mapping.
- `heartbeat_ms` comes from the client's `keepalive_hint_ms`, clamped to
  10-300 s (default 30 s). A desktop can afford frequent pings; a phone asks
  for fewer and relies on push.
- TCP keepalive is also enabled on the socket, as a backstop.
- A phone freezes an app in the background, timers included, and its connection
  can die meanwhile. When the app comes back, or the phone changes network, the
  client sends a PING at once and reconnects if nothing arrives within 4 s. A
  client waiting out a backoff (section 8) reconnects straight away.

## 8. Closing, draining, and reconnecting

**BYE** `{reason, retry_after_ms, message}`:

| Reason | Sent by | Client then |
| --- | --- | --- |
| `CLIENT_QUIT` | Client | — |
| `SERVER_SHUTDOWN` | Server, during a deploy | Waits `retry_after_ms`, then reconnects |
| `REPLACED` | Server | Doesn't reconnect: another connection for this device took over |
| `SLOW_CONSUMER` | Reserved: a slow consumer's connection closes without a BYE (section 5.3) | Reconnects with backoff |
| `IDLE_TIMEOUT`, `PROTOCOL_ERROR`, `AUTH_FAILED` | Server | Reconnects with backoff (after fixing itself, for protocol and auth errors) |

**Draining:** on shutdown, the server stops accepting connections and sends
each open connection `BYE SERVER_SHUTDOWN` with `retry_after_ms` drawn at
random from the drain window (default 0-10 s). Reconnects then spread out
instead of arriving all at once. Behind a load
balancer, a gateway first answers `/v2/health` with 503 for
`DRAIN_DELAY_MS`, so the balancer stops sending it new connections before the
BYEs go out (section 14.5).

**Reconnect backoff** (client), with "full jitter":
`delay = random(0, min(30 s, 0.5 s × 2^attempt))`, never less than any
`retry_after_ms`, and reset after a session has stayed ACTIVE for 60 s.

## 9. Errors

`ERROR { code, message, retry_after_ms, details }`, with `id` set to the
failed request's id, or 0 for connection-level errors.

| Code | Fatal (closes the connection) | Meaning |
| --- | --- | --- |
| `BAD_FRAME` | yes | Malformed frame, unknown flags, or a payload that doesn't decode |
| `FRAME_TOO_LARGE` | yes | `length` above the announced maximum |
| `UNSUPPORTED_VERSION` | yes | No common version |
| `NOT_AUTHENTICATED` | yes | A request before AUTH_OK |
| `AUTH_FAILED` | yes | Unknown device or bad signature |
| `UNKNOWN_TYPE` | no | Unknown request type |
| `BAD_REQUEST` | no | A field is missing or out of range |
| `FORBIDDEN` | no | Not a member of the conversation |
| `NOT_FOUND` | no | No such account or conversation |
| `MISMATCHED_DEVICES` | no | `details` lists missing and extra devices (section 5.2) |
| `RATE_LIMITED` | no | Retry after `retry_after_ms` |
| `OVERLOADED` | no | The server is shedding load; retry later |
| `INTERNAL` | no | Server bug; safe to retry with the same `msg_id` |

## 10. Limits and rate limiting

Token buckets per device, enforced by the server:

| What | Rate | Burst |
| --- | --- | --- |
| SEND | 20 / s | 60 |
| RECEIPT | 50 / s | 200 |
| TYPING | 1 / s per conversation | 1 |
| PRESENCE_SUBSCRIBE | 2 / s | 10 |
| PROFILES_GET, DEVICES_GET, CONVERSATIONS_GET, RECEIPTS_GET, KEYS_GET | 10 / s | 20 |
| GROUP_CREATE, GROUP_UPDATE | 2 / s | 10 |
| KEYS_UPLOAD, DEVICE_LIST_PUBLISH, LINK_CREATE, BACKUP_KEY_GET | 1 / s | 20 |
| MEDIA_TOKEN_GET | 1 / s | 10 |
| Failed AUTH attempts per IP | 5 / min | 20 |
| Requests to register, recover or link, per IP | 20 / min | 80 |
| Media service requests per IP | 100 / s | 400 |

A successful AUTH isn't counted, because one address can be a whole campus
or mobile network behind NAT, whose devices all sign in again after a
restart. Behind a proxy, the address is the client's own: from a PROXY
protocol header (section 14), or from a header the HTTP proxy sets.

Other limits:
- `msg_id`: 16 bytes.
- `ciphertext`: ≤ 64 KiB per device entry.
- `per_device`: ≤ 1,024 entries.
- `refs` per RECEIPT: ≤ 256.
- Presence subscriptions: ≤ 64.
- Group members: ≤ 1,024. Group titles: 1-64 characters.
- One-time prekeys: ≤ 200 per upload, ≤ 1,000 stored per device. KEYS_GET: ≤ 64 devices.
- Devices per account (on the signed list): ≤ 8.
- Link codes: 10 minutes, one use. Link requests: 10 minutes.
- Emailed codes: 15 minutes, 5 attempts. Recoveries: 5 per account per day.
- Media: blobs ≤ 100 MiB; ≤ 16 unfinished uploads per device; unfinished
  uploads last 24 hours, blobs 30 days, media tokens 1 hour.
- Changes per GROUP_UPDATE: 1. Accounts per change: ≤ 256.
- Undelivered inbox entries expire after **30 days**.

## 11. HTTPS bootstrap API

Not real-time, and used before a device has credentials. Bodies are JSON, and
binary values are unpadded base64url.

| Method and path | Body | Result |
| --- | --- | --- |
| `POST /v2/accounts` | `{username, email, device: {signing_key, name}}` | `202 {pending_id}`. A verification code is emailed (printed to the server log in development) |
| `POST /v2/accounts/verify` | `{pending_id, code, prekeys}` | `201 {account_id, device_id}`. `account_id` is a decimal **string**: it's a u64, and JSON numbers lose precision past 2^53 |
| `POST /v2/accounts/recover` | `{email, device: {signing_key, name}}` | `202 {pending_id}`, and a recovery code is emailed (section 5.10) |
| `POST /v2/accounts/recover/verify` | `{pending_id, code, prekeys}` | `201 {account_id, device_id, username}`. The account's other devices are revoked |
| `POST /v2/devices/link` | `{code, signing_key, name, prekeys}` | `202 {request_id}` (section 5.8) |
| `GET /v2/devices/link/{request_id}` | — | `202 {status: "pending"}`, then `200 {account_id, device_id, username}` once approved |
| `GET /v2/health` | — | `200 {ok: true}` |
| `/v2/media`, `/v2/media/{id}` | — | The media service: tus uploads and range downloads (section 5.9) |
| `GET`/`HEAD` anything outside `/v2/` | — | The browser client's files. Hashed `/assets/*` are `immutable` for a year; other files are `no-cache` with an `ETag`, so they're revalidated (`304`). Paths without an extension get `index.html`. Compressed (`br`, `gzip`) by `Accept-Encoding`, with `Vary` and an `ETag` per encoding |

`prekeys` is `{signed_prekey: {key_id, public_key, signature}, one_time_prekeys: [{key_id, public_key}]}`,
binary values in base64url, so a device can receive messages before it ever
connects.

Errors are `{"error": {"code", "message"}}` with an HTTP status:
- 400 for a malformed field or a wrong code;
- 404 for an unknown `pending_id`, or `NO_ACCOUNT` for recovering an address
  no account uses (registration tells the two apart anyway, with
  `EMAIL_TAKEN`);
- 409 for `USERNAME_TAKEN` or `EMAIL_TAKEN`;
- 410 for an expired code (codes last 15 minutes);
- 429 after 5 wrong codes, `TOO_MANY_RECOVERIES` for an account's sixth
  recovery in a day, or when rate-limited (the last two with `Retry-After`);
- 503 `EMAIL_FAILED` when the code couldn't be emailed. Nothing is left
  pending, and a recovery doesn't count towards the day's five.

The device signing key is an Ed25519 public key (32 bytes). There's no
password: like WhatsApp, an account is proven by its verified contact address,
and each device by its own key.

**Other origins (CORS).** The browser client is same-origin. The Android app's
pages are packed inside the app, at `https://localhost`, so its WebView asks
first: requests with a JSON body, an `Authorization` header, or `PATCH` are
preceded by an `OPTIONS` preflight, answered `204` with
`Access-Control-Allow-*` for origins on the server's list (`APP_ORIGINS`) and
cached for 2 hours. Answers name the headers the page may read
(`Access-Control-Expose-Headers`: `Location`, `Upload-Offset`, `Content-Range`,
…). `/v2/` answers always carry `Vary: Origin`. No endpoint uses cookies, so
credentials are never allowed. The WebSocket handshake isn't subject to CORS, and
AUTH doesn't depend on where a connection comes from.

## 12. Guarantees

| Property | How |
| --- | --- |
| Sender to server: exactly-once acceptance | The client retries SEND with the same `msg_id` until SEND_ACK or a non-retryable error; the server dedups on `(device, msg_id)` |
| Server to device: at-least-once | Unacknowledged inbox entries are redelivered on every connection |
| Device processing: effectively once | The device discards `seq` ≤ its high-water mark, and dedups on `msg_id` |
| Order | Strictly increasing `seq` per device inbox; `conv_seq` gives a total order per conversation |
| Durability | SEND_ACK is sent only after the inbox entries are committed |
| Delivery truth | ✓✓ comes only from a recipient device's RECEIPT |
| Bounded server memory per connection | Delivery window, writes paced by the socket, plus the 4 MiB outbound cap |
| Bounded storage | Entries deleted on ack; a 30-day expiry for the rest |
| Liveness | Heartbeats with a dead-peer deadline; TCP keepalive as a backstop |
| Uploads survive failures | The server's `Upload-Offset` decides where to continue; each failure costs at most one chunk |
| Files can't be swapped or altered | The digest and key are inside the end-to-end encrypted message; each segment is authenticated and numbered |

## 13. Problems and solutions

| Problem | What solves it |
| --- | --- |
| Frames split or merged by the TCP byte stream | Length-prefixed frames and a buffered decoder (section 2) |
| Concurrent writes interleaving on one socket | One writer per connection; frames are queued, never written in pieces |
| A large file holding up the messages behind it (head-of-line blocking) | Files never use the real-time channel: they have their own HTTPS connections (section 5.9) |
| Uploads starting again from zero after a dropped connection | tus resumable uploads and range downloads (section 5.9) |
| One slow client stalling the others | Delivery window, writes paced per socket, and stuck connections closed (section 5.3) |
| Messages lost while a device is offline | Per-device inboxes, cumulative acks, redelivery from the ack point (section 5.3) |
| Duplicates when a send is retried | `msg_id` idempotency (section 5.2) |
| "Delivered" shown for a message nobody received | Receipts come only from recipient devices (section 5.4) |
| Clients pretending to be someone else | Ed25519 device authentication (section 4) |
| Presence work that grows with the square of the user count | Presence subscriptions and deltas (section 6) |
| Strangers watching when someone is online | Presence and typing only between members of a shared conversation; revoked when a member leaves |
| Everyone reconnecting at the same moment after a restart | Grace period on offline, jittered drain, client backoff (section 8) |
| Group messages costing O(members) copies and receipts | `shared` bodies stored once and fanned out by reference; receipts aggregated into counts (section 5.6) |
| The overhead of an HTTP request per message | One binary connection, protobuf, no base64 |
| State tied to one server process | The inbox is the source of truth and notifications are hints, so the session registry lives in a shared key-value store and any gateway can reach any device (section 14) |

## 14. Running as a cluster

A single relay (`npm start`) does everything in one process. For horizontal
scale the same code runs in two roles (`ROLE`), any number of each:

| Role | Holds | Does |
| --- | --- | --- |
| gateway | client connections (raw TLS, WebSocket, HTTPS) | HELLO/AUTH, heartbeats, rate limits, the delivery window, presence subscriptions, media tokens and the media service |
| router | nothing per client | SEND, RECEIPT, TYPING, groups, keys, lookups: everything that needs the message logic |

All nodes share PostgreSQL (the inboxes: the truth) and a key-value store
speaking RESP, Redis's protocol (soft state, rebuilt if lost). The repository
includes `respd` (`kv/`), which implements the commands used below;
`KV_URL=redis://…` can point at a real Redis instead.

```
clients ──TCP──► L4 balancer ──PROXY v2──► gateway ──internal link──► router ──► PostgreSQL
                                             │  ▲                       │
                                             ▼  │ pub/sub hints         ▼
                                       key-value store (registry, presence, membership)
```

### 14.1 Membership

Each node keeps a lease: `SET ncp:node:{id} {json} PX 5000`, renewed every
second, and `SADD ncp:nodes {id}`. `id` is `SERVER_ID` plus random hex, so a
restarted node is a new instance. Joins, drains, and leaves are also
published on `ncp:cluster` so the others react at once instead of at the
next poll.

A node not seen with a lease for 5 s is dead: gateways stop routing to it,
and one node (whoever takes `SET ncp:janitor:{id} … NX PX`) removes what it
registered. Three rules keep a live node from being taken for dead:

- **Blind time doesn't count.** Each node judges the others by when it last
  saw their lease, and time it spent unable to read the store (the store was
  down or restarting, or this node was stalled) is added back. After a store
  restart, every lease is gone and nobody could renew one; that's the store's
  outage, so everyone gets a full lease to write theirs again (and writes it
  the moment it reconnects).
- **The janitor looks once more** (`EXISTS ncp:node:{id}`) right before it
  cleans up, and leaves a node alone whose lease is back.
- **Fencing.** A lease can't tell a dead node from one stalled for longer
  than a lease. The janitor publishes `{"t":"dead","n":{"id":…}}` on
  `ncp:cluster` after cleaning up; a node that reads its own id there was
  only slow, so it writes its lease, its registrations, and its accounts'
  presence back.

### 14.2 The session registry and the bus

| Key | Type | Meaning |
| --- | --- | --- |
| `ncp:reg:{account}` | hash | field `{device}:{instance}:{conn}`: one per live connection. Per connection, so a node only ever deletes its own |
| `ncp:gwacct:{instance}` | set | accounts a gateway has registered (for the janitor) |
| `ncp:grace:{account}` | set, with expiry | presence grace tokens of gateways whose last connection for the account closed |
| `ncp:pv:{account}` | counter | presence version, bumped in the same MULTI as every change |
| channel `ncp:gw:{instance}` | pub/sub | hints for one gateway: `n` new inbox entries, `t` typing, `r` revoke, `x` replace |
| channel `ncp:presence:{account}` | pub/sub | `{on, ls, v}` for gateways with subscribers to that account |

A router that placed inbox entries reads `ncp:reg:{account}` for each
recipient and publishes one hint per gateway holding a connection. The hint
carries no message: the gateway reads the inbox, as in section 5.3. A lost
hint (pub/sub is at most once) costs latency, not messages: the next hint, an
ack, or a reconnect reads the inbox anyway. A router that finds a SEND already
accepted (a retry) hints the conversation's devices again, since whoever
accepted it may have crashed between committing and hinting.

Presence decisions are atomic MULTI blocks: registering returns whether the
account came online (no other live connection and no grace token), and the
version orders the updates a gateway receives. A gateway subscribes to an
account's channel before reading its snapshot, and drops updates older than
the version it has.

If the key-value store restarts, every gateway re-registers its connections,
resubscribes, and refreshes its presence snapshots ("resync").

### 14.3 Consistent hashing

A gateway sends an account's requests to the router that owns it on a hash
ring: each router name gets 160 points (MD5 of `{name}-{i}`, four points per
digest), and an account belongs to the first point clockwise of
`MD5(account)`. Adding a router moves about 1/n of the accounts, all to the
new router; a router leaving moves only its own. Every gateway builds the
same ring from membership, so they agree on owners without talking to each
other. The ring holds routers that are alive, not draining, and connected.

### 14.4 The internal link

One long-lived TCP connection from each gateway to each router (mutual TLS
between machines; plain TCP on a private network here), carrying many
requests at once in NCP/2's framing (section 2) with its own types:

| Type | Name | Direction | Payload |
| --- | --- | --- | --- |
| 0x01 | LINK_HELLO | gateway → router | `{"node": instance, "v": 1}` (JSON) |
| 0x02 | LINK_WELCOME | router → gateway | `{"node": instance}` |
| 0x03 | CALL | gateway → router | `[account u64][device u32][type u8][frame id u32]` + the client frame's payload, unchanged |
| 0x04 | RESULT | router → gateway | zero or more complete client frames, written to the client as they are |
| 0x05 | GOAWAY | router → gateway | no new calls; calls already sent are still answered |

The frame id of CALL and RESULT matches them: answers come back in any order,
so a slow request doesn't hold up the ones behind it. A gateway validates and
rate-limits a frame before forwarding it; the router never sees a socket.

If a link fails mid-call, the gateway retries on the next owner only requests
that are safe to repeat (SEND, deduplicated by `msg_id`; RECEIPT; reads), and
answers the others with `OVERLOADED` rather than risk applying them twice. A
call with no answer within 15 s is never retried: the router may be slow, not
gone.

### 14.5 Load balancing, client addresses, and draining

Clients reach gateways through an L4 (TCP) load balancer: HAProxy in
production (`balancer/haproxy.cfg`), or `ncp-lb` (`balancer/`). It balances
by **least connections**, since a connection lasts hours, with **slow start**
for a gateway that just came up, and checks `GET /v2/health` every 500 ms.

Every connection it opens to a gateway starts with a **PROXY protocol v2**
header carrying the client's address (`LOCAL` for its own health checks).
Gateways believe the header only from `PROXY_PROTOCOL` addresses; per-address
limits (section 10) then apply to real clients.

Deploying a gateway: it marks itself draining in membership, answers
`/v2/health` with 503 for `DRAIN_DELAY_MS` while still serving, then sends
every connection `BYE SERVER_SHUTDOWN` with a random `retry_after_ms`, and
leaves. Its clients reconnect through the balancer to the other gateways,
spread over the drain window. Deploying a router: it sends GOAWAY on every
link, finishes the calls in flight, and leaves; gateways have already moved
its accounts to the next router on the ring.
