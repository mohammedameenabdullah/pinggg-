import type { LinkRequestState, NcpClient } from "@network-chat/client";
import { useState } from "react";
import { Button, Dialog, Eyebrow, FormMessage, Icon, Notice } from "../design-system";
import { explain } from "../lib/errors";

/**
 * Primary device: a new device redeemed a link code and wants to join the
 * account. Approving signs a new device list that includes it (SPEC.md §5.8),
 * so the fingerprint check is what stops someone who got hold of the code.
 */
export function LinkRequestDialog({ client, request, onClose }: { client: NcpClient; request: LinkRequestState & { fingerprint: string }; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function approve() {
    setBusy(true);
    setError("");
    try {
      await client.approveLink(request.requestId);
      onClose();
    } catch (failure) {
      setError(explain(failure, "This request has expired. Get a new link code and try again."));
      setBusy(false);
    }
  }

  return (
    <Dialog onClose={onClose} labelledBy="link-title">
      <div className="flex items-start justify-between gap-4">
        <div>
          <Eyebrow>New device</Eyebrow>
          <h2 id="link-title" className="mt-1 text-2xl font-black tracking-tight">Link “{request.name}”?</h2>
        </div>
        <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close"><Icon name="close" className="h-4 w-4" /></Button>
      </div>
      <p className="mt-4 text-sm leading-6 text-fg-muted">It will be able to read and send messages as you. Approve only if the new device shows this same code:</p>
      <div className="mt-4 rounded-card border border-line bg-surface-muted p-4 text-center font-mono text-2xl tracking-[0.2em]">{request.fingerprint}</div>
      <div className="mt-4">
        <Notice tone="danger"><p className="text-xs leading-5">If you didn't just start linking a device, or the codes are different, don't approve: someone else may be trying to get into your account.</p></Notice>
      </div>
      <FormMessage tone="danger" className="mt-3">{error}</FormMessage>
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="secondary" onClick={onClose}>Not now</Button>
        <Button onClick={approve} disabled={busy}>{busy ? "Approving…" : "Codes match, approve"}</Button>
      </div>
    </Dialog>
  );
}
