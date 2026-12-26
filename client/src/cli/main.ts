/**
 * Command-line NCP/2 client: the raw-socket client (TLS 1.3 over TCP, ALPN
 * ncp/2), sharing all its protocol logic with the browser through NcpClient.
 *
 *   npm run cli -- register --username alice --email alice@example.com
 *   npm run cli -- chat --profile alice
 *   npm run cli -- link --code ABCDE-FGHJK --profile alice-phone
 *   npm run cli -- recover --email alice@example.com --profile alice-new
 *
 * Each profile lives in data/cli/<profile>/ (git-ignored): identity.json holds
 * the device's private key, state.json its messages, queues, and end-to-end
 * encryption keys and sessions, media/ encrypted files still being uploaded or
 * downloaded, and downloads/ the files saved with /save.
 */
import { existsSync, readdirSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { rootCertificates } from "node:tls";
import { parseArgs } from "node:util";
import { NcpClient, type ConnectionState } from "../client.js";
import { parseIdentity, serializeIdentity, type Identity, type SerializedIdentity } from "../identity.js";
import { FileStore } from "../node/fileStore.js";
import { nodeGetter, nodeHttp, nodePoster, type Certificates } from "../node/http.js";
import { DirectoryMediaFiles, fileSink, fileSource } from "../node/mediaFiles.js";
import { tlsTransport } from "../node/tls.js";
import { completeRecovery, completeRegistration, finishLink, RegistrationError, startLink, startRecovery, startRegistration } from "../register.js";
import type { StoredMessage, SystemEvent } from "../store.js";
import { webSocketTransport } from "../transport.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PROFILES = process.env.NCP_CLI_HOME ?? path.join(ROOT, "data", "cli");
const DEFAULT_CA = path.join(ROOT, "data", "dev-cert.pem");

const USAGE = `pinggg! command-line client (NCP/2)

  npm run cli -- register --username <name> --email <address> [options]
      --profile <name>       where to save this device (default: the username)
      --server <url>         registration API (default: https://127.0.0.1:8765)
      --ca <file>            certificate to trust (default: data/dev-cert.pem if present)
      --device-name <name>   how this device is listed (default: "command line")

  npm run cli -- link --code <code> --profile <name> [options]
      links this computer to an existing account: get the code with /link
      in a chat on the account's primary device, then approve it there
      --server, --ca, --device-name as for register

  npm run cli -- recover --email <address> --profile <name> [options]
      gets an account back after losing its devices, with an emailed code:
      its name and groups return, its old messages don't, and every other
      device is signed out
      --server, --ca, --device-name as for register

  npm run cli -- chat [--profile <name>] [options]
      --host <host>          relay host (default: 127.0.0.1)
      --port <port>          raw TLS port (default: 5222)
      --ca <file>            certificate to trust (default: data/dev-cert.pem if present)
      --websocket <url>      use WebSocket instead of raw TLS, e.g. wss://127.0.0.1:8765/v2/ws
      --server <url>         HTTPS API, for files (default: the --websocket host, or https://<host>:8765)
      --verbose              log connection details
`;

const colour = (code: number) => (text: string) => (process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text);
const dim = colour(2);
const bold = colour(1);
const green = colour(32);
const cyan = colour(36);
const red = colour(31);
const yellow = colour(33);

/** --ca trusts that certificate alone. The development one is trusted besides the public authorities, so a deployed relay works too. */
async function readCa(file: string | undefined): Promise<Certificates | undefined> {
  if (file) return readFile(file);
  return existsSync(DEFAULT_CA) ? [...rootCertificates, await readFile(DEFAULT_CA)] : undefined;
}

/** Where files go unless --server says: the relay a WebSocket URL points at (one port for everything), or the default HTTPS port. */
function apiBeside(websocket: string | undefined, host: string): string {
  return websocket ? new URL(websocket.replace(/^ws/, "http")).origin : `https://${host}:8765`;
}

// ---- register --------------------------------------------------------------------------

async function register(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      username: { type: "string" },
      email: { type: "string" },
      profile: { type: "string" },
      server: { type: "string", default: "https://127.0.0.1:8765" },
      ca: { type: "string" },
      "device-name": { type: "string", default: "command line" },
    },
  });
  if (!values.username || !values.email) return void console.log(USAGE);
  const profile = values.profile ?? values.username;
  const identityFile = path.join(PROFILES, profile, "identity.json");
  if (existsSync(identityFile)) throw new Error(`profile "${profile}" already exists (${identityFile})`);

  const post = nodePoster(values.server!, await readCa(values.ca));
  const pending = await startRegistration(post, { username: values.username, email: values.email, deviceName: values["device-name"]! });
  console.log(`A verification code was sent to ${values.email}. A relay running on your own computer prints it in its log instead.`);
  const identity = await withCode((code) => completeRegistration(post, pending, code));
  await saveIdentity(identityFile, identity);
  console.log(`Registered ${bold(identity.username)} (account ${identity.accountId}, device ${identity.deviceId}).`);
  console.log(`Start chatting with: npm run cli -- chat --profile ${profile}`);
}

