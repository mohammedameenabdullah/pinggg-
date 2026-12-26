/**
 * One tab per device. Every tab of this origin shares one IndexedDB, so two
 * tabs would be the same device twice: the relay would keep replacing one
 * connection with the other (BYE REPLACED), and both would write the same
 * state. A Web Lock makes one tab the owner; a BroadcastChannel lets another
 * tab ask it to hand over ("Use here").
 *
 * Web Locks only exist in secure contexts (HTTPS, or localhost). Elsewhere
 * every tab runs, and the relay's REPLACED is what stops the older one.
 */
const LOCK = "ncp-device";
const CHANNEL = "ncp-device";

export interface TabClaim {
  /** Resolves when another tab asks for the device; the owner should stop its client, then call release(). */
  readonly takenOver: Promise<void>;
  release(): void;
}

function holdLock(ifAvailable: boolean): Promise<TabClaim | null> {
  return new Promise((resolve) => {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    void navigator.locks.request(LOCK, { ifAvailable }, async (lock) => {
      if (!lock) return resolve(null);
      const channel = new BroadcastChannel(CHANNEL);
      const takenOver = new Promise<void>((done) => (channel.onmessage = (event) => event.data === "take-over" && done()));
      resolve({ takenOver, release });
      await held; // the lock is held until release() resolves this
      channel.close();
    });
  });
}

/** Claims the device for this tab, or returns null if another tab has it. */
export async function claimDevice(): Promise<TabClaim | null> {
  if (!("locks" in navigator)) return { takenOver: new Promise(() => {}), release: () => {} };
  return holdLock(true);
}

/** Asks the tab that has the device to let go, then waits for it. */
export async function takeOverDevice(): Promise<TabClaim> {
  const channel = new BroadcastChannel(CHANNEL);
  channel.postMessage("take-over");
  channel.close();
  return (await holdLock(false))!;
}
