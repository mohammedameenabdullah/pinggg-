import type { NcpClient, PresenceUpdate, StoredMessage } from "@network-chat/client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Avatar, Button, FormMessage, Icon, Notice } from "../design-system";
import { explain } from "../lib/errors";
import { dayKey, formatDayLabel } from "../lib/format";
import { nameOf, presenceLabel } from "../lib/messages";
import { LogoMark, Wordmark } from "./Brand";
import type { Transfer } from "./ChatApp";
import { titleOf } from "./ChatList";
import { GroupInfoDialog } from "./GroupInfoDialog";
import { MessageBubble, SystemLine } from "./MessageBubble";
import { MessageComposer } from "./MessageComposer";
import { MessageInfoDialog } from "./MessageInfoDialog";
import { SafetyNumberDialog } from "./SafetyNumberDialog";

/** Right pane before any chat is open (wide screens only). */
export function EmptyConversation({ onNewChat }: { onNewChat: () => void }) {
  return (
    <div className="grid flex-1 place-items-center content-center bg-wallpaper px-8 text-center">
      <LogoMark className="h-20 w-20" />
      <h2 className="mt-6"><Wordmark className="h-10" /></h2>
      <p className="mt-4 max-w-sm leading-6 text-fg-muted">Pick a chat on the left, or start a new one.</p>
      <Button variant="secondary" size="sm" onClick={onNewChat} className="mt-5"><Icon name="plus" className="h-4 w-4" /> New chat</Button>
      <p className="mt-6 flex items-center gap-1.5 text-xs text-fg-subtle"><Icon name="lock" className="h-3.5 w-3.5" />Messages and files are end-to-end encrypted.</p>
    </div>
  );
}

type TimelineItem = { kind: "day"; key: string; label: string } | { kind: "message"; key: string; message: StoredMessage; groupStart: boolean };

/** Day dividers, and where each run of messages from one sender begins. */
function timeline(messages: StoredMessage[]): TimelineItem[] {
  const items: TimelineItem[] = [];
  let previousDay: string | null = null;
  let previousSender: string | null = null;
  for (const message of messages) {
    const day = dayKey(message.time);
    if (day !== previousDay) {
      items.push({ kind: "day", key: `day-${day}`, label: formatDayLabel(message.time) });
      previousSender = null;
    }
    const sender = message.direction === "system" ? null : `${message.direction}:${message.senderAccount}`;
    items.push({ kind: "message", key: message.msgId, message, groupStart: sender !== previousSender });
    previousDay = day;
    previousSender = sender;
  }
  return items;
}

interface ConversationProps {
  client: NcpClient;
  version: number;
  conversationId: string;
  /** Direct chats: the other account. */
  peer: bigint | null;
  presence?: PresenceUpdate;
  typing: string[];
  transfers: Map<string, Transfer>;
  previews: Map<string, string>;
  onBack: () => void;
  onSendFile: (file: File, caption: string) => Promise<void>;
  onFetchFile: (message: StoredMessage) => Promise<string>;
}

