import type { ConnectionState, Identity, NcpClient } from "@network-chat/client";
import { DeviceDatabase } from "@network-chat/client/browser";
import { useEffect, useState } from "react";
import { ChatApp } from "./components/ChatApp";
import { APP_NAME } from "./components/Brand";
import { Splash, StatusScreen } from "./components/StatusScreen";
import { RestoreChats } from "./components/RestoreChats";
import { Welcome } from "./components/Welcome";
import { useTheme } from "./design-system";
import { keepBackup } from "./lib/backup";
import { createClient, learnDeviceName } from "./lib/device";
import { explain, PlainError } from "./lib/errors";
import { phone } from "./lib/phone";
import { claimDevice, takeOverDevice, type TabClaim } from "./lib/tabs";

/**
 * Boot: open this browser's device storage; with no identity yet, register or
 * link; otherwise claim the device for this tab and start the client.
 */
type Phase =
  | { kind: "loading" }
  | { kind: "failed"; message: string }
  | { kind: "welcome"; device: DeviceDatabase; returning: boolean }
  | { kind: "elsewhere"; device: DeviceDatabase; identity: Identity }
  | { kind: "handed-over" }
  | { kind: "restoring"; device: DeviceDatabase; client: NcpClient; choose: boolean }
  | { kind: "running"; device: DeviceDatabase; client: NcpClient }
  | { kind: "ended"; device: DeviceDatabase; state: ConnectionState };

// Opened once per page (React's development double-render must not open it twice).
let opening: Promise<DeviceDatabase> | null = null;

// Development: a hot update that re-ran this module would boot a second client
// beside the running one, and find the device lock already taken by it. So an
// update that reaches the boot code (this file, lib/device.ts, lib/tabs.ts)
// reloads the page; edits to the components below still swap in place.
import.meta.hot?.accept(() => import.meta.hot?.invalidate());

export default function App() {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const { theme } = useTheme();
  useEffect(() => phone?.matchSystemBars(theme), [theme]);

  const client = phase.kind === "restoring" || phase.kind === "running" ? phase.client : null;
  // Back from the background, or on another network: the old connection may be dead without knowing it.
  useEffect(() => {
    if (!client) return;
    const check = () => void (document.visibilityState === "visible" && client.checkConnection());
    document.addEventListener("visibilitychange", check);
    window.addEventListener("online", check);
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
    };
  }, [client]);
  // Not while restoring: the first copy would replace the one being restored.
  const running = phase.kind === "running" ? phase.client : null;
  useEffect(() => (phone && running ? keepBackup(running, phone.backup) : undefined), [running]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      if (!("indexedDB" in window)) throw new PlainError("This browser can't save your chats. Try an up-to-date Chrome, Edge, Firefox or Safari.");
      opening ??= DeviceDatabase.open();
      const device = await opening;
      const identity = await device.identity();
      await learnDeviceName();
      const returning = !identity && !!(await phone?.backup.read().catch(() => null));
      if (cancelled) return;
      if (!identity) return setPhase({ kind: "welcome", device, returning });
      await run(device, identity, await claimDevice());
    })().catch((error) => setPhase({ kind: "failed", message: explain(error, "Your chats couldn't be opened. Reload the page to try again.") }));
    return () => {
      cancelled = true;
    };
  }, []);

  async function run(device: DeviceDatabase, identity: Identity, claim: TabClaim | null, signedInAgain = false) {
    if (!claim) return setPhase({ kind: "elsewhere", device, identity });
    const client = createClient(identity, device);
    client.on("state", (state) => {
      if (state === "replaced" || state === "revoked" || state === "rejected") setPhase({ kind: "ended", device, state });
    });
    void claim.takenOver.then(async () => {
      await client.stop();
      claim.release();
      setPhase({ kind: "handed-over" });
    });
    await client.start();
    // The chats exist only here, so ask the browser not to clear them when it runs short of space.
    void navigator.storage?.persist?.().catch(() => {});
    setPhase(phone && signedInAgain ? { kind: "restoring", device, client, choose: false } : { kind: "running", device, client });
  }

  /** Signing out on purpose deletes the phone's saved copy too; being signed out keeps it, for signing in again. */
  async function signOut(device: DeviceDatabase, client: NcpClient) {
    await phone?.backup.delete().catch(() => {});
    await forget(device, client);
  }

  async function forget(device: DeviceDatabase, client?: NcpClient) {
    await client?.stop();
    await device.destroy();
    window.location.reload();
  }

  switch (phase.kind) {
    case "loading":
      return <Splash />;
    case "failed":
      return <StatusScreen title="Can't start" body={phase.message} />;
    case "welcome":
      return (
        <Welcome
          returning={phase.returning}
          onReady={async (identity) => {
            await phase.device.saveIdentity(identity);
            await run(phase.device, identity, await claimDevice(), identity.deviceId !== 1);
          }}
        />
      );
    case "elsewhere":
      return (
        <StatusScreen
          title="Open in another tab"
          body={`${APP_NAME} can be open in one tab at a time.`}
          action={{ label: "Use here", run: async () => run(phase.device, phase.identity, await takeOverDevice()) }}
        />
      );
    case "handed-over":
      return <StatusScreen title="Opened in another tab" body={`${APP_NAME} is now open in another tab of this browser.`} action={{ label: "Use here", run: async () => window.location.reload() }} />;
    case "ended":
      return phase.state === "replaced" ? (
        <StatusScreen title="Open somewhere else" body={`${APP_NAME} is now open in another tab or window.`} action={{ label: "Use here", run: async () => window.location.reload() }} />
      ) : (
        <StatusScreen
          title="You were signed out"
          body={
            phase.state === "revoked"
              ? "This device was removed from your account, or the account was recovered on another device. If that wasn't you, recover your account now."
              : "This device isn't on your account any more. Sign in again to keep using it."
          }
          action={{ label: "Start again", run: () => forget(phase.device) }}
        />
      );
    case "restoring":
      return <RestoreChats client={phase.client} choose={phase.choose} onDone={() => setPhase({ ...phase, kind: "running" })} />;
    case "running":
      return <ChatApp client={phase.client} onForget={() => signOut(phase.device, phase.client)} onRestore={() => setPhase({ ...phase, kind: "restoring", choose: true })} />;
  }
}
