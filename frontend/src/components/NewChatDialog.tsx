import type { NcpClient } from "@network-chat/client";
import { useState, type FormEvent } from "react";
import { Button, Dialog, Eyebrow, Field, FormMessage, Icon } from "../design-system";
import { explain, PlainError } from "../lib/errors";

/** Finds people by username (PROFILES_GET), for a direct chat or a new group. */
interface NewChatDialogProps {
  client: NcpClient;
  onClose: () => void;
  onDirect: (account: bigint) => void;
  onGroup: (conversationId: string) => void;
}

export function NewChatDialog({ client, onClose, onDirect, onGroup }: NewChatDialogProps) {
  const [mode, setMode] = useState<"direct" | "group">("direct");
  const [usernames, setUsernames] = useState("");
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError("");
    const wanted = usernames.split(/[\s,]+/).map((name) => name.replace(/^@/, "").trim()).filter(Boolean);
    if (!wanted.length) return setError("Enter a username.");
    if (client.state !== "active") return setError("You're offline. Try again once you're connected.");
    setBusy(true);
    try {
      const found = await client.lookup(wanted);
      const missing = wanted.filter((name) => !found.has(name.toLowerCase()));
      if (missing.length) throw new PlainError(`No account called ${missing.join(", ")}.`);
      const accounts = [...new Set(wanted.map((name) => found.get(name.toLowerCase())!))].filter((id) => id !== client.identity.accountId);
      if (mode === "direct") {
        if (!accounts.length) throw new PlainError("That's you. Pick someone else.");
        onDirect(accounts[0]);
      } else {
        if (!title.trim()) throw new PlainError("Give the group a name.");
        if (!accounts.length) throw new PlainError("Add at least one other person.");
        onGroup(await client.createGroup(title.trim(), accounts));
      }
    } catch (failure) {
      setError(explain(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog onClose={onClose} labelledBy="new-chat-title">
      <div className="flex items-start justify-between gap-4">
        <div>
          <Eyebrow>Start a conversation</Eyebrow>
          <h2 id="new-chat-title" className="mt-1 text-2xl font-black tracking-tight">{mode === "direct" ? "New chat" : "New group"}</h2>
        </div>
        <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close"><Icon name="close" className="h-4 w-4" /></Button>
      </div>
      <div className="mt-5 grid grid-cols-2 gap-1 rounded-control bg-surface-muted p-1 text-sm font-semibold" role="tablist">
        {(["direct", "group"] as const).map((option) => (
          <button key={option} type="button" role="tab" aria-selected={mode === option} onClick={() => setMode(option)} className={mode === option ? "rounded-control bg-surface py-2 shadow-sm" : "py-2 text-fg-muted"}>
            {option === "direct" ? "Person" : "Group"}
          </button>
        ))}
      </div>
      <form onSubmit={submit} className="mt-5 space-y-4">
        {mode === "group" && <Field id="group-title" label="Group name" value={title} onChange={(event) => setTitle(event.target.value)} maxLength={100} placeholder="e.g. Study group" required />}
        <Field
          id="usernames"
          label={mode === "direct" ? "Username" : "Members"}
          value={usernames}
          onChange={(event) => setUsernames(event.target.value)}
          placeholder={mode === "direct" ? "bob" : "bob, carol"}
          hint={mode === "group" ? "Usernames, separated by commas. Up to 1,024 members; you'll be the admin." : undefined}
          autoComplete="off"
          data-autofocus
          required
        />
        <Button type="submit" disabled={busy} className="w-full">{busy ? "Looking up…" : mode === "direct" ? "Open chat" : "Create group"}</Button>
        <FormMessage tone="danger">{error}</FormMessage>
      </form>
    </Dialog>
  );
}
