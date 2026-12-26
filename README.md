# pinggg!

A Computer Networks course project: an end-to-end encrypted messaging system
built around its own binary wire protocol, **NCP/2**, specified in
[`protocol/SPEC.md`](protocol/SPEC.md).

- **The relay** (`server/`) stores and forwards messages through per-device
  inboxes. Clients connect over **raw TLS 1.3** (port 5222) or over a
  **WebSocket** server written from RFC 6455 (`/v2/ws` on port 8765). Both
  carry the same frames.
- **The web app** (`frontend/`) is a React app on the shared `client` package.
  It talks WebSocket to the relay, which also serves the app.
- **The Android app** (`android/`) packs the same React app into an APK, with a
  small plugin for what a web page can't do: saved chats that survive a
  reinstall, files in Downloads, the back button. It has a build of its own, so
  the web app contains nothing for Android.
- **The command-line client** (`npm run cli`) runs the same `client` package
  over raw TLS, and controls what a browser can't: `TCP_NODELAY`, ALPN, and
  `Expect: 100-continue`.
- **The cluster** (`npm run cluster`) runs the relay as separate gateways and
  routers behind an L4 load balancer, sharing a Redis-protocol session
  registry, and `npm run loadgen` breaks it on purpose under load and measures
  what clients notice.

Messages and files are encrypted on the sending device; the relay only ever
holds ciphertext.

## Quick start

You need Node.js 22, a PostgreSQL 13+ database (a local install, Docker, or a
hosted one such as Neon, Supabase, or RDS), and a current browser.

1. Install everything (one install covers all the workspaces):
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and set `DATABASE_URL`, the only required
   setting. The relay creates the database if it doesn't exist, and its tables.
3. Create a development certificate, build the web app, and start the relay:
   ```bash
   npm run cert
   npm run build
   npm start
   ```
4. Open <https://127.0.0.1:8765/>, accept the warning about the self-signed
   certificate, and create an account. No email is sent in development: the
   code is printed in the relay's log.

