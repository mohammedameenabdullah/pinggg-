/**
 * Keeps an encrypted copy of the chats on the phone (SPEC.md §5.11), so they
 * can be restored after the app is reinstalled. A change is saved within
 * SAVE_AFTER_MS, and at once when the app goes to the background, since that's
 * the last thing it hears before being closed or uninstalled.
 */
import type { NcpClient } from "@network-chat/client";
import type { Phone } from "./phone";

const SAVE_AFTER_MS = 15_000;

export function keepBackup(client: NcpClient, backup: Phone["backup"]): () => void {
  let changed = true; // since the last copy: assume so at the start
  let saving = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  async function save() {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!changed || saving) return;
    saving = true;
    changed = false;
    try {
      await backup.write(await client.createBackup());
    } catch (error) {
      changed = true; // the first copy needs a connection, for the key: "state" below tries again
      console.warn("the chats weren't backed up", error);
    } finally {
      saving = false;
    }
  }
  const later = () => void (timer ??= setTimeout(() => void save(), SAVE_AFTER_MS));
  const onChange = () => {
    changed = true;
    later();
  };
  const onHidden = () => void (document.visibilityState === "hidden" && save());

  const offs = [
    ...(["message", "updated", "conversation", "profiles"] as const).map((event) => client.on(event, onChange)),
    client.on("state", (state) => void (state === "active" && changed && later())),
  ];
  document.addEventListener("visibilitychange", onHidden);
  later();
  return () => {
    offs.forEach((off) => off());
    document.removeEventListener("visibilitychange", onHidden);
    if (timer) clearTimeout(timer);
  };
}
