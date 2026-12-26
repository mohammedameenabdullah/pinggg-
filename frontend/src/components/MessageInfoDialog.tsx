import type { NcpClient } from "@network-chat/client";
import { useEffect, useState } from "react";
import { Button, Dialog, Eyebrow, Icon, MessageStatus } from "../design-system";
import { explain } from "../lib/errors";
import { formatMoment } from "../lib/format";
import { nameOf } from "../lib/messages";

type Info = Awaited<ReturnType<NcpClient["messageInfo"]>>;

/**
 * Who has a group message, and who has read it. The relay aggregates receipts
 * into counts (SPEC.md §5.6); this asks for the per-member detail (RECEIPTS_GET)
 * only when someone opens it.
 */
export function MessageInfoDialog({ client, conversationId, msgId, onClose }: { client: NcpClient; conversationId: string; msgId: string; onClose: () => void }) {
  const [info, setInfo] = useState<Info | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    client.messageInfo(conversationId, msgId).then(setInfo, (failure) => setError(explain(failure)));
  }, [client, conversationId, msgId]);

  const message = client.messages(conversationId).find((m) => m.msgId === msgId);
  return (
    <Dialog onClose={onClose} labelledBy="info-title">
      <div className="flex items-start justify-between gap-4">
        <div>
          <Eyebrow>Delivery</Eyebrow>
          <h2 id="info-title" className="mt-1 text-2xl font-black tracking-tight">Message info</h2>
        </div>
        <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close"><Icon name="close" className="h-4 w-4" /></Button>
      </div>
      {message && <p className="mt-4 truncate rounded-card bg-surface-muted px-3 py-2 text-sm">{message.attachment ? `📎 ${message.attachment.fileName}` : message.text}</p>}
      {error && <p className="mt-4 text-sm text-danger">{error}</p>}
      {!info && !error && <p className="mt-4 text-sm text-fg-subtle">Loading…</p>}
      {info && (
        <ul className="mt-4 divide-y divide-line">
          {info.members.map((member) => (
            <li key={member.accountId.toString()} className="flex items-center justify-between gap-3 py-2 text-sm">
              <span className="font-semibold">{nameOf(client, member.accountId)}</span>
              <span className="flex items-center gap-1.5 text-xs text-fg-muted">
                <MessageStatus status={member.readMs ? "read" : member.deliveredMs ? "delivered" : "sent"} />
                {member.readMs ? `Read ${formatMoment(member.readMs)}` : member.deliveredMs ? `Delivered ${formatMoment(member.deliveredMs)}` : "Not yet delivered"}
              </span>
            </li>
          ))}
          {info.members.length === 0 && <li className="py-2 text-sm text-fg-subtle">No other members.</li>}
        </ul>
      )}
    </Dialog>
  );
}
