/**
 * What the Android app can do that a web page can't. The same React app runs in
 * both: the Android app hands its features to start() (android/src/main.ts),
 * and in a browser there are none, so `phone` is null.
 */
export interface Phone {
  /** The app's pages are packed inside it, so unlike the web app's they can't take the relay's address from their own. */
  relayUrl: string;
  /** The phone's make and model. */
  name(): Promise<string>;
  /** The saved copy of the chats (SPEC.md §5.11), already encrypted. */
  backup: {
    /** Replaces the saved copy, in the app's own storage and in Documents/pinggg. */
    write(file: Uint8Array): Promise<void>;
    /** The copy in the app's own storage: Android puts it back when the app is reinstalled, if it backed it up. */
    read(): Promise<Uint8Array | null>;
    /** Asks the user for a copy, starting in Documents/pinggg. Null: they changed their mind. adopt() keeps later copies in that file. */
    pick(): Promise<{ file: Uint8Array; adopt(): Promise<void> } | null>;
    delete(): Promise<void>;
  };
  /** Saves a file to Downloads, then offers to open it. */
  saveFile(url: string, name: string, type: string): Promise<void>;
  /** Dark or light icons in the status bar, to suit the app's theme rather than the phone's. */
  matchSystemBars(theme: "light" | "dark"): void;
}

export let phone: Phone | null = null;

/** Called by start(), before anything is shown. */
export function setPhone(features: Phone | null): void {
  phone = features;
}

/** Saves a file: to Downloads in the app, as a browser download on the web. */
export async function saveFile(url: string, name: string, type: string): Promise<void> {
  if (phone) return phone.saveFile(url, name, type);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
}

// ---- The back button ------------------------------------------------------------------------

/** What "back" closes, newest last, once no dialog is open. */
const layers: (() => void)[] = [];

/** Makes the phone's back button (or gesture) call `close` until the returned function is called. */
export function onBack(close: () => void): () => void {
  layers.push(close);
  return () => {
    const at = layers.lastIndexOf(close);
    if (at >= 0) layers.splice(at, 1);
  };
}

/** The back button was pressed: closes whatever is on top. False if nothing is open. */
export function goBack(): boolean {
  const dialog = [...document.querySelectorAll("dialog[open]")].at(-1);
  const close = layers.at(-1);
  if (dialog) dialog.dispatchEvent(new Event("cancel", { cancelable: true })); // as Escape does on a keyboard
  else if (close) close();
  else return false;
  return true;
}
