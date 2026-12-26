/**
 * The phone's features for the React app. Capacitor passes these calls to
 * PhonePlugin.java; bytes cross that bridge as base64, because it only carries
 * JSON.
 */
import { App } from "@capacitor/app";
import { registerPlugin, SystemBars, SystemBarsStyle } from "@capacitor/core";
import { goBack, type Phone } from "@network-chat/frontend/phone";

/** The methods of PhonePlugin.java. */
interface PhonePlugin {
  info(): Promise<{ name: string }>;
  writeBackup(options: { data: string }): Promise<void>;
  readBackup(): Promise<{ data?: string }>;
  /** No data: the user changed their mind. */
  pickBackup(): Promise<{ data?: string; id?: string }>;
  /** Saves later backups in this picked file, if it's in Documents/pinggg. */
  adoptBackup(options: { id: string }): Promise<void>;
  deleteBackup(): Promise<void>;
  /** Saves a file to Downloads in pieces, then offers to open it. */
  beginFile(options: { name: string; type: string }): Promise<{ id: string }>;
  appendFile(options: { id: string; data: string }): Promise<void>;
  finishFile(options: { id: string }): Promise<void>;
  cancelFile(options: { id: string }): Promise<void>;
  /** Opens a file saved earlier, unless it has been deleted since. */
  openFile(options: { id: string }): Promise<{ opened: boolean }>;
}

const plugin = registerPlugin<PhonePlugin>("Phone");

const PIECE = 0x8000;
function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += PIECE) binary += String.fromCharCode(...bytes.subarray(i, i + PIECE));
  return btoa(binary);
}
const fromBase64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));

const FILE_PIECE = 768 * 1024; // a multiple of 3, so every piece but the last has no base64 padding

/** Saved since the app started, by object URL: opened again rather than saved twice. */
const saved = new Map<string, string>();

async function saveFile(url: string, name: string, type: string): Promise<void> {
  const before = saved.get(url);
  if (before && (await plugin.openFile({ id: before })).opened) return;
  const blob = await (await fetch(url)).blob();
  const { id } = await plugin.beginFile({ name, type });
  try {
    for (let at = 0; at < blob.size; at += FILE_PIECE) {
      await plugin.appendFile({ id, data: toBase64(new Uint8Array(await blob.slice(at, at + FILE_PIECE).arrayBuffer())) });
    }
    await plugin.finishFile({ id });
    saved.set(url, id);
  } catch (error) {
    await plugin.cancelFile({ id }).catch(() => {});
    throw error;
  }
}

export const phone: Phone = {
  relayUrl: import.meta.env.VITE_RELAY_URL,
  name: async () => (await plugin.info()).name,
  backup: {
    write: (file) => plugin.writeBackup({ data: toBase64(file) }),
    read: async () => {
      const { data } = await plugin.readBackup();
      return data ? fromBase64(data) : null;
    },
    pick: async () => {
      const { data, id } = await plugin.pickBackup();
      return data && id ? { file: fromBase64(data), adopt: () => plugin.adoptBackup({ id }) } : null;
    },
    delete: () => plugin.deleteBackup(),
  },
  saveFile,
  matchSystemBars: (theme) => void SystemBars.setStyle({ style: theme === "dark" ? SystemBarsStyle.Dark : SystemBarsStyle.Light }).catch(() => {}),
};

void App.addListener("backButton", () => {
  if (!goBack()) void App.minimizeApp(); // like the home button: the app stays connected for a while
});
