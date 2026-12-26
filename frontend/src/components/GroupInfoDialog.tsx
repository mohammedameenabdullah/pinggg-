import type { NcpClient } from "@network-chat/client";
import { useState, type FormEvent } from "react";
import { Avatar, Button, Dialog, Eyebrow, FormMessage, Icon, Input } from "../design-system";
import { explain, PlainError } from "../lib/errors";
import { nameOf } from "../lib/messages";

/**
 * A group's members and settings. Each change is one GROUP_UPDATE; the relay
 * announces it to every member device as a SYSTEM notice, so nobody can be
 * added without everyone seeing it (SPEC.md §5.6).
 */
export function GroupInfoDialog({ client, conversationId, onClose }: { client: NcpClient; conversationId: string; onClose: () => void }) {
  const conversation = client.conversation(conversationId);
  const [title, setTitle] = useState(conversation?.title ?? "");
  const [adding, setAdding] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [, refresh] = useState(0);
  if (!conversation) return null;
  const me = client.identity.accountId.toString();
  const members = conversation.members ?? [];
  const admin = members.some((member) => member.accountId === me && member.role === "admin") && !conversation.left;

  async function act(action: () => Promise<void>) {
    setError("");
    setBusy(true);
    try {
      await action();
      refresh((n) => n + 1);
    } catch (failure) {
      setError(explain(failure));
    } finally {
      setBusy(false);
    }
  }

  const rename = (event: FormEvent) => {
    event.preventDefault();
    if (title.trim() && title.trim() !== conversation.title) void act(() => client.renameGroup(conversationId, title.trim()));
  };
  const add = (event: FormEvent) => {
    event.preventDefault();
    void act(async () => {
      const wanted = adding.split(/[\s,]+/).map((name) => name.replace(/^@/, "")).filter(Boolean);
      const found = await client.lookup(wanted);
      const missing = wanted.filter((name) => !found.has(name.toLowerCase()));
      if (missing.length) throw new PlainError(`No account called ${missing.join(", ")}.`);
      const added = [...found.values()].filter((id) => !members.some((member) => member.accountId === id.toString()));
      if (!added.length) throw new PlainError("They're already in this group.");
      await client.addMembers(conversationId, added);
      setAdding("");
    });
  };

  return (
    <Dialog onClose={onClose} labelledBy="group-title">
      <div className="flex items-start justify-between gap-4">
        <div>
          <Eyebrow>Group</Eyebrow>
          <h2 id="group-title" className="mt-1 text-2xl font-black tracking-tight">{conversation.title || "Group"}</h2>
        </div>
        <Button variant="ghost" size="icon-sm" onClick={onClose} aria-label="Close"><Icon name="close" className="h-4 w-4" /></Button>
      </div>

      {admin && (
        <form onSubmit={rename} className="mt-5 flex gap-2">
          <Input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={100} aria-label="Group name" />
          <Button type="submit" variant="secondary" disabled={busy || !title.trim() || title.trim() === conversation.title}>Rename</Button>
        </form>
      )}

      <h3 className="mt-6 text-sm font-bold">{members.length} members</h3>
      <ul className="mt-2 max-h-64 divide-y divide-line overflow-y-auto">
        {members.map((member) => (
          <li key={member.accountId} className="flex items-center gap-3 py-2">
            <Avatar name={nameOf(client, member.accountId)} size="sm" />
            <span className="min-w-0 flex-1 truncate text-sm font-semibold">
              {nameOf(client, member.accountId)}
              {member.role === "admin" && <span className="ml-2 rounded-full border border-line px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-fg-muted">admin</span>}
            </span>
            {admin && member.accountId !== me && (
              <span className="flex gap-1">
                {member.role !== "admin" && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void act(() => client.makeAdmins(conversationId, [BigInt(member.accountId)]))}>Make admin</Button>}
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => void act(() => client.removeMembers(conversationId, [BigInt(member.accountId)]))}>Remove</Button>
              </span>
            )}
          </li>
        ))}
      </ul>

      {admin && (
        <form onSubmit={add} className="mt-4 flex gap-2">
          <Input value={adding} onChange={(event) => setAdding(event.target.value)} placeholder="Add people: dave, erin" aria-label="Usernames to add" autoComplete="off" />
          <Button type="submit" variant="secondary" disabled={busy || !adding.trim()}>Add</Button>
        </form>
      )}
      <FormMessage tone="danger" className="mt-3">{error}</FormMessage>

      {!conversation.left && (
        <div className="mt-4 border-t border-line pt-4">
          <Button variant="danger" size="sm" disabled={busy} onClick={() => window.confirm(`Leave "${conversation.title}"? You'll stop receiving its messages.`) && void act(() => client.leaveGroup(conversationId))}>
            Leave group
          </Button>
        </div>
      )}
    </Dialog>
  );
}
