import type { LinkRequestState, NcpClient, PresenceUpdate, StoredMessage } from "@network-chat/client";
import { blobSource } from "@network-chat/client/browser";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { cx } from "../design-system";
import { useBack } from "../lib/useBack";
import { usePageVisible } from "../lib/usePageVisible";
import { AccountDialog } from "./AccountDialog";
import { APP_NAME } from "./Brand";
import { ChatList } from "./ChatList";
import { Conversation, EmptyConversation } from "./Conversation";
import { LinkRequestDialog } from "./LinkRequestDialog";
import { NewChatDialog } from "./NewChatDialog";

export interface Transfer {
  direction: "up" | "down";
  done: number;
  total: number;
}

/** Re-renders whenever the client's state changes. Events are batched, so a burst of deliveries costs one render. */
function useClientVersion(client: NcpClient): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const bump = () => {
      timer ??= setTimeout(() => {
        timer = null;
        setVersion((value) => value + 1);
      }, 16);
    };
    const events = ["state", "message", "updated", "caughtUp", "profiles", "conversation", "keyChange"] as const;
    const offs = events.map((event) => client.on(event, bump));
    return () => {
      offs.forEach((off) => off());
      if (timer) clearTimeout(timer);
    };
  }, [client]);
  return version;
}

export function ChatApp({ client, onForget, onRestore }: { client: NcpClient; onForget: () => void; onRestore: () => void }) {
  const version = useClientVersion(client);
  const pageVisible = usePageVisible();
  const [selected, setSelected] = useState<string | null>(null);
  // Direct chats opened before their first message: conversation id → the other account.
  const [drafts, setDrafts] = useState<Map<string, bigint>>(new Map());
  const [presence, setPresence] = useState<Map<string, PresenceUpdate>>(new Map());
  const [typing, setTyping] = useState<Map<string, Map<string, number>>>(new Map());
  const [transfers, setTransfers] = useState<Map<string, Transfer>>(new Map());
  const [previews, setPreviews] = useState<Map<string, string>>(new Map());
  const [linkRequest, setLinkRequest] = useState<(LinkRequestState & { fingerprint: string }) | null>(null);
  const [dialog, setDialog] = useState<"account" | "new-chat" | null>(null);
  const previewsRef = useRef(previews);
  previewsRef.current = previews;
  const fetching = useRef(new Map<string, Promise<string>>());

  const conversations = useMemo(() => client.conversations(), [client, version]);

  // Presence for everyone in a direct chat (the relay only reports people we share a conversation with).
  const peers = useMemo(() => {
    const ids = new Set(conversations.filter((c) => c.kind === "direct").map((c) => c.peerAccount));
    for (const peer of drafts.values()) ids.add(peer.toString());
    return [...ids].sort();
  }, [conversations, drafts]);
  const peersKey = peers.join(",");
  useEffect(() => {
    void client.watchPresence(peers.map(BigInt)).catch(() => {});
  }, [client, peersKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const offs = [
      client.on("presence", (update) => setPresence((map) => new Map(map).set(update.accountId.toString(), update))),
      client.on("typing", ({ conversationId, accountId, active }) =>
        setTyping((map) => {
          const next = new Map(map);
          const people = new Map(next.get(conversationId));
          if (active) people.set(accountId.toString(), Date.now() + 6_000);
          else people.delete(accountId.toString());
          next.set(conversationId, people);
          return next;
        }),
      ),
      client.on("transfer", ({ msgId, direction, done, total }) => setTransfers((map) => new Map(map).set(msgId, { direction, done, total }))),
      client.on("linkRequest", (request) => setLinkRequest(request)),
    ];
    // Typing indicators expire on their own if the "stopped" notice is lost.
    const prune = setInterval(() => {
      setTyping((map) => {
        let changed = false;
        const next = new Map<string, Map<string, number>>();
        for (const [conversation, people] of map) {
          const live = new Map([...people].filter(([, until]) => until > Date.now()));
          if (live.size !== people.size) changed = true;
          next.set(conversation, live);
        }
        return changed ? next : map;
      });
    }, 1_000);
    return () => {
      offs.forEach((off) => off());
      clearInterval(prune);
      for (const url of previewsRef.current.values()) URL.revokeObjectURL(url);
    };
  }, [client]);

  // Reading: the open chat is read while the tab is in front.
  useEffect(() => {
    if (selected && pageVisible && client.messages(selected).some((m) => m.direction === "in" && !m.read)) void client.markRead(selected);
  }, [client, selected, pageVisible, version]);

  const unread = conversations.reduce((total, c) => total + (c.conversationId === selected && pageVisible ? 0 : c.unread), 0);
  useEffect(() => {
    document.title = unread ? `(${unread}) ${APP_NAME}` : APP_NAME;
    return () => void (document.title = APP_NAME);
  }, [unread]);

  useBack(() => setSelected(null), selected !== null);
  const open = useCallback((conversationId: string | null) => setSelected(conversationId), []);

  function openDirect(peer: bigint) {
    const id = client.conversationId(peer);
    if (!client.conversation(id)) setDrafts((map) => new Map(map).set(id, peer));
    setSelected(id);
  }

  /** Downloads, checks, and decrypts a file; returns an object URL for it (kept for image previews). */
  const fetchFile = useCallback(
    (message: StoredMessage): Promise<string> => {
      const known = previewsRef.current.get(message.msgId);
      if (known) return Promise.resolve(known);
      // A preview and a click (or React's development double-render) share one download.
      let pending = fetching.current.get(message.msgId);
      if (!pending) {
        pending = (async () => {
          const parts: Uint8Array[] = [];
          await client.downloadAttachment(message.conversationId, message.msgId, async (chunk) => void parts.push(chunk.slice()));
          const url = URL.createObjectURL(new Blob(parts as BlobPart[], { type: message.attachment?.contentType || "application/octet-stream" }));
          previewsRef.current = new Map(previewsRef.current).set(message.msgId, url);
          setPreviews((map) => new Map(map).set(message.msgId, url));
          return url;
        })().finally(() => fetching.current.delete(message.msgId));
        fetching.current.set(message.msgId, pending);
      }
      return pending;
    },
    [client],
  );

  async function sendFile(conversationId: string, peer: bigint | null, file: File, caption: string) {
    const target = peer !== null ? { peer } : { conversationId };
    const message = await client.sendFile(target, blobSource(file), { fileName: file.name, contentType: file.type || undefined, caption });
    if (file.type.startsWith("image/")) setPreviews((map) => new Map(map).set(message.msgId, URL.createObjectURL(file)));
  }

  const conversation = selected ? client.conversation(selected) : undefined;
  const peer = selected ? (conversation?.kind === "direct" ? BigInt(conversation.peerAccount) : conversation ? null : (drafts.get(selected) ?? null)) : null;

  return (
    <div className="flex h-dvh overflow-hidden bg-surface pt-[env(safe-area-inset-top)]">
      <aside className={cx("min-h-0 w-full flex-col bg-surface md:flex md:w-[360px] md:shrink-0 md:border-r md:border-line lg:w-[400px]", selected ? "hidden" : "flex")}>
        <ChatList
          client={client}
          version={version}
          conversations={conversations}
          selected={selected}
          presence={presence}
          typing={typing}
          pageVisible={pageVisible}
          onSelect={open}
          onNewChat={() => setDialog("new-chat")}
          onOpenAccount={() => setDialog("account")}
        />
      </aside>

      <main className={cx("min-h-0 min-w-0 flex-1 flex-col", selected ? "flex" : "hidden md:flex")}>
        {selected && (conversation || peer !== null) ? (
          <Conversation
            key={selected}
            client={client}
            version={version}
            conversationId={selected}
            peer={peer}
            presence={peer !== null ? presence.get(peer.toString()) : undefined}
            typing={[...(typing.get(selected)?.keys() ?? [])]}
            transfers={transfers}
            previews={previews}
            onBack={() => setSelected(null)}
            onSendFile={(file, caption) => sendFile(selected, peer, file, caption)}
            onFetchFile={fetchFile}
          />
        ) : (
          <EmptyConversation onNewChat={() => setDialog("new-chat")} />
        )}
      </main>

      {dialog === "new-chat" && (
        <NewChatDialog
          client={client}
          onClose={() => setDialog(null)}
          onDirect={(account) => {
            setDialog(null);
            openDirect(account);
          }}
          onGroup={(conversationId) => {
            setDialog(null);
            setSelected(conversationId);
          }}
        />
      )}
      {dialog === "account" && <AccountDialog client={client} onClose={() => setDialog(null)} onForget={onForget} onRestore={onRestore} />}
      {linkRequest && <LinkRequestDialog client={client} request={linkRequest} onClose={() => setLinkRequest(null)} />}
    </div>
  );
}
