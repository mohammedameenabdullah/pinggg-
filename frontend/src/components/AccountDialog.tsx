import type { NcpClient, OwnDevice } from "@network-chat/client";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Button, Dialog, Eyebrow, FormMessage, Icon, Notice, type IconName } from "../design-system";
import { deviceName } from "../lib/device";
import { explain } from "../lib/errors";
import { formatMoment } from "../lib/format";
import { phone } from "../lib/phone";
import { APP_NAME } from "./Brand";

function Section({ title, icon, children }: { title: string; icon: IconName; children: ReactNode }) {
  return (
    <section className="border-t border-line pt-5">
      <h3 className="flex items-center gap-2 text-sm font-bold"><Icon name={icon} className="h-4 w-4 text-fg-muted" />{title}</h3>
      <div className="mt-3">{children}</div>
    </section>
  );
}

/** Only the main device knows the names of the devices it linked; the others get by with a number. */
const labelOf = (device: OwnDevice) => (device.current ? deviceName() : (device.name ?? (device.primary ? "Main device" : `Device ${device.deviceId}`)));

/** This account's devices (SPEC.md §5.8): the signed list, linking, and revoking. */
function Devices({ client }: { client: NcpClient }) {
  const [devices, setDevices] = useState<OwnDevice[] | null>(null);
  const [link, setLink] = useState<{ code: string; expiresMs: number } | null>(null);
  const [error, setError] = useState("");
  const primary = client.identity.primary;
  const requests = client.linkRequests();

  const load = useCallback(() => {
    client.ownDevices().then(setDevices, (failure) => setError(explain(failure)));
  }, [client]);
  // A device asking to be linked has used the code (it works once); one that was approved, here
  // or in the request dialog, is a new entry on the list.
  const waiting = requests.length;
  useEffect(() => load(), [load, waiting]);
  useEffect(() => {
    if (waiting) setLink(null);
  }, [waiting]);

  async function act(action: () => Promise<void>) {
    setError("");
    try {
      await action();
      load();
    } catch (failure) {
      setError(explain(failure));
    }
  }

  return (
    <>
      <ul className="divide-y divide-line">
        {devices?.map((device) => {
          const notes = [device.current && "This device", device.primary && "Main device"].filter((note) => note && note !== labelOf(device));
          return (
            <li key={device.deviceId} className="flex min-h-[3.25rem] items-center gap-3 py-2 text-sm">
              <span className="min-w-0 flex-1">
                <span className="block truncate font-semibold">{labelOf(device)}</span>
                {notes.length > 0 && <span className="block text-xs text-fg-subtle">{notes.join(" · ")}</span>}
                {!device.verified && <span className="block text-xs font-semibold text-danger">You didn't approve this device. It can't read your messages.</span>}
              </span>
              {primary && !device.current && (
                <Button variant="ghost" size="sm" onClick={() => window.confirm(`Remove ${labelOf(device)}? It's signed out and gets no new messages.`) && void act(() => client.revokeDevice(device.deviceId))}>
                  Remove
                </Button>
              )}
            </li>
          );
        })}
        {!devices && !error && <li className="py-2 text-sm text-fg-subtle">Loading…</li>}
      </ul>
      {primary ? (
        <div className="mt-3 space-y-3">
          {requests.map((request) => (
            <Notice key={request.requestId}>
              <p><strong>{request.name}</strong> is waiting for your approval.</p>
            </Notice>
          ))}
          {link && link.expiresMs > Date.now() ? (
            <div className="rounded-card border border-line bg-surface-muted p-4 text-sm leading-6">
              <p className="text-fg-muted">On the new device, open {APP_NAME}, choose “Link this device” and enter:</p>
              <p className="my-2 text-center font-mono text-2xl font-bold tracking-[0.15em]">{link.code}</p>
              <p className="text-xs text-fg-subtle">Works once, until {formatMoment(link.expiresMs)}.</p>
            </div>
          ) : (
            <Button variant="secondary" size="sm" onClick={() => void act(async () => setLink(await client.createLinkCode()))} disabled={client.state !== "active"}>
              <Icon name="plus" className="h-4 w-4" /> Link a device
            </Button>
          )}
        </div>
      ) : (
        <p className="mt-2 text-xs leading-5 text-fg-subtle">You can add and remove devices on your main device.</p>
      )}
      <FormMessage tone="danger" className="mt-2">{error}</FormMessage>
    </>
  );
}

export function AccountDialog({ client, onClose, onForget, onRestore }: { client: NcpClient; onClose: () => void; onForget: () => void; onRestore: () => void }) {
  const me = client.identity;
  return (
    <Dialog onClose={onClose} labelledBy="account-title" className="max-h-[85dvh] space-y-5 overflow-y-auto">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <Eyebrow>Your account</Eyebrow>
          <h2 id="account-title" className="mt-1 break-words text-2xl font-black tracking-tight">{me.username}</h2>
        </div>
        <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close"><Icon name="close" className="h-4 w-4" /></Button>
      </div>
      <Section title="Devices" icon="devices"><Devices client={client} /></Section>
      {phone && (
        <Section title="Saved chats" icon="download">
          <p className="text-sm leading-6 text-fg-muted">
            A locked copy of your chats is saved on this phone, in Documents. If you reinstall {APP_NAME}, sign in with your email to restore it. Only your account can open it.
          </p>
          <Button variant="secondary" size="sm" className="mt-3" onClick={onRestore}>Restore chats</Button>
        </Section>
      )}
      <Section title="Sign out" icon="logout">
        <p className="text-sm leading-6 text-fg-muted">
          {me.primary
            ? "Your chats are kept only on your devices, so signing out deletes them from this one. You can get your account and groups back with a code sent to your email. Doing that signs out your other devices."
            : "This deletes your chats from this device. Then remove it from the list on your main device."}
        </p>
        <Button variant="danger" size="sm" className="mt-3" onClick={() => window.confirm(`Sign out and delete the chats on this device${phone ? ", with their saved copy" : ""}? This can't be undone.`) && onForget()}>
          Sign out and delete chats
        </Button>
      </Section>
    </Dialog>
  );
}