export function Conversation({ client, conversationId, peer, presence, typing, transfers, previews, onBack, onSendFile, onFetchFile }: ConversationProps) {
  const list = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  const [error, setError] = useState("");
  const [dialog, setDialog] = useState<"group" | { safety: bigint } | { info: string } | null>(null);
  const conversation = client.conversation(conversationId);
  const group = conversation?.kind === "group";
  const messages = client.messages(conversationId);
  const title = group ? titleOf(client, { kind: "group", title: conversation.title ?? "", peerAccount: "" }) : nameOf(client, peer ?? 0n);
  const left = group && conversation.left;
  // Whose new key is waiting to be accepted: until then, nothing is sent here (SPEC.md §5.7).
  const people = peer !== null ? [peer] : left ? [] : (conversation?.members ?? []).map((member) => BigInt(member.accountId));
  const changed = people.filter((account) => client.keyChanged(account));
  const last = messages.at(-1);

  // Stay pinned to the newest message, unless the user scrolled up to read.
  const pin = () => {
    if (list.current && atBottom.current) list.current.scrollTop = list.current.scrollHeight;
  };
  useLayoutEffect(pin, [messages.length, last?.status, last?.attachment?.mediaId]);
  // Heights also change without a render: a photo takes up room only once it's decoded, and a
  // warning or a phone's keyboard makes the list itself shorter.
  useEffect(() => {
    const observer = new ResizeObserver(pin);
    observer.observe(list.current!);
    observer.observe(content.current!);
    return () => observer.disconnect();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => setError(""), [conversationId]);

  const typingNames = typing.filter((account) => account !== client.identity.accountId.toString()).map((account) => nameOf(client, account));
  const subtitle = typingNames.length
    ? group
      ? `${typingNames.join(", ")} ${typingNames.length > 1 ? "are" : "is"} typing…`
      : "typing…"
    : group
      ? left
        ? "You're no longer a member"
        : `${conversation.members?.length ?? 0} members`
      : presenceLabel(presence) || "End-to-end encrypted";

  const openDetails = () => setDialog(peer !== null ? { safety: peer } : "group");

  async function send(text: string): Promise<boolean> {
    setError("");
    try {
      if (peer !== null) await client.sendText(peer, text);
      else await client.sendToConversation(conversationId, text);
      atBottom.current = true;
      return true;
    } catch (failure) {
      setError(explain(failure));
      return false;
    }
  }

  async function sendFile(file: File, caption: string): Promise<boolean> {
    setError("");
    try {
      await onSendFile(file, caption);
      atBottom.current = true;
      return true;
    } catch (failure) {
      setError(explain(failure));
      return false;
    }
  }

  return (
    <>
      <header className="flex h-16 shrink-0 items-center gap-3 border-b border-line bg-surface px-2 sm:px-4">
        <Button variant="ghost" size="icon-sm" onClick={onBack} aria-label="Back to chats" className="md:hidden">
          <Icon name="back" />
        </Button>
        <button type="button" onClick={openDetails} className="flex min-w-0 flex-1 items-center gap-3 text-left">
          <Avatar name={title} online={!group && presence?.online} />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-bold leading-tight">{title}</span>
            <span className="block truncate text-xs text-fg-subtle">{subtitle}</span>
          </span>
        </button>
        <Button variant="ghost" size="icon-sm" onClick={openDetails} aria-label={group ? "Group info" : "Safety number"} title={group ? "Group info" : "Safety number"}>
          <Icon name={group ? "info" : "lock"} className="h-4 w-4" />
        </Button>
      </header>

      {changed.length > 0 && (
        <div className="max-h-[45%] shrink-0 space-y-2 overflow-y-auto border-b border-line bg-surface p-3">
          {changed.map((account) => {
            const name = nameOf(client, account);
            return (
              <Notice key={account.toString()} tone="danger">
                <p><strong>{name}'s safety number changed.</strong> They may be using a new device, or someone else may be using their account. Messages are paused until you check the new number with {name} and accept it.</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  <Button variant="secondary" size="sm" onClick={() => setDialog({ safety: account })}>Compare safety number</Button>
                  <Button variant="danger" size="sm" onClick={() => void client.acceptKeyChange(account)}>Accept new number</Button>
                </div>
              </Notice>
            );
          })}
        </div>
      )}

      <div
        ref={list}
        onScroll={(event) => {
          const element = event.currentTarget;
          atBottom.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
        }}
        className="scrollbar-thin min-h-0 flex-1 overflow-y-auto bg-wallpaper px-3 pb-4 sm:px-[6%]"
      >
        <div ref={content}>
          <p className="mx-auto mt-4 flex max-w-sm items-start justify-center gap-1.5 rounded-card border border-line bg-surface px-3 py-2 text-center text-[11px] leading-4 text-fg-muted">
            <Icon name="lock" className="mt-px h-3 w-3 shrink-0" />
            Messages and files are end-to-end encrypted. Only people in this chat can read them.
          </p>
          {messages.length === 0 ? (
            <p className="pt-6 text-center text-sm text-fg-subtle">
              {conversation && client.identity.deviceId !== 1 ? "Messages from before you added this device aren't shown here." : "No messages yet. Say hello."}
            </p>
          ) : (
            timeline(messages).map((item) =>
              item.kind === "day" ? (
                <div key={item.key} className="sticky top-0 z-10 flex justify-center pb-1 pt-3">
                  <span className="rounded-full border border-line bg-surface px-3 py-1 text-[11px] font-semibold text-fg-muted">{item.label}</span>
                </div>
              ) : item.message.direction === "system" ? (
                <SystemLine key={item.key} client={client} message={item.message} />
              ) : (
                <MessageBubble
                  key={item.key}
                  client={client}
                  message={item.message}
                  group={group}
                  groupStart={item.groupStart}
                  transfer={transfers.get(item.message.msgId)}
                  preview={previews.get(item.message.msgId)}
                  onFetchFile={onFetchFile}
                  onInfo={group && item.message.direction === "out" ? (message) => setDialog({ info: message.msgId }) : undefined}
                />
              ),
            )
          )}
        </div>
      </div>

      {error && <FormMessage tone="danger" size="xs" className="shrink-0 border-t border-line bg-surface px-4 pt-2">{error}</FormMessage>}
      <MessageComposer
        onSend={send}
        onSendFile={sendFile}
        onTyping={(active) => client.setTyping(conversationId, active)}
        disabled={changed.length > 0 || left}
        disabledReason={left ? "You're not in this group" : "Accept the new number first"}
      />

      {dialog === "group" && group && <GroupInfoDialog client={client} conversationId={conversationId} onClose={() => setDialog(null)} />}
      {dialog && typeof dialog === "object" && "safety" in dialog && <SafetyNumberDialog client={client} peer={dialog.safety} name={nameOf(client, dialog.safety)} onClose={() => setDialog(null)} />}
      {dialog && typeof dialog === "object" && "info" in dialog && <MessageInfoDialog client={client} conversationId={conversationId} msgId={dialog.info} onClose={() => setDialog(null)} />}
    </>
  );
}
