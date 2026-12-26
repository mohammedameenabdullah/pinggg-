import type { NcpClient } from "@network-chat/client";
import { useEffect, useState } from "react";
import { Button, Dialog, Eyebrow, Icon } from "../design-system";

/**
 * The 60-digit safety number for this chat, computed from both accounts' keys
 * (SPEC.md §5.7). If it matches what the other person sees, nobody is in the
 * middle; the relay can't fake it without one of the keys.
 */
export function SafetyNumberDialog({ client, peer, name, onClose }: { client: NcpClient; peer: bigint; name: string; onClose: () => void }) {
  const [digits, setDigits] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    let current = true;
    client
      .safetyNumber(peer)
      .then((value) => current && setDigits(value))
      .catch(() => current && setDigits(null));
    return () => {
      current = false;
    };
  }, [client, peer]);

  const groups = digits ? digits.replace(/\s+/g, "").match(/\d{5}/g) ?? [] : [];
  return (
    <Dialog onClose={onClose} labelledBy="safety-title">
      <div className="flex items-start justify-between gap-4">
        <div>
          <Eyebrow>End-to-end encrypted</Eyebrow>
          <h2 id="safety-title" className="mt-1 text-2xl font-black tracking-tight">Safety number</h2>
        </div>
        <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close"><Icon name="close" className="h-4 w-4" /></Button>
      </div>
      <p className="mt-4 text-sm leading-6 text-fg-muted">
        Compare these digits with the ones {name} sees, in person or on a call. If they match, only the two of you can read this chat.
      </p>
      <div className="mt-5 grid grid-cols-4 gap-x-3 gap-y-2 rounded-card border border-line bg-surface-muted p-4 text-center font-mono text-lg tracking-wider" aria-live="polite">
        {digits === undefined ? (
          <span className="col-span-4 text-sm text-fg-subtle">Loading…</span>
        ) : digits === null ? (
          <span className="col-span-4 text-sm text-fg-subtle">Not available yet. Try again once you're connected.</span>
        ) : (
          groups.map((group, index) => <span key={index}>{group}</span>)
        )}
      </div>
      <div className="mt-6 flex justify-end"><Button onClick={onClose}>Done</Button></div>
    </Dialog>
  );
}