/** Asks for the emailed code until it's right (or there's no point asking again). */
async function withCode(confirm: (code: string) => Promise<Identity>): Promise<Identity> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (;;) {
      const code = await prompt.question("Code: ");
      try {
        return await confirm(code);
      } catch (error) {
        if (!(error instanceof RegistrationError && (error.code === "WRONG_CODE" || error.code === "BAD_CODE"))) throw error;
        console.log(red("That code isn't right; try again."));
      }
    }
  } finally {
    prompt.close();
  }
}

// ---- recover (SPEC.md §5.10) -------------------------------------------------------------

async function recover(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      email: { type: "string" },
      profile: { type: "string" },
      server: { type: "string", default: "https://127.0.0.1:8765" },
      ca: { type: "string" },
      "device-name": { type: "string", default: "command line" },
    },
  });
  if (!values.email || !values.profile) return void console.log(USAGE);
  const identityFile = path.join(PROFILES, values.profile, "identity.json");
  if (existsSync(identityFile)) throw new Error(`profile "${values.profile}" already exists (${identityFile}): choose a new name for the recovered device`);
  const post = nodePoster(values.server!, await readCa(values.ca));
  const pending = await startRecovery(post, { email: values.email, deviceName: values["device-name"]! });
  console.log(`A recovery code was sent to ${values.email}. A relay running on your own computer prints it in its log instead.`);
  console.log(yellow("Entering it signs out every other device of the account."));
  const identity = await withCode((code) => completeRecovery(post, pending, code));
  await saveIdentity(identityFile, identity);
  console.log(`Recovered ${bold(identity.username)} (account ${identity.accountId}): this is now its primary device, number ${identity.deviceId}.`);
  console.log(dim("Your groups are back; messages from before aren't. Contacts will see that your safety number changed."));
  console.log(`Start chatting with: npm run cli -- chat --profile ${values.profile}`);
}

async function saveIdentity(identityFile: string, identity: Identity): Promise<void> {
  await mkdir(path.dirname(identityFile), { recursive: true });
  await writeFile(identityFile, JSON.stringify(serializeIdentity(identity), null, 2));
  await chmod(identityFile, 0o600).catch(() => {}); // the private key: owner-only where the file system supports it
}

// ---- link (SPEC.md §5.8) -----------------------------------------------------------------

async function link(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      code: { type: "string" },
      profile: { type: "string" },
      server: { type: "string", default: "https://127.0.0.1:8765" },
      ca: { type: "string" },
      "device-name": { type: "string", default: "command line" },
    },
  });
  if (!values.code || !values.profile) return void console.log(USAGE);
  const identityFile = path.join(PROFILES, values.profile, "identity.json");
  if (existsSync(identityFile)) throw new Error(`profile "${values.profile}" already exists (${identityFile})`);
  const ca = await readCa(values.ca);
  const pending = await startLink(nodePoster(values.server!, ca), values.code, values["device-name"]!);
  console.log(`Link requested. On the primary device, check that it shows this fingerprint, then approve:\n\n    ${bold(pending.fingerprint)}\n`);
  console.log(dim("Waiting for approval (up to 10 minutes)…"));
  const identity = await finishLink(nodeGetter(values.server!, ca), pending);
  await saveIdentity(identityFile, identity);
  console.log(`Linked as ${bold(identity.username)}'s device ${identity.deviceId} (account ${identity.accountId}).`);
  console.log(`Start chatting with: npm run cli -- chat --profile ${values.profile}`);
}

