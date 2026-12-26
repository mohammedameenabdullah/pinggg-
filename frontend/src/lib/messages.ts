import type { NcpClient, StoredMessage, SystemEvent } from "@network-chat/client";
import type { DeliveryStatus } from "../design-system/components/MessageStatus";
import { APP_NAME } from "../components/Brand";
import { formatMoment } from "./format";

/** A name for an account: its username, once known. */
export function nameOf(client: NcpClient, accountId: string | bigint): string {
  const id = accountId.toString();
  if (id === client.identity.accountId.toString()) return "You";
  return client.username(id) ?? "Someone";
}

/** "bob, carol and you". This account is "you", or "You" when the list starts the sentence. */
function names(client: NcpClient, accounts: string[], startsSentence = false): string {
  const me = client.identity.accountId.toString();
  const list = accounts.map((account, index) => (account === me && !(startsSentence && index === 0) ? "you" : nameOf(client, account)));
  return list.length <= 1 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;
}

/** One line for a membership or safety number change in the timeline. An actor of "0" is the server. */
export function describeEvent(client: NcpClient, event: SystemEvent): string {
  const actor = event.actor === "0" ? APP_NAME : nameOf(client, event.actor);
  switch (event.event) {
    case "created":
      return `${actor} created "${event.title}"${event.accounts.length ? ` with ${names(client, event.accounts)}` : ""}`;
    case "added":
      return `${actor} added ${names(client, event.accounts)}`;
    case "removed":
      return `${actor} removed ${names(client, event.accounts)}`;
    case "left":
      return `${actor} left`;
    case "promoted":
      return event.actor === "0" ? `${names(client, event.accounts, true)} became an admin` : `${actor} made ${names(client, event.accounts)} an admin`;
    case "demoted":
      return `${actor} removed ${names(client, event.accounts)} as admin`;
    case "renamed":
      return `${actor} renamed the group to "${event.title}"`;
    case "safety-number-changed":
      return `${actor}'s safety number changed`;
  }
}

/** The chat list's one-line preview of a message. */
export function previewOf(client: NcpClient, message: StoredMessage): string {
  if (message.direction === "system" && message.system) return describeEvent(client, message.system);
  if (message.undecryptable) return "This message couldn't be opened";
  if (message.attachment) return `📎 ${message.attachment.fileName}${message.text ? ` · ${message.text}` : ""}`;
  return message.text;
}

export function statusOf(message: StoredMessage): DeliveryStatus {
  return message.status ?? "pending";
}

/** Hover text for a sent message's ticks. */
export function statusTitle(message: StoredMessage): string {
  if (message.status === "failed") return "Not sent";
  if (message.recipients !== undefined && message.recipients > 0) {
    return `Delivered to ${message.deliveredCount ?? 0} of ${message.recipients} · read by ${message.readCount ?? 0}`;
  }
  return { pending: "Waiting to send", sent: "Sent", delivered: "Delivered", read: "Read", failed: "Not sent" }[message.status ?? "pending"];
}

/** "online", "last seen today at 7:58 PM". */
export function presenceLabel(presence: { online: boolean; lastSeenMs: number } | undefined): string {
  if (!presence) return "";
  if (presence.online) return "online";
  return presence.lastSeenMs ? `last seen ${formatMoment(presence.lastSeenMs)}` : "offline";
}
