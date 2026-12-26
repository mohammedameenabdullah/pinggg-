import type { ConnectionState, NcpClient, PresenceUpdate } from "@network-chat/client";
import { useMemo, useState } from "react";
import { Avatar, Button, CountBadge, cx, Icon, MessageStatus, SearchInput, StatusDot, ThemeToggle, type Tone } from "../design-system";
import { formatListTime } from "../lib/format";
import { nameOf, previewOf, statusOf, statusTitle } from "../lib/messages";
import { Wordmark } from "./Brand";

type Listed = ReturnType<NcpClient["conversations"]>[number];

const CONNECTION: Record<ConnectionState, { tone: Tone; label: string }> = {
  idle: { tone: "neutral", label: "Connecting…" },
  connecting: { tone: "neutral", label: "Connecting…" },
  authenticating: { tone: "neutral", label: "Connecting…" },
  active: { tone: "success", label: "Connected" },
  offline: { tone: "danger", label: "Offline. Reconnecting…" },
  stopped: { tone: "neutral", label: "Offline" },
  replaced: { tone: "danger", label: "Open somewhere else" },
  rejected: { tone: "danger", label: "Signed out" },
  revoked: { tone: "danger", label: "Signed out" },
};

export function titleOf(client: NcpClient, chat: { kind: "direct" | "group"; title: string; peerAccount: string }): string {
  return chat.kind === "group" ? chat.title || "Group" : nameOf(client, chat.peerAccount);
}

interface ChatListProps {
  client: NcpClient;
  version: number;
  conversations: Listed[];
  selected: string | null;
  presence: Map<string, PresenceUpdate>;
  typing: Map<string, Map<string, number>>;
  pageVisible: boolean;
  onSelect: (conversationId: string) => void;
  onNewChat: () => void;
  onOpenAccount: () => void;
}

/** Left pane: who you are, the connection, and every chat by latest activity. */
export function ChatList({ client, conversations, selected, presence, typing, pageVisible, onSelect, onNewChat, onOpenAccount }: ChatListProps) {
  const [query, setQuery] = useState("");
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return needle ? conversations.filter((chat) => titleOf(client, chat).toLowerCase().includes(needle)) : conversations;
  }, [client, conversations, query]);
  const status = CONNECTION[client.state];
  const me = client.identity;

  return (
    <>
      <header className="flex h-16 shrink-0 items-center gap-3 px-4">
        <button type="button" onClick={onOpenAccount} aria-label="Your account" title={`${me.username}: account and devices`} className="rounded-full focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-fg/15">
          <Avatar name={me.username} size="sm" active />
        </button>
        <div className="min-w-0 flex-1">
          <h1><Wordmark className="h-6" /></h1>
          <p className="mt-0.5 flex items-center gap-1.5 text-[11px] text-fg-subtle" role="status">
            <StatusDot tone={status.tone} />
            {status.label}
          </p>
        </div>
        <ThemeToggle variant="ghost" />
        <Button variant="ghost" size="icon-sm" onClick={onNewChat} aria-label="New chat" title="New chat or group">
          <Icon name="plus" className="h-5 w-5" />
        </Button>
      </header>

      <div className="shrink-0 px-3 pb-2">
        <SearchInput value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search chats" aria-label="Search chats" />
      </div>

      <nav aria-label="Chats" className="scrollbar-thin min-h-0 flex-1 overflow-y-auto px-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
        {visible.map((chat) => {
          const last = chat.last;
          const unread = chat.conversationId === selected && pageVisible ? 0 : chat.unread;
          const title = titleOf(client, chat);
          const someoneTyping = (typing.get(chat.conversationId)?.size ?? 0) > 0;
          return (
            <button
              key={chat.conversationId}
              type="button"
              onClick={() => onSelect(chat.conversationId)}
              aria-current={selected === chat.conversationId ? "true" : undefined}
              className={cx("flex w-full items-center gap-3 rounded-card px-3 py-2.5 text-left transition-colors", selected === chat.conversationId ? "bg-surface-strong" : "hover:bg-surface-muted")}
            >
              <Avatar name={title} size="lg" online={chat.kind === "direct" && presence.get(chat.peerAccount)?.online} />
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline justify-between gap-3">
                  <span className="flex min-w-0 items-center gap-1.5 truncate font-semibold">
                    {chat.kind === "group" && <Icon name="users" className="h-3.5 w-3.5 shrink-0 text-fg-subtle" />}
                    <span className="truncate">{title}</span>
                  </span>
                  {last && <time className={cx("shrink-0 text-[11px]", unread ? "font-bold text-fg" : "text-fg-subtle")}>{formatListTime(last.time)}</time>}
                </span>
                <span className="mt-0.5 flex items-center gap-2">
                  <span className={cx("min-w-0 flex-1 truncate text-sm", unread ? "font-semibold text-fg" : "text-fg-muted")}>
                    {someoneTyping ? (
                      <span className="italic">typing…</span>
                    ) : !last ? (
                      <span className="text-fg-subtle">No messages yet</span>
                    ) : (
                      <>
                        {last.direction === "out" && <MessageStatus status={statusOf(last)} title={statusTitle(last)} className="mr-1 align-[-3px]" />}
                        {chat.kind === "group" && last.direction === "in" && <span className="text-fg-subtle">{nameOf(client, last.senderAccount)}: </span>}
                        <span className={last.undecryptable ? "italic text-fg-subtle" : undefined}>{previewOf(client, last)}</span>
                      </>
                    )}
                  </span>
                  <CountBadge count={unread} label={`${unread} unread`} />
                </span>
              </span>
            </button>
          );
        })}
        {conversations.length === 0 && (
          <div className="px-4 py-8 text-center text-sm leading-6 text-fg-subtle">
            <p>No chats yet.</p>
            <Button variant="secondary" size="sm" onClick={onNewChat} className="mt-3">
              <Icon name="plus" className="h-4 w-4" /> Start a chat
            </Button>
          </div>
        )}
        {conversations.length > 0 && visible.length === 0 && <p className="px-3 py-6 text-center text-sm text-fg-subtle">No chats match “{query}”.</p>}
      </nav>
    </>
  );
}