To chat with yourself, open <https://localhost:8765/> in a second tab and
create another account there (the browser treats the two addresses as separate
devices). [Run it](#run-it) covers development with hot reloading, the cluster,
and load tests; [Test it](#test-it) covers the tests.

## Project layout

```
.
├── protocol/                 NCP/2 wire protocol: SPEC.md, protobuf schema, frame codec
│   ├── SPEC.md               The specification: frames, handshake, delivery guarantees
│   ├── proto/ncp/v2/         Protobuf schema (code generated into src/gen with `npm run generate`)
│   └── src/                  Frame encoder/decoder, typed messages, shared identifiers
├── server/                   The relay (Node.js, no web framework)
│   ├── src/
│   │   ├── transport/        RFC 6455 WebSocket server, TLS 1.3 + ALPN listener, FrameChannel, PROXY protocol
│   │   ├── cluster/          Membership, shared session registry and bus, hash ring, gateway-router link
│   │   ├── core/             Sessions (the gateway), the router service (send/receipts/typing), groups, receipt aggregation, presence, keys
│   │   ├── http/             Registration, linking and recovery API (api.ts), CORS for the Android app (cors.ts), the web app's static files (webApp.ts)
│   │   ├── media/            Media service: tus uploads, range requests, upload tokens, blob store
│   │   ├── lib/              Token buckets, emailed codes (log or Brevo), Ed25519, LAN address
│   │   ├── store.ts          All SQL: accounts, devices, conversations, inboxes, uploads
│   │   └── main.ts           Entry point: migrations, listeners by ROLE, graceful drain
│   └── scripts/make-dev-cert.ts   Self-signed certificate (with your LAN address) for local TLS
├── kv/                       respd: a Redis-compatible (RESP2) key-value store and pub/sub bus, and its client
├── balancer/                 ncp-lb: L4 load balancer (least connections, slow start, health checks, PROXY v2); haproxy.cfg
├── cluster/                  `npm run cluster` (every node as its own process, control API) and `npm run loadgen`
├── client/                   NcpClient, which runs in browsers and Node, and the command-line client
│   └── src/
│       ├── client.ts         Connection lifecycle, reconnect backoff, store-then-ack delivery, outbox, receipts
│       ├── e2ee.ts, crypto/  X3DH, Double Ratchet, sender keys, safety numbers, file encryption
│       ├── media.ts          Files over HTTPS: tus resumable uploads, ranged downloads that resume
│       ├── backup.ts         Encrypted chat backups: the file format, and merging one into a new device's history
│       ├── transport.ts      Transport interface and WebSocket transport
│       ├── browser/          IndexedDB storage for the browser client
│       ├── node/             Raw TLS transport, crash-safe file store, keep-alive HTTP client, files on disk
│       └── cli/main.ts       `npm run cli`: register, link, and chat from a terminal
├── frontend/                 The web app: React + TypeScript (Vite + Tailwind)
│   ├── public/theme-init.js  Applies the saved theme before first paint
│   └── src/
│       ├── start.tsx         Shows the app: called by main.ts here, and by the Android app
│       ├── App.tsx           Boot: open storage, register or link, claim the device for this tab, start the client
│       ├── components/       Welcome, chat list, conversation, composer, and the dialogs
│       ├── lib/              The client's browser setup, the one-tab lock, what a phone adds (phone.ts), message helpers, formatters
│       └── design-system/    Tailwind preset with the colour tokens, theme, primitives
├── android/                  The Android app (Capacitor)
│   ├── .env.example          Template for .env: the address of the relay it connects to
│   ├── src/                  Starts the React app with the phone's features (phone.ts)
│   └── native/               The Gradle project: MainActivity, PhonePlugin (storage), backup rules, icon
├── db/                       Database config and migrations (TypeScript)
│   ├── index.ts              DATABASE_URL from .env, connection pool, connection errors
│   ├── migrate.ts            Migration runner: status / up / baseline
│   └── migrations/           Numbered SQL files that build the tables
├── package.json              npm workspaces (one for each folder above) and the project scripts
├── tsconfig.base.json        Shared strict TypeScript settings
└── .env.example              Template for .env
```

Git-ignored: `.env` and `android/.env` (your settings and credentials), `data/`
(media blobs, command-line profiles, and dev certificates), `node_modules/`,
`frontend/dist/` and `android/dist/` (the builds), and `cluster/results/` (load
test reports).

## Finding your way around the code

Following one message through the system touches most of it:

1. **Sending.** `client/src/client.ts` puts the message in the outbox, and
   `client/src/e2ee.ts` encrypts it for each of the recipient's devices.
2. **On the wire.** `protocol/src/messages.ts` and `frame.ts` turn it into a
   SEND frame, which travels over raw TLS (`client/src/node/tls.ts`) or a
   WebSocket (`client/src/transport.ts`).
3. **Arriving.** `server/src/transport/` turns either kind of connection back
   into frames, and `server/src/core/session.ts` handles one connection: sign-in,
   heartbeats, rate limits, and delivery.
4. **Routing.** `server/src/core/router.ts` checks the message and stores it in
   the inbox of each recipient device (`server/src/store.ts` holds all the SQL),
   then answers SEND_ACK.
5. **Delivery.** The session of each connected recipient reads its inbox and
   sends DELIVER. The recipient's `client.ts` decrypts and saves the message
   before acknowledging it, and only then does the relay delete its copy.

The user interface starts at `frontend/src/App.tsx`, and
`frontend/src/lib/device.ts` connects it to the client library. For why the
protocol works the way it does, read [`protocol/SPEC.md`](protocol/SPEC.md);
comments in the code refer to its sections.

## Networking concepts, and where to find them

| Concept | Where |
| --- | --- |
| TCP sockets: `listen` and `accept` on the relay, `connect` from the command-line client | `server/src/transport/listeners.ts`, `client/src/node/tls.ts` |
| Length-prefixed binary frames, decoded from a byte stream that may split or merge them | `protocol/src/frame.ts` |
| A WebSocket server written from RFC 6455 (handshake, masking, fragmentation, close) | `server/src/transport/websocket.ts` |
| TLS 1.3 with ALPN choosing the application protocol; `TCP_NODELAY`; TCP keepalive | `server/src/transport/listeners.ts`, `channel.ts`, `client/src/node/tls.ts` |
| Certificates and subject alternative names (localhost, 127.0.0.1, your LAN address) | `server/scripts/make-dev-cert.ts` |
| Finding the LAN address with a connected UDP socket (no packet is sent) | `server/src/lib/network.ts` |
| Challenge-response authentication with Ed25519 (no secret on the wire) | `server/src/core/session.ts` |
| Sliding delivery window with cumulative acknowledgements, as in TCP | `server/src/core/session.ts` |
| Idempotency keys: retries can't duplicate messages | `server/src/core/router.ts` |
| Store and forward through per-device inboxes, deleted on acknowledgement | `server/src/store.ts` |
| Heartbeats and dead-peer detection | `server/src/core/session.ts` |
| Backpressure: each device is sent to only as fast as its socket drains, and one that stops reading is dropped without stalling others | `server/src/core/session.ts` (`pump`, `drained`) |
| Presence by publish/subscribe, with a grace period against flapping | `server/src/core/presence.ts` |
| Token-bucket rate limiting | `server/src/lib/rateLimit.ts` |
| Graceful shutdown: jittered reconnect hints, so clients don't all return at once | `server/src/server.ts`, `server/src/main.ts` |
| Reconnecting with exponential backoff and full jitter | `client/src/backoff.ts`, `client/src/client.ts` |
| "Store, then acknowledge", and an atomic (write, fsync, rename) local store | `client/src/client.ts`, `client/src/node/fileStore.ts` |
| A persistent outbox: retries reuse the message id, so they can't duplicate | `client/src/client.ts` |
| Fault injection: lost acks, connections killed mid-stream, stalled readers | `client/src/e2e.test.ts` |
| Server-side fan-out that stores references, not copies (protobuf messages concatenate) | `server/src/core/router.ts`, `envelopes.ts` |
| Receipts aggregated at the server instead of O(members) messages per message | `server/src/core/receipts.ts` |
| Membership changes as ordered, announced events (the "ghost member" defence) | `server/src/core/groups.ts` |
| End-to-end encryption over an untrusted relay: X3DH, the Double Ratchet, sender keys for groups | `client/src/crypto/`, `client/src/e2ee.ts` |
| A key directory (prekeys) that hands each one-time key out once, under concurrency | `server/src/core/keys.ts`, `server/src/store.ts` |
| Signed device lists, so the relay can't add a device to someone's account | `client/src/e2ee.ts`, `server/src/core/keys.ts` |
| Traffic analysis: padding hides message lengths; what the relay still sees | `client/src/crypto/misc.ts`, `protocol/SPEC.md` §5.7 |
| A malicious-server test suite: plaintext search, ghost devices, swapped keys, replays | `client/src/e2e.test.ts` |
| HTTP/1.1 requests, status codes, and body limits (`413` before reading too far) | `server/src/http/api.ts`, `common.ts` |
| Control plane and data plane apart: the real-time connection hands out tokens, files go over HTTPS | `server/src/media/`, `client/src/client.ts` |
| Resumable uploads (the tus protocol): offsets, `HEAD` to resume, `409` on a wrong offset, per-chunk checksums | `server/src/media/service.ts`, `client/src/media.ts` |
| HTTP range requests (`206`, `Content-Range`, `If-Range`, `416`), `ETag`/`304`, immutable caching | `server/src/media/service.ts` |
| `Expect: 100-continue` and keep-alive from the client side: a refused chunk costs a round trip, not its body | `client/src/node/http.ts` |
| Stateless HMAC tokens any server can check without a database | `server/src/media/tokens.ts` |
| Segmented authenticated encryption (STREAM) and Padmé padding for files | `client/src/crypto/media.ts` |
| Transport-level fault injection: a TCP proxy that cuts connections and throttles bandwidth | `client/src/media.test.ts` |
| One origin for the page, API, WebSocket, and media: no CORS, and a CSP that allows only that origin | `server/src/http/webApp.ts`, `server/src/http/api.ts` |
| Cross-origin requests from the Android app: preflights, exposed headers, `Vary: Origin` | `server/src/http/cors.ts` |
| Half-open connections on a phone: a PING as soon as the app wakes, not when the heartbeat notices | `client/src/client.ts` (`checkConnection`) |
| Backups on untrusted storage: the relay has the key, the phone has the file, and signing in brings them together | `client/src/backup.ts`, `protocol/SPEC.md` §5.11 |
| HTTP caching: content-hashed files `immutable` for a year, the page revalidated with `ETag` and `304` | `server/src/http/webApp.ts` |
| Content negotiation: `Accept-Encoding` with q-values, Brotli or gzip, `Vary`, an `ETag` per encoding | `server/src/http/webApp.ts` |
| A reverse proxy that forwards the WebSocket upgrade (the dev server in front of the relay) | `frontend/vite.config.ts` |
| Durable browser storage: IndexedDB transactions with strict durability, before each acknowledgement | `client/src/browser/storage.ts` |
| One connection per device: a Web Lock and a BroadcastChannel between tabs, `BYE REPLACED` as the fallback | `frontend/src/lib/tabs.ts`, `server/src/core/session.ts` |
| A constrained client: what a browser decides for a page (Nagle, ALPN, masking, keepalive, `100-continue`) | `client/src/transport.ts`, against `client/src/node/tls.ts` |
| Connection pooling and recovery after the database restarts | `db/index.ts` |
| Splitting connection handling (gateways) from message logic (routers) | `server/src/core/session.ts`, `server/src/core/routerService.ts` |
| Request multiplexing over one long-lived TCP connection: tagged calls, out-of-order answers, GOAWAY | `server/src/cluster/link.ts` |
| Consistent hashing with virtual nodes: adding a router moves about 1/n of the accounts | `server/src/cluster/ring.ts` |
| Retrying only idempotent requests after a failure; a timeout is never retried | `server/src/cluster/routing.ts` |
| A session registry in a shared key-value store, and a publish/subscribe bus between servers | `server/src/cluster/directory.ts` |
| Failure detection by leases; not mistaking a store outage for dead nodes; fencing a node that was only slow; cleaning up after one that crashed | `server/src/cluster/membership.ts`, `server/src/server.ts` |
| Ordering updates with version numbers; atomic MULTI/EXEC decisions instead of locks | `server/src/cluster/directory.ts`, `server/src/core/presence.ts` |
| The Redis protocol (RESP2) from both ends: an incremental parser, pipelining, transactions, pub/sub, reconnect and resubscribe | `kv/src/` |
| An L4 load balancer: least connections, slow start, active and passive health checks, redispatch, half-close | `balancer/src/balancer.ts` |
| The PROXY protocol (v1 and v2): the client's address through a TCP proxy, believed only from trusted peers | `server/src/transport/proxyProtocol.ts`, `balancer/src/proxyHeader.ts` |
| Connection draining for deploys: failing health checks, then jittered BYEs | `server/src/server.ts`, `server/src/http/api.ts` |
| Load testing with thousands of real TLS clients, each from its own loopback address (127.0.0.0/8) | `cluster/src/loadgen.ts` |

## How it works

The relay provides:
- account registration;
- Ed25519 device authentication;
- per-device inboxes with acknowledged, windowed delivery;
- receipts that only recipient devices can produce;
- presence by subscription;
- typing indicators;
- groups of up to 1,024 members: admins, membership changes announced to
  every member, fan-out that stores each message once, and receipts
  aggregated into "read by 3 of 5";
- a key directory for end-to-end encryption, signed device lists, linking new
  devices to an account, and recovering an account whose devices are lost;
- a media service for files: resumable uploads and downloads of encrypted
  blobs over HTTPS, kept off the real-time connection;
- the browser client's files, from the same origin;
- heartbeats, rate limits, and graceful draining.

**Horizontal scale** ([`protocol/SPEC.md`](protocol/SPEC.md) §14). The same
relay runs as one process (`npm start`) or as a cluster. **Gateways** hold the
client connections and do the per-connection work: the handshake, heartbeats,
rate limits, the delivery window, presence. **Routers** run the message logic.
A gateway forwards each request over a long-lived internal link to the router
that owns the sender's account on a consistent-hash ring, and writes back the
answer without looking at it. Which gateway holds which device lives in a
shared key-value store spoken to in RESP, Redis's protocol, and routers wake
the right gateways through its publish/subscribe channels. That state is
soft: PostgreSQL's inboxes stay the truth, so losing the store costs a
moment's latency, not messages. Clients reach the gateways through an L4 load
balancer that balances by connection count and tells each gateway the
client's real address in a PROXY protocol header.

The client (`client/`) reconnects with jittered backoff, stores each message
before acknowledging it, and keeps unsent messages in a persistent outbox. The
same code runs in the browser (storage in IndexedDB) and in Node (storage in
files).

**End-to-end encryption.** Every message is encrypted on the sending device
and decrypted on the receiving one; the relay stores and forwards only
ciphertext ([`protocol/SPEC.md`](protocol/SPEC.md) §5.7-5.8):
- **Direct chats:** X3DH sets up a session with each of the other person's
  devices (and your own other devices) from keys they uploaded in advance,
  so it works while they're offline. The Double Ratchet then gives every
  message a new key: a stolen key doesn't open earlier messages, and the
  session heals after a compromise.
- **Groups:** each device has a sender key per group, sent to every member
  device over the pairwise sessions, so a message is encrypted once and the
  relay can still fan it out. The key is replaced when someone leaves.
- **Devices:** the account's first device signs the list of its devices, and
  clients encrypt only to devices on a signed list. A device the relay adds on
  its own gets nothing: the send fails instead.
- **Safety numbers:** 60 digits that both people see; if they match, nobody is
  in the middle. If someone's key changes, sending to them pauses until you
  accept the change.
- **Padding:** messages are padded to multiples of 160 bytes, so their lengths
  show only roughly.

**Files** ([`protocol/SPEC.md`](protocol/SPEC.md) §5.9) never travel on the
chat connection, so a large video can't hold up the messages behind it. The
sending device encrypts a file under a new key, in 64 KiB segments that each
carry their own authentication tag, padded so its size shows only roughly. It
uploads the blob over HTTPS in 1 MiB chunks using the tus resumable upload
protocol: after a dropped connection it asks the server how much arrived and
sends only the rest, even after the app restarts. Then it sends an ordinary
encrypted message holding the blob's id, key, and SHA-256 digest. Recipients
download the blob with HTTP range requests (which resume the same way), check
the digest, and decrypt it. A group's file is uploaded once, however many
members it has. Uploads need a short-lived token, which the device gets over
its authenticated chat connection. Downloads need none: the random id is the
capability and the bytes are ciphertext, and not asking means the relay can't
tell which account downloaded what.

The relay still sees who talks to whom, when, roughly how much, and who is in
each group. The cryptographic primitives (curves, hashes, AES-GCM) come from
the audited [noble](https://paulmillr.com/noble/) libraries; only the protocol
state machines are this project's.

## The browser client

A chat list and conversations with receipts (✓ sent, ✓✓ delivered, read),
typing indicators, presence ("online", "last seen"), groups with admins, files
with image previews and progress bars, safety numbers, device linking, and
account recovery. There are no passwords: registering makes this browser's
keys, and only their public halves go to the relay. A browser can also join an
existing account as a linked device, or take over an account whose devices are
lost (see [Recovering an account](#recovering-an-account)).

**Your account** (the button with your initials) lists the account's devices,
links and removes them, and signs out.

**No jargon.** The app is for people who just want to chat, so it never shows
keys, relays, or error messages written for developers:
`frontend/src/lib/errors.ts` turns failure codes into plain sentences, and the
original goes to the browser's console. The same figures an engineer would want
are in the command-line client, where `/status` shows the transport, the
relay, the heartbeat interval, the delivery window, the largest frame, the
inbox cursor, and a round-trip measurement over NCP's own PING/PONG.

**What the browser decides for the page,** and the command-line client controls
itself: a page can't set `TCP_NODELAY`, choose ALPN (its WebSocket starts as an
HTTP/1.1 Upgrade), see the masking of its own frames, configure TCP keepalive,
or send `Expect: 100-continue`.

**The logo** (`frontend/src/components/Brand.tsx`) is a "p" that is also a
speech bubble: a ping and its echoes. The icons in `frontend/public/` are the
same mark.

**Storage.** Each browser origin is one device. Its keys, sessions, and
messages are kept in that origin's IndexedDB, and every write that comes
before an acknowledgement is committed with strict durability (the browser's
equivalent of fsync). They aren't encrypted at rest, so anyone with access to
the browser profile can read them. The app asks the browser not to clear them
when it runs short of space. Clearing the site's data deletes the
device; if it was the account's first device, the account can no longer link
or remove devices.

**One tab at a time.** All tabs of an origin share one IndexedDB, so they
would be the same device twice. A Web Lock makes one tab the owner. Opening
another tab offers "Use here", which asks the owner over a BroadcastChannel to
disconnect and hand over. Web Locks only exist in secure contexts (HTTPS or
localhost); elsewhere the relay's `BYE REPLACED` closes the older connection.

## The Android app

The APK holds the React app's files and shows them in a WebView, so chats open
without a connection and there's one UI to maintain. `android/src/phone.ts` tells
that UI what the phone can do, and passes its calls on to `PhonePlugin.java`.

The app has to be told where the relay is: copy `android/.env.example` to
`android/.env` and set `VITE_RELAY_URL` to your own relay before building. The
relay lets the app's origin, `https://localhost`, use the API (`APP_ORIGINS`,
CORS). The app runs on Android 10 and later.

**Chats survive a reinstall, as in WhatsApp.** The app keeps an encrypted copy of
its history on the phone ([SPEC.md](protocol/SPEC.md) §5.11). The relay has the
key and never the file, so a copy is useless to anyone who can't sign in to the
account. After reinstalling, signing in with the emailed code gets the key, and
the chats come back in one of three ways:

| | What happens | Needs |
| --- | --- | --- |
| Kept data | Android asks "Keep app data?" while uninstalling. If kept, the app opens as if nothing happened, without signing in | The user to tick the box (not every phone maker shows it) |
| Android's backup | The copy is put back during the install, and offered right after signing in | Google backup switched on, and a night since the first chat |
| Documents/pinggg | The app asks for the file, and opens the right folder | Two taps. Android hides an earlier install's files from an app until the user picks one |

The keys that identify the device are never in the copy, so a reinstalled app is a
new device: contacts see that the safety number changed.

**A phone freezes apps in the background,** and their connections die without
either end being told. When the app comes back it sends a PING at once and
reconnects if nothing answers within 4 seconds, instead of waiting for the
heartbeat to notice. While it's closed, messages wait in the device's inbox on the
relay. There are no notifications yet: they'd need Firebase Cloud Messaging, or a
permanent connection of the app's own.

**Building it** needs a JDK 21 and the Android SDK (platform 36, build tools), with
`JAVA_HOME` and `ANDROID_HOME` set:

```bash
npm run build:android
cd android/native && ./gradlew assembleRelease
```

(In PowerShell, `.\gradlew` instead of `./gradlew`, on a line of its own.) The APK is
then in `android/native/app/build/outputs/apk/release/`.

A release is signed with the key described by `~/.pinggg/signing.properties`
(`storeFile`, `storePassword`, `keyAlias`, `keyPassword`), which isn't in the
repository. Android installs an update only if it's signed with the same key, so
keep a copy of that folder somewhere safe. Raise `versionCode` in
`android/native/app/build.gradle` for each release.

## Database setup

The relay connects to whichever PostgreSQL server `DATABASE_URL` names. It
doesn't install or manage a server of its own. Everything about the database is
in `db/`: the connection pool (`index.ts`), and numbered SQL migrations
(`migrations/`) applied by `migrate.ts`.

1. **Put `DATABASE_URL` in `.env`.** `.env` is git-ignored, so credentials stay
   out of the repository. For the local PostgreSQL that pgAdmin shows:
   ```
   DATABASE_URL=postgresql://postgres:YOUR_PASSWORD@localhost:5432/network_chat
   ```
   - URL-encode special characters in the password (`@` becomes `%40`).
   - Hosted databases such as Supabase or Neon usually also need `?sslmode=require`.
2. **Start the relay** (or run `npm run migrate` on its own). On the first run
   it **creates the `network_chat` database** if it doesn't exist, then
   applies the migrations to build the tables.
3. **In pgAdmin**, right-click *Databases* under your server and choose
   *Refresh*. `network_chat` appears with its tables.

Migrations are tracked in a `schema_migrations` table, so each one runs exactly
once. See [`db/README.md`](db/README.md) for `status`, `up`, `baseline`, and
how to add one.

**Connection pool.**
- `db/index.ts` keeps up to 10 connections open and lends them to requests,
  instead of opening a TCP connection (and a login) for every query. Idle
  connections are closed after 30 seconds.
- A connection the database closes is dropped from the pool, so the relay
  carries on by itself after PostgreSQL restarts.
- Queries use unnamed prepared statements, so it also works behind poolers
  such as PgBouncer or Supabase's.

**Connection errors.**
- Connections time out after 10 seconds unless the URL sets its own `connect_timeout`.
- A failed connection prints the cause with a hint, and exits. Typical causes:
  no answer from the host, a rejected login, missing permission to create the
  database, or SSL required.
- The password is never printed.

## Run it

All commands run from the project root. Install everything once (the
workspaces share one `node_modules/`), and create a development certificate.
The certificate covers `localhost`, `127.0.0.1`, and your LAN address, and the
relay uses it for HTTPS, WSS, and the raw TLS listener:

```bash
npm install
```

```bash
npm run cert
```

**Production build.** Build the web app, then start the relay. It
applies its migrations to the database in `DATABASE_URL` first, then serves the
app at <https://127.0.0.1:8765/> and prints the address to use from other
devices on your network:

```bash
npm run build
```

```bash
npm start
```

The certificate is self-signed, so each browser warns about it once; accept
the warning to continue. Phones on the same network can open the LAN address
the relay prints.

**Development.** Start the relay, which restarts when you edit a file:

```bash
npm run dev
```

In a second terminal, start the Vite dev server for the browser client:

```bash
npm run dev:web
```

Open <http://localhost:5173>. Vite reverse-proxies `/v2` to the relay,
WebSocket upgrades included, so the page still talks to a single origin.
After you register, the relay prints the emailed verification code in its log.

**Two people in one browser.** Every origin gets its own IndexedDB, so
<http://localhost:5173> and <http://127.0.0.1:5173> are two separate devices:
register a different user in each, and chat between the tabs. A private
window or another browser works too. The command-line client can join in as a
third user.

**As a cluster.** Three gateways, two routers, respd, and the load balancer,
each its own process with its output prefixed by its name. Clients connect to
the balancer: raw TLS on 7443 and the web app on <https://127.0.0.1:8080/>.
Its live stats page is at <http://127.0.0.1:8404/>:

```bash
npm run cluster
```

Production would run HAProxy and Redis in place of `ncp-lb` and `respd`;
`balancer/haproxy.cfg` is the equivalent configuration (not yet run against a
real HAProxy), and `KV_URL` can point at a real Redis. A control
API on 127.0.0.1:7000 breaks things on purpose:
`curl -X POST 127.0.0.1:7000/nodes/gw1/kill` crashes a gateway, `/drain` stops
one gracefully, `/start` brings it back, and `/deploy` restarts every node in
turn.

**Load test.** In a second terminal, with the cluster running, simulate
devices and break something mid-run. Each device is a real NCP/2 client over
TLS, paired with another and sending it a message a second:

```bash
npm run loadgen -- --devices 2000 --scenario kill
```

Scenarios: `steady`, `kill` (crash a gateway), `drain` (restart one
gracefully), `router-crash`, `deploy` (rolling restart of everything), and
`kv-restart`. It prints connections per gateway, messages a second, p50/p99
delivery latency, how long recovery took, and whether every acknowledged
message arrived; `--help` lists the options. The load generator writes test
accounts (`load0`, `load1`, ...) into the database, so use a development
database.

Measured on a 4-core laptop running the whole cluster, PostgreSQL, and the
load generator at once, with 2,000 devices:
- 500 messages a second had a median latency of 8.5 ms (p99 19 ms). Queues
  started to build past about 700 a second, with the CPU, mostly
  PostgreSQL's commits, as the limit.
- When a gateway crashed, its 667 devices were back on the others within
  4 s. A graceful drain spread their return over its 10 s window instead.
- A router crash went unnoticed by clients.
- A rolling restart of every node took 27 s.
- No acknowledged message was lost in any of these.

To check types across all the workspaces:

```bash
npm run typecheck
```

## Configuration

`db/index.ts` loads `.env` from the project root with dotenv. Variables already
set in the environment win over `.env`. See `.env.example`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | none (required) | PostgreSQL connection string |
| `HOST` | `0.0.0.0` | Where both listeners bind |
| `TCP_PORT` | `5222` | Raw TLS 1.3 listener (ALPN `ncp/2`), for native and command-line clients |
| `HTTP_PORT` | `PORT`, or `8765` | The web app, registration API, WebSocket (`/v2/ws`, subprotocol `ncp.v2`), and media. Hosting platforms set `PORT` |
| `TLS_CERT`, `TLS_KEY` | `data/dev-cert.pem`, `data/dev-key.pem` | Certificate for both listeners. Without one, HTTP is plain and the raw TLS listener stays off |
| `WEB_DIR` | `frontend/dist` | The browser client's build, served at `/`. Empty: serve only the API |
| `APP_ORIGINS` | `https://localhost` | Other origins whose pages may use the API (CORS), separated by commas. The default is the Android app's |
| `SERVER_ID` | the host name | Sent to clients in WELCOME |
| `MEDIA_DIR` | `data/media` | Where encrypted file blobs are stored |
| `MEDIA_TOKEN_SECRET` | random at each start | 32+ bytes (hex) for signing upload tokens; set it so tokens survive restarts, and share it between servers |
| `MEDIA_PUBLIC_URL` | the relay itself | Where clients send media requests, if somewhere else (a CDN or a separate media host) |
| `MEDIA_STORAGE_MB` | no limit | Refuse new uploads once all files together would pass this, so they can't fill the disk |
| `EMAIL_MODE` | `log`, or `send` when `NODE_ENV=production` | `log` prints emailed codes in the relay's log; `send` delivers them through Brevo |
| `BREVO_API_KEY`, `BREVO_SENDER_EMAIL` | none (required to `send`) | Brevo's API key, and a sender address verified there |
| `BREVO_SENDER_NAME` | `pinggg!` | The name codes are sent from |
| `CLIENT_IP_HEADER` | unset | Behind an HTTP reverse proxy: the header that names the client, such as `X-Real-IP`. Only for a proxy that always sets it itself |
| `ROLE` | `all` | `gateway`, `router`, or `all` (both, as a single relay) |
| `KV_URL` | `memory:` | The shared session registry: `memory:` (in-process, single relay only) or `redis://host:port` (respd or Redis) |
| `LINK_PORT`, `LINK_HOST` | none, `127.0.0.1` | Where a router listens for gateways (required with `ROLE=router`) |
| `LINK_ADVERTISE` | `LINK_HOST:LINK_PORT` | The router's link address as other nodes should dial it |
| `PROXY_PROTOCOL` | unset | Comma-separated addresses or subnets of load balancers whose PROXY protocol headers to believe |
| `DRAIN_DELAY_MS` | `0` single, `3000` cluster | How long a draining gateway fails health checks, still serving, before sending BYEs |
| `NCP_RELAY_URL` | `https://127.0.0.1:8765` (`http://` without a certificate) | Vite dev server only, read from the shell: where `/v2` is proxied |
| `DEV_HTTPS` | unset | Vite dev server only: `1` serves it over HTTPS with the dev certificate, so phones get a secure context |

Relative paths are resolved from the project root.

## Chat from a terminal

Register (the relay prints the emailed code in its log in development), then
chat over raw TLS. Run the same commands with another username in a second
terminal to talk to yourself, or chat with someone using the browser client:

```bash
npm run cli -- register --username alice --email alice@example.com
```

```bash
npm run cli -- chat --profile alice
```

Inside a chat, `/to bob` opens a conversation, anything else you type is sent
to it, and `/help` lists the other commands. `/newgroup bob,carol Study group`
creates a group, and `/to Study group` opens it. In a group, `/info` shows who
has received and read your last message. `/safety bob` shows your safety number
with bob, to compare with the one bob sees. `/send "path/to/a file.pdf" a caption`
sends a file to the open chat; `/files` lists the chat's files, and `/save 2`
downloads, checks, and decrypts one into `data/cli/<profile>/downloads/`. Profiles, including each device's
private keys and encryption sessions, are kept in `data/cli/<profile>/`
(git-ignored). Add `--websocket wss://127.0.0.1:8765/v2/ws` to use WebSocket
instead of raw TLS.

## Linking devices

An account's first device (a browser or a terminal) can add others. In the
browser, open your account (your initials, top left) and choose *Link a
device*; in a terminal chat, type `/link`. Either shows a one-time code, valid for 10
minutes. On the new device, choose *Link this device* on the welcome screen,
or run:

```bash
npm run cli -- link --code ABCDE-FGHJK --profile alice-laptop
```

The new device shows a code (the fingerprint of its key), and the first device shows the same one
and asks you to approve (`/approve` in a terminal). Check that they match
before approving. The device list shows the account's devices, and the first
device can remove one (`/devices` and `/revoke 2` in a terminal).

## Recovering an account

Clearing a browser's data, or losing the device, loses its keys and chats. To
get the account back, choose *Recover your account* on the welcome screen, or
run:

```bash
npm run cli -- recover --email alice@example.com --profile alice-new
```

The relay sends a 6-digit code to the account's email address (in development,
it prints the code in its log). Entering it gives this device a new key and
makes it the account's primary device.

| Comes back | Doesn't |
| --- | --- |
| The username and email | Old messages and files: only the lost devices had them (the Android app can restore [its own copy](#the-android-app)) |
| Every group, with the same role (admins stay admins) | Messages sent while the account was lost: they were encrypted to the old key |
| The list of direct chats, empty | Linked devices: they're signed out, and can be linked again |

Contacts see that the safety number changed, and their messages are held back
until they accept the new one, because someone else with access to the email
address could do the same. Comparing the numbers in person or on a call is how
to tell. A code allows 5 attempts, and an account can be sent 5 codes a day.
[SPEC.md](protocol/SPEC.md) §5.10 explains why the recovered device gets a new
device number instead of the old one.

## Deploying it

What gets deployed is the smallest version that still has the whole
architecture: **one relay process and PostgreSQL**. It's the same code as the
cluster, with the gateway and the router in one process and the registry in
memory. It runs on [Railway](https://railway.com), where one service runs the
relay and the relay serves the web app:

```
browser ──HTTPS, WSS──► Railway's edge ──HTTP──► relay ──private network──► PostgreSQL
                        (ends TLS, adds            │
                         X-Real-IP)                └── volume: encrypted files
```

| | Deployed | Cluster (`npm run cluster`) |
| --- | --- | --- |
| Processes | 1 relay | 3 gateways, 2 routers, respd, load balancer |
| Measured | 40 devices sending 40 messages a second: p50 6 ms, none lost, about 90 MB of memory | 2,000 devices sending 500 a second: p50 8.5 ms, none lost |
| A crash or deploy | Everyone reconnects once the relay is back | The other nodes take over |
| Kept in both | End-to-end encryption, per-device inboxes, store-then-ack delivery, retries without duplicates, backpressure, rate limits, graceful drain | |

While the relay restarts, nothing is lost: accepted messages are in
PostgreSQL, clients keep unsent ones and reconnect with backoff.

**Steps**

1. In [Brevo](https://www.brevo.com), verify a sender address and create an
   API key. (Codes go through its HTTPS API, since Railway blocks SMTP on
   smaller plans.)
2. In Railway, create a project with a PostgreSQL database and an empty
   service for the relay. Pick the same region for both, near your users.
   Under the relay's settings, set:

   | Setting | Value |
   | --- | --- |
   | Build command | `npm run build` |
   | Start command | `cd server && exec node --import tsx src/main.ts` (`exec`, so the relay itself gets the shutdown signal) |
   | Healthcheck path | `/v2/health`, with a timeout of 120 seconds |
   | Restart policy | Always (paid plans only; the trial and Free plan restart it after a crash, up to 10 times) |
   | Draining time | 15 seconds, for the graceful drain |

3. Attach a volume to the relay's service, mounted at `/data`.
4. Set the service's variables:

   | Variable | Value |
   | --- | --- |
   | `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (a reference, so the password stays in one place) |
   | `EMAIL_MODE` | `send` |
   | `BREVO_API_KEY` | your key |
   | `BREVO_SENDER_EMAIL` | your verified sender |
   | `CLIENT_IP_HEADER` | `X-Real-IP` |
   | `MEDIA_DIR` | `/data/media` |
   | `MEDIA_STORAGE_MB` | `400` for the trial's 0.5 GB volume, `4000` for a 5 GB one |
   | `SERVER_ID` | `network-chat` |

5. Connect this repository as the service's source, which starts the first
   deploy; each push to `main` then deploys again. A private repository has to
   be allowed first, in the settings of [Railway's GitHub
   app](https://github.com/apps/railway-app).
6. Under Networking, generate a domain. Then open
   `https://<your domain>/v2/health`, and register at `https://<your domain>/`.

The relay applies its migrations at every start, so there's no separate step.
Its log should say `Email codes: sent through Brevo` and `Client IPs: read
from the x-real-ip header`. If codes don't arrive, look for `[email] not
sent` there: `Brevo answered 401` means a wrong key, or that Brevo is
blocking addresses it doesn't know (its Authorized IPs setting).

**Keep in mind**

- One instance only. The registry is in the relay's memory, so two of them
  wouldn't see each other's devices; more than one means running the cluster
  roles with a shared `KV_URL`. (Railway doesn't allow replicas with a volume
  anyway.)
- Each deploy disconnects everyone for a few seconds, since the volume can
  only be attached to one running version at a time.
- Anyone who finds the address can register.
- Railway's trial lasts 30 days or $5 of usage. Its Free plan after that
  allows one volume, and this uses two (database and files), so staying online
  takes the Hobby plan. A trial that Railway hasn't verified also limits
  outgoing connections, which can stop the emails.
- Everything goes through HTTPS and WebSocket on port 443. Raw TLS needs a
  certificate and a TCP proxy of its own, which this setup leaves out, so the
  command-line client connects with `--websocket`:

  ```bash
  npm run cli -- register --username alice --email alice@example.com --server https://<your domain>
  ```

  ```bash
  npm run cli -- chat --profile alice --websocket wss://<your domain>/v2/ws
  ```

## Test it

Integration tests run a real server against a real database, which they wipe,
so point them at a throwaway one:

```bash
TEST_DATABASE_URL=postgresql://postgres:PASSWORD@localhost:5432/ncp_test npm test
```

In PowerShell:

```powershell
$env:TEST_DATABASE_URL = "postgresql://postgres:PASSWORD@localhost:5432/ncp_test"; npm test
```

Without `TEST_DATABASE_URL`, only the tests that need no database run.

## Design system

The browser client's look comes from a self-contained design system in
[`frontend/src/design-system/`](frontend/src/design-system/README.md):

- **Tailwind preset** (`tailwind-preset.ts`): holds the colour tokens for a
  light theme that is mostly white and a dark theme that is mostly black. It
  emits them as CSS variables and exposes them as semantic classes such as
  `bg-surface`, `text-fg-muted`, `bg-accent`, and `text-danger`. Green is
  reserved for success/online and red for errors/destructive actions. The
  app's only stylesheet, `src/index.css`, is the three `@tailwind` lines.
- **Theme** (`theme.tsx`): `ThemeProvider` and `useTheme()`, saved in
  `localStorage`, with a no-flash script in `public/theme-init.js`.
- **Primitives**: `Button`, `Field`, `Input`, `SearchInput`, `Dialog`,
  `Avatar`, `CountBadge`, `MessageStatus`, `StatusDot`, `Notice`,
  `FormMessage`, `Eyebrow`, `Icon`, `ThemeToggle`.

The components are custom rather than taken from a UI library. Chat kits ship
their own themes or are tied to a vendor backend, and general kits bring a
second styling engine. The design-system README has the full comparison, the
token reference, and steps for reusing it in another project.

## Security notes

- **Encryption.** See [How it works](#how-it-works) for what is encrypted and
  what the relay can still see.
- **Content-Security-Policy.** The app page is served with a strict policy:
  scripts and connections come only from the app's own origin, there are no
  inline scripts, and the page can't be framed. That limits what an injected
  script could do with the keys in the page.
- **No passwords.** An account is proven by its verified email address, and
  each device by its own Ed25519 key, so there's no password to phish or
  reuse. The other side of that: whoever can read the account's email can
  recover the account. They get its name and groups but none of its messages,
  and every contact is warned that the safety number changed.
- **Keys at rest.** The browser keeps its private keys in IndexedDB, and the
  command-line client in `data/cli/`, both unencrypted. Protect the browser
  profile and that folder.
- **On the internet**, the relay needs a certificate from a trusted authority
  (or a platform that ends TLS for it) and a real email provider; see
  [Deploying it](#deploying-it). With `NODE_ENV=production` it won't start
  without one, unless `EMAIL_MODE=log` says so.
