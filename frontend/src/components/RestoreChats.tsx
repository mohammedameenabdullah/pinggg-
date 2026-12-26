import { backupInfo, type NcpClient } from "@network-chat/client";
import { useEffect, useState } from "react";
import { Button, FormMessage } from "../design-system";
import { explain } from "../lib/errors";
import { formatMoment } from "../lib/format";
import { phone } from "../lib/phone";
import { useBack } from "../lib/useBack";
import { Logo } from "./Brand";
import { Splash } from "./StatusScreen";

/**
 * After signing in again on a phone: offers the chats saved there (SPEC.md
 * §5.11). Android puts the app's own copy back if it backed it up, and then
 * they're found without asking. Otherwise the copy in Documents is still there,
 * but Android hides files from an earlier install, so the user has to point to it.
 */
export function RestoreChats({ client, choose, onDone }: { client: NcpClient; /** Go straight to choosing a file. */ choose: boolean; onDone: () => void }) {
  const [found, setFound] = useState<Uint8Array | null | "looking">(choose ? null : "looking");
  const [restored, setRestored] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (choose) return;
    phone!.backup.read().then(
      (file) => setFound(file && backupInfo(file)?.accountId === client.identity.accountId ? file : null),
      () => setFound(null),
    );
  }, [client, choose]);

  async function restore(pick: boolean) {
    setBusy(true);
    setError("");
    try {
      const picked = pick ? await phone!.backup.pick() : null;
      if (pick && !picked) return; // they changed their mind
      if (client.state !== "active") await client.whenActive();
      const count = await client.restoreBackup(picked?.file ?? (found as Uint8Array));
      await picked?.adopt(); // it opened, so it's this account's
      setRestored(count);
    } catch (failure) {
      setError(explain(failure, "Your chats couldn't be restored. Please try again."));
    } finally {
      setBusy(false);
    }
  }

  function skip() {
    // The next copy saved takes this one's place.
    if (!found || window.confirm("Start without your saved chats? They'll be replaced by the new ones.")) onDone();
  }

  useBack(skip, restored === null && !busy);

  if (found === "looking") return <Splash />;
  const saved = found && backupInfo(found);
  const [title, body] =
    restored !== null
      ? ["Your chats are back", restored === 1 ? "1 message was restored." : `${restored.toLocaleString()} messages were restored.`]
      : saved
        ? ["We found your chats", `Last saved: ${formatMoment(saved.createdMs)}. Restore them to carry on where you left off.`]
        : ["Restore your chats?", "If you used pinggg! on this phone before, your chats may still be saved here. Choose the file “pinggg chats” in Documents, in the folder pinggg. If there are several, take the newest."];
  return (
    <main className="grid min-h-dvh place-items-center p-6">
      <section className="w-full max-w-md rounded-panel border border-line bg-surface p-8 shadow-panel sm:p-11">
        <div className="mb-8"><Logo /></div>
        <h1 className="text-3xl font-black tracking-[-0.04em]">{title}</h1>
        <p className="mt-3 leading-6 text-fg-muted" role="status">{body}</p>
        <div className="mt-7 space-y-3">
          {restored !== null ? (
            <Button className="w-full" onClick={onDone}>Continue</Button>
          ) : (
            <>
              <Button className="w-full" disabled={busy} onClick={() => void restore(!saved)}>{busy ? "One moment…" : saved ? "Restore my chats" : "Find my chats"}</Button>
              <Button variant="secondary" className="w-full" disabled={busy} onClick={skip}>{saved ? "Start without them" : choose ? "Cancel" : "Skip"}</Button>
            </>
          )}
          <FormMessage tone="danger">{error}</FormMessage>
        </div>
      </section>
    </main>
  );
}