// ---- chat ------------------------------------------------------------------------------

const TICKS: Record<NonNullable<StoredMessage["status"]>, string> = { pending: "…", sent: "✓", delivered: "✓✓", read: "✓✓ read", failed: "✗ not sent" };

/** Ticks for a sent message; in groups, with the counts from the server's receipt summaries. */
function ticks(message: StoredMessage): string {
  if (!message.recipients || message.status === "pending" || message.status === "failed") return TICKS[message.status ?? "sent"];
  if (message.status === "read") return "✓✓ read by all";
  if (message.status === "delivered") return message.readCount ? `✓✓ read by ${message.readCount}/${message.recipients}` : "✓✓";
  return `✓ ${message.deliveredCount ?? 0}/${message.recipients} have it`;
}

function bytes(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** A file name from someone else, made safe to create in the downloads folder. */
function safeName(name: string): string {
  const cleaned = path.basename(name.replace(/\\/g, "/")).replace(/[^A-Za-z0-9._ ()-]/g, "_").replace(/^\.+/, "_").slice(0, 120);
  return cleaned || "file";
}

/** `name.ext`, or `name (1).ext` … if that's taken. */
function freePath(directory: string, name: string): string {
  const { name: stem, ext } = path.parse(name);
  for (let i = 0; ; i++) {
    const candidate = path.join(directory, i ? `${stem} (${i})${ext}` : name);
    if (!existsSync(candidate)) return candidate;
  }
}

/** `"a path with spaces" caption`, or `path caption`. */
function splitPath(rest: string): [string, string] {
  const text = rest.trim();
  if (text.startsWith('"')) {
    const end = text.indexOf('"', 1);
    if (end > 0) return [text.slice(1, end), text.slice(end + 1).trim()];
  }
  const space = text.indexOf(" ");
  return space < 0 ? [text, ""] : [text.slice(0, space), text.slice(space + 1).trim()];
}

const CONTENT_TYPES: Record<string, string> = {
  ".txt": "text/plain",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mp3": "audio/mpeg",
  ".zip": "application/zip",
};

function time(ms: number): string {
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

async function chat(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      profile: { type: "string" },
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "5222" },
      ca: { type: "string" },
      websocket: { type: "string" },
      server: { type: "string" },
      verbose: { type: "boolean", default: false },
    },
  });
  const profiles = existsSync(PROFILES) ? readdirSync(PROFILES).filter((name) => existsSync(path.join(PROFILES, name, "identity.json"))) : [];
  const profile = values.profile ?? (profiles.length === 1 ? profiles[0] : undefined);
  if (!profile) {
    console.log(profiles.length ? `Choose a profile with --profile: ${profiles.join(", ")}` : "No profiles yet. Register first:\n\n" + USAGE);
    return;
  }
  const directory = path.join(PROFILES, profile);
  const identity = parseIdentity(JSON.parse(await readFile(path.join(directory, "identity.json"), "utf8")) as SerializedIdentity);
  const ca = await readCa(values.ca);
  const transport = values.websocket
    ? webSocketTransport(values.websocket)
    : tlsTransport({ host: values.host!, port: Number(values.port), ca, servername: values.host === "127.0.0.1" ? "localhost" : values.host });

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "> " });
  const print = (line: string) => {
    readline.clearLine(process.stdout, 0);
    readline.cursorTo(process.stdout, 0);
    console.log(line);
    rl.prompt(true);
  };

  // Files go over HTTPS to the media service, never over the chat connection (SPEC.md §5.9).
  const http = nodeHttp({ ca });
  const client = new NcpClient({
    identity,
    transport,
    store: new FileStore(path.join(directory, "state.json")),
    clientName: "ncp-cli",
    media: { http, files: new DirectoryMediaFiles(path.join(directory, "media")), baseUrl: values.server ?? apiBeside(values.websocket, values.host!) },
    log: values.verbose ? (line) => print(dim(line)) : undefined,
  });

  let open: { conversationId: string; peer: bigint | null; name: string } | null = null;
  const nameOf = (account: string | bigint) => (account.toString() === identity.accountId.toString() ? "you" : (client.username(account) ?? `#${account}`));
  const names = (accounts: string[]) => accounts.map(nameOf).join(", ");
  const describe = (event: SystemEvent) => {
    const actor = nameOf(event.actor);
    switch (event.event) {
      case "created":
        return `${actor} created "${event.title}" with ${names(event.accounts)}`;
      case "added":
        return `${actor} added ${names(event.accounts)}`;
      case "removed":
        return `${actor} removed ${names(event.accounts)}`;
      case "left":
        return `${actor} left`;
      case "promoted":
        return event.actor === "0" ? `${names(event.accounts)} became admin` : `${actor} made ${names(event.accounts)} admin`;
      case "demoted":
        return `${actor} removed ${names(event.accounts)} as admin`;
      case "renamed":
        return `${actor} renamed the group to "${event.title}"`;
      case "safety-number-changed":
        return `${actor}'s safety number changed: /safety to compare it, then /accept to keep messaging`;
    }
  };
  const attachmentLabel = (message: StoredMessage) => {
    const file = message.attachment!;
    const state = message.direction === "out" && !file.mediaId ? (message.status === "failed" ? "" : dim(` uploading ${file.uploaded ? Math.floor((file.uploaded / file.ciphertextSize) * 100) : 0}%`)) : file.downloaded ? dim(" saved") : dim(" /files, /save");
    return `📎 ${bold(file.fileName)} ${dim(`(${bytes(file.size)})`)}${message.text ? ` ${message.text}` : ""}${state}`;
  };
  const body = (message: StoredMessage) =>
    message.undecryptable ? yellow(`🔒 couldn't decrypt this message (${message.undecryptable})`) : message.attachment ? attachmentLabel(message) : message.text;
  const render = (message: StoredMessage) =>
    message.direction === "system"
      ? (message.system!.event === "safety-number-changed" ? yellow : dim)(`${time(message.time)} — ${describe(message.system!)}`)
      : message.direction === "out"
        ? `${dim(time(message.time))} ${green("you")}: ${body(message)}  ${dim(ticks(message))}`
        : `${dim(time(message.time))} ${cyan(nameOf(message.senderAccount))}: ${body(message)}`;
  const titleOf = (conversationId: string) => {
    const conversation = client.conversation(conversationId);
    return conversation?.kind === "group" ? `#${conversation.title || "group"}` : nameOf(conversation?.peerAccount ?? "");
  };

  const STATES: Partial<Record<ConnectionState, string>> = {
    connecting: "connecting…",
    active: green("connected"),
    offline: red("offline, reconnecting…"),
    replaced: red("this device connected from somewhere else; stopping"),
    rejected: red("the relay doesn't accept this device's key"),
    revoked: red("this device was removed from the account; stopping"),
  };
  client.on("state", (state) => STATES[state] && print(dim(`[${STATES[state]}]`)));
  client.on("caughtUp", () => print(dim("[up to date]")));
  client.on("message", (message) => {
    if (open?.conversationId === message.conversationId) {
      print(render(message));
      if (message.direction === "in") void client.markRead(message.conversationId);
    } else if (message.direction === "in") {
      const conversation = client.conversation(message.conversationId);
      const where = conversation?.kind === "group" ? `${titleOf(message.conversationId)}` : nameOf(message.senderAccount);
      print(dim(`(new message from ${nameOf(message.senderAccount)}${conversation?.kind === "group" ? ` in ${where}` : ""}: /to ${where.replace(/^#/, "")})`));
    } else if (message.direction === "system" && open?.conversationId !== message.conversationId) {
      print(dim(`(${titleOf(message.conversationId)}: ${describe(message.system!)})`));
    }
  });
  const shown = new Map<string, string>();
  client.on("updated", (message) => {
    if (open?.conversationId !== message.conversationId || message.direction !== "out") return;
    if (message.status !== "delivered" && message.status !== "read" && message.status !== "failed") return;
    const label = ticks(message);
    if (shown.get(message.msgId) === label) return;
    shown.set(message.msgId, label);
    print(dim(`  "${(message.attachment?.fileName ?? message.text).slice(0, 40)}" ${label}${message.error ? ` (${message.error})` : ""}`));
  });
  // Transfer progress, in quarters.
  const reported = new Map<string, number>();
  client.on("transfer", ({ conversationId, msgId, direction, done, total }) => {
    const quarter = total ? Math.floor((done / total) * 4) : 4;
    const key = `${direction}:${msgId}`;
    if ((reported.get(key) ?? -1) >= quarter) return;
    reported.set(key, quarter);
    if (open?.conversationId !== conversationId || quarter === 0) return;
    const name = client.messages(conversationId).find((m) => m.msgId === msgId)?.attachment?.fileName ?? "file";
    print(dim(`  ${direction === "up" ? "uploading" : "downloading"} ${name}: ${quarter * 25}% (${bytes(done)} of ${bytes(total)} encrypted)`));
  });
  client.on("presence", (update) => {
    if (open?.peer !== update.accountId) return;
    print(dim(update.online ? `[${open.name} is online]` : `[${open.name} was last seen ${update.lastSeenMs ? time(update.lastSeenMs) : "never"}]`));
  });
  client.on("typing", (event) => {
    if (open?.conversationId === event.conversationId && event.active) print(dim(`[${nameOf(event.accountId)} is typing…]`));
  });
  client.on("error", (error) => print(red(`error: ${error.message}`)));
  client.on("keyChange", (account) => {
    // In their own chat, the timeline says it. From anywhere else (a group they're in, say), say it here.
    if (open?.peer !== account) print(yellow(`(${nameOf(account)}'s safety number changed: compare it with /safety ${nameOf(account)}, then /accept ${nameOf(account)} to keep sending to them)`));
  });
  client.on("linkRequest", (request) =>
    print(
      yellow(
        `A device called "${request.name}" asks to join this account as device ${request.deviceId}.\n` +
          `  It should show the fingerprint ${bold(request.fingerprint)}. If it does: /approve ${request.requestId.slice(0, 8)}`,
      ),
    ),
  );

  // Typing indicators: at most one every 3 s while keys are being pressed in an open chat.
  let lastTyping = 0;
  readline.emitKeypressEvents(process.stdin);
  process.stdin.on("keypress", () => {
    if (open && Date.now() - lastTyping > 3_000) {
      lastTyping = Date.now();
      client.setTyping(open.conversationId, true);
    }
  });

  async function openChat(name: string): Promise<void> {
    const group = client.conversations().find((c) => c.kind === "group" && c.title.toLowerCase() === name.replace(/^#/, "").toLowerCase());
    if (group) {
      open = { conversationId: group.conversationId, peer: null, name: `#${group.title}` };
      rl.setPrompt(`${open.name}> `);
      print(bold(`— ${open.name} (${group.members.length} members${group.left ? ", you're no longer one" : ""}) —`));
      for (const message of client.messages(open.conversationId).slice(-20)) print(render(message));
      await client.markRead(open.conversationId);
      return;
    }
    let peer: bigint | undefined;
    for (const [account, username] of Object.entries(knownProfiles())) if (username.toLowerCase() === name.toLowerCase()) peer = BigInt(account);
    if (peer === undefined) {
      if (client.state !== "active") return print(red(`unknown user ${name} (connect first to look them up)`));
      peer = (await client.lookup([name])).get(name.toLowerCase());
    }
    if (peer === undefined) return print(red(`no user called ${name}`));
    if (peer === identity.accountId) return print(red("that's you"));
    open = { conversationId: client.conversationId(peer), peer, name: nameOf(peer) };
    rl.setPrompt(`${open.name}> `);
    print(bold(`— chat with ${open.name} —`));
    for (const message of client.messages(open.conversationId).slice(-20)) print(render(message));
    await client.markRead(open.conversationId);
    await client.watchPresence([peer]).catch(() => {});
  }

  async function resolveUsers(list: string): Promise<bigint[]> {
    const wanted = list.split(",").map((name) => name.trim()).filter(Boolean);
    const found = await client.lookup(wanted);
    const missing = wanted.filter((name) => !found.has(name.toLowerCase()));
    if (missing.length) throw new Error(`no user called ${missing.join(", ")}`);
    return wanted.map((name) => found.get(name.toLowerCase())!);
  }

  const inGroup = () => {
    if (!open || open.peer !== null) throw new Error("open a group first: /to <group title>");
    return open.conversationId;
  };

  const knownProfiles = () => Object.fromEntries(client.conversations().map((c) => [c.peerAccount, nameOf(c.peerAccount)]));

  /** The person named, or the open direct chat's. */
  async function personFor(name: string): Promise<bigint> {
    if (name) return (await resolveUsers(name))[0];
    if (open?.peer) return open.peer;
    throw new Error("open a chat with someone first, or name them");
  }

  const commands: Record<string, (rest: string) => Promise<void> | void> = {
    help: () =>
      print(
        [
          "/to <user>      open a chat (anything else you type is sent to it)",
          "/to <group>     open a group by its title",
          "/newgroup <user,user,...> <title>   create a group",
          "/chats          your conversations",
          "In a group: /members, /add <user,...>, /remove <user,...>, /rename <title>, /leave,",
          "            /info (who has read your last message)",
          "/history [n]    the last n messages of the open chat",
          "/send <path> [caption]   send a file (encrypted here, uploaded over HTTPS)",
          "/files          files in the open chat; /save <n> [folder] downloads one",
          "/safety [user]  the safety number to compare with them (in person, or over a call)",
          "/accept [user]  keep messaging after their safety number changed",
          "/devices        this account's devices; on the primary: /link, /approve [id], /revoke <device>",
          "/status         connection details",
          "/quit           leave",
        ].join("\n"),
      ),
    to: (rest) => openChat(rest.trim()),
    chats: () => {
      const list = client.conversations();
      if (!list.length) return print(dim("no conversations yet: /to <user> to start one"));
      for (const entry of list) {
        const unread = entry.unread ? bold(` (${entry.unread} unread)`) : "";
        const label = entry.kind === "group" ? `#${entry.title} ${dim(`(${entry.members.length}${entry.left ? ", left" : ""})`)}` : nameOf(entry.peerAccount);
        const preview = (message: StoredMessage) => (message.direction === "system" ? describe(message.system!) : message.attachment ? `📎 ${message.attachment.fileName}` : message.text.slice(0, 40));
        const last = entry.last ? `${time(entry.last.time)} ${preview(entry.last)}` : "";
        print(`${label}${unread}  ${dim(last)}`);
      }
    },
    newgroup: async (rest) => {
      const [list, ...title] = rest.trim().split(/\s+/);
      if (!list || !title.length) return print(red("usage: /newgroup <user,user,...> <title>"));
      const id = await client.createGroup(title.join(" "), await resolveUsers(list));
      await openChat(client.conversation(id)!.title!);
    },
    members: () => {
      const conversation = client.conversation(inGroup())!;
      for (const member of conversation.members ?? []) print(`${nameOf(member.accountId)}${member.role === "admin" ? dim(" (admin)") : ""}`);
    },
    add: async (rest) => client.addMembers(inGroup(), await resolveUsers(rest)),
    remove: async (rest) => client.removeMembers(inGroup(), await resolveUsers(rest)),
    rename: async (rest) => {
      const id = inGroup();
      await client.renameGroup(id, rest.trim());
      open!.name = `#${rest.trim()}`;
      rl.setPrompt(`${open!.name}> `);
    },
    leave: async () => client.leaveGroup(inGroup()),
    info: async () => {
      const id = inGroup();
      const mine = client.messages(id).filter((m) => m.direction === "out" && m.status !== "pending").at(-1);
      if (!mine) return print(dim("you haven't sent anything here yet"));
      const info = await client.messageInfo(id, mine.msgId);
      print(dim(`"${mine.text.slice(0, 40)}": ${info.members.length}/${info.recipients} have it`));
      for (const member of info.members) {
        print(dim(`  ${nameOf(member.accountId)}: delivered ${time(member.deliveredMs)}${member.readMs ? `, read ${time(member.readMs)}` : ""}`));
      }
    },
    safety: async (rest) => {
      const peer = await personFor(rest.trim());
      const number = await client.safetyNumber(peer);
      if (!number) return print(red(`no key known for ${nameOf(peer)} yet`));
      const groups = number.split(" ");
      print(`Safety number with ${bold(nameOf(peer))}:\n  ${groups.slice(0, 6).join(" ")}\n  ${groups.slice(6).join(" ")}`);
      print(dim("They see the same 60 digits for you. If the numbers match, nobody is in the middle."));
      if (client.keyChanged(peer)) print(yellow(`${nameOf(peer)}'s key changed since you last talked: sending is paused until you /accept`));
    },
    accept: async (rest) => {
      const peer = await personFor(rest.trim());
      if (!client.keyChanged(peer)) return print(dim(`nothing to accept: ${nameOf(peer)}'s key hasn't changed`));
      await client.acceptKeyChange(peer);
      print(dim(`accepted ${nameOf(peer)}'s new key; messages to them will go out again (resend any that failed)`));
    },
    devices: async () => {
      for (const device of await client.ownDevices()) {
        const label = device.verified ? `device ${device.deviceId}  ${dim(device.fingerprint)}` : red(`device ${device.deviceId}  not signed by the primary device: /revoke ${device.deviceId}`);
        print(`${label}${device.primary ? dim(" (primary)") : ""}${device.current ? dim(" (this one)") : ""}`);
      }
      for (const request of client.linkRequests()) print(yellow(`waiting: "${request.name}" as device ${request.deviceId}, fingerprint ${request.fingerprint}: /approve ${request.requestId.slice(0, 8)}`));
    },
    link: async () => {
      const { code, expiresMs } = await client.createLinkCode();
      print(`On the new computer run:\n  npm run cli -- link --code ${bold(code)} --profile <name>\n${dim(`The code works once, until ${time(expiresMs)}.`)}`);
    },
    approve: async (rest) => {
      const requests = client.linkRequests();
      const chosen = rest.trim() ? requests.filter((request) => request.requestId.startsWith(rest.trim())) : requests;
      if (chosen.length !== 1) return print(red(requests.length ? "say which: /approve <id> (see /devices)" : "no device is waiting to be linked"));
      await client.approveLink(chosen[0].requestId);
      print(dim(`device ${chosen[0].deviceId} ("${chosen[0].name}") is now on the account's signed device list`));
    },
    revoke: async (rest) => {
      const deviceId = Number(rest.trim());
      if (!Number.isInteger(deviceId) || deviceId < 2) return print(red("usage: /revoke <device number> (see /devices)"));
      await client.revokeDevice(deviceId);
      print(dim(`device ${deviceId} was removed and disconnected; your groups get new keys`));
    },
    send: async (rest) => {
      if (!open) return print(red("open a chat first: /to <user>"));
      const [file, caption] = splitPath(rest);
      if (!file) return print(red("usage: /send <path> [caption]"));
      if (!existsSync(file)) return print(red(`no such file: ${file}`));
      const source = await fileSource(file);
      const details = { fileName: path.basename(file), contentType: CONTENT_TYPES[path.extname(file).toLowerCase()], caption };
      const target = open.peer !== null ? { peer: open.peer } : { conversationId: open.conversationId };
      await client.sendFile(target, source, details);
    },
    files: () => {
      if (!open) return print(red("open a chat first: /to <user>"));
      const files = client.messages(open.conversationId).filter((m) => m.attachment);
      if (!files.length) return print(dim("no files in this chat yet: /send <path>"));
      files.forEach((message, i) => print(`${i + 1}. ${dim(time(message.time))} ${message.direction === "out" ? green("you") : cyan(nameOf(message.senderAccount))}: ${attachmentLabel(message)}`));
    },
    save: async (rest) => {
      if (!open) return print(red("open a chat first: /to <user>"));
      const [number, folder] = splitPath(rest);
      const message = client.messages(open.conversationId).filter((m) => m.attachment)[Number(number) - 1];
      if (!message?.attachment?.mediaId) return print(red(message ? "that file hasn't finished uploading" : "usage: /save <n> [folder] (numbers from /files)"));
      const target = folder || path.join(directory, "downloads");
      await mkdir(target, { recursive: true });
      const destination = freePath(target, safeName(message.attachment.fileName));
      const sink = fileSink(destination);
      try {
        await client.downloadAttachment(message.conversationId, message.msgId, sink.write);
        await sink.done();
      } catch (error) {
        await sink.abort();
        throw error;
      }
      print(green(`saved ${destination}`) + dim(" (the blob's digest matched, and every segment decrypted)"));
    },
    history: (rest) => {
      if (!open) return print(red("open a chat first: /to <user>"));
      for (const message of client.messages(open.conversationId).slice(-(Number(rest) || 50))) print(render(message));
    },
    status: async () => {
      print(
        dim(
          `${identity.username} (account ${identity.accountId}, device ${identity.deviceId}) — ${client.state} via ${values.websocket ? `WebSocket ${values.websocket}` : `TLS ${values.host}:${values.port}`}; ` +
            `inbox processed up to seq ${client.highWaterSeq}; ${client.outboxSize} waiting to send, ${client.uploadsPending} file(s) uploading`,
        ),
      );
      if (client.state !== "active") return;
      const link = client.connectionInfo;
      const trips: number[] = [];
      for (let i = 0; i < 5; i++) trips.push(await client.ping());
      const average = trips.reduce((sum, trip) => sum + trip, 0) / trips.length;
      print(
        dim(
          `connected to relay ${link.serverId} since ${time(link.activeSince)}; PING after ${link.heartbeatMs / 1000} s of silence, ${link.deliveryWindow} deliveries in flight, frames up to ${link.maxFrameBytes} bytes; ` +
            `round trip ${Math.min(...trips).toFixed(1)} ms at best, ${average.toFixed(1)} ms on average (${trips.length} PINGs)`,
        ),
      );
    },
    quit: async () => {
      await client.stop();
      http.close();
      rl.close();
      process.exit(0);
    },
  };

  rl.on("line", (line) => {
    const text = line.trim();
    if (!text) return rl.prompt();
    if (text.startsWith("/")) {
      const [name, ...rest] = text.slice(1).split(" ");
      const command = commands[name];
      if (!command) return print(red(`unknown command /${name}; /help lists them`));
      return void Promise.resolve(command(rest.join(" "))).catch((error: Error) => print(red(error.message)));
    }
    if (!open) return print(red("open a chat first: /to <user>"));
    if (text.length > 4_000) return print(red("that's too long (4,000 characters at most)"));
    // A new direct chat has no local conversation until its first message, so send to the person.
    const sending = open.peer !== null ? client.sendText(open.peer, text) : client.sendToConversation(open.conversationId, text);
    sending.catch((error: Error) => print(red(error.message)));
    rl.prompt();
  });
  rl.on("SIGINT", () => void commands.quit(""));

  print(dim(`${identity.username}, device ${identity.deviceId}. /help for commands.`));
  await client.start();
  rl.prompt();
}

// ---- main ------------------------------------------------------------------------------

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === "register") await register(rest);
  else if (command === "link") await link(rest);
  else if (command === "recover") await recover(rest);
  else if (command === "chat") await chat(rest);
  else console.log(USAGE);
} catch (error) {
  console.error(red((error as Error).message));
  process.exit(1);
}
