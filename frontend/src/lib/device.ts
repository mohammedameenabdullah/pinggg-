/**
 * This browser as an NCP/2 device: the same NcpClient as the command-line
 * client, on different plumbing.
 *
 * | | Command-line client | Browser |
 * | --- | --- | --- |
 * | Real-time transport | raw TCP + TLS 1.3, ALPN `ncp/2` | WebSocket (`/v2/ws`, subprotocol `ncp.v2`) |
 * | State | a JSON file, fsynced and renamed | IndexedDB, `durability: "strict"` |
 * | HTTPS | node:http with keep-alive and `Expect: 100-continue` | fetch: the browser decides |
 *
 * On the web everything goes to the page's own origin: the relay serves the
 * app, and in development Vite forwards /v2 to it. One origin means no CORS.
 * The Android app's pages come from inside the app, so it says where the relay is
 * (lib/phone.ts), and the relay lets that origin in (server http/cors.ts).
 */
import { fetchGetter, fetchHttp, fetchPoster, NcpClient, webSocketTransport, type Identity } from "@network-chat/client";
import { DeviceDatabase, IndexedDbMediaFiles, IndexedDbStore } from "@network-chat/client/browser";
import { phone } from "./phone";

/** Files up to this size stay on the device once sent or opened: the server deletes its copy after 30 days. */
const KEEP_FILES_UP_TO = 25 * 1024 * 1024;

export const origin = (): string => phone?.relayUrl ?? window.location.origin;
export const webSocketUrl = () => `${origin().replace(/^http/, "ws")}/v2/ws`;
export const post = () => fetchPoster(origin());
export const get = () => fetchGetter(origin());

export function createClient(identity: Identity, device: DeviceDatabase): NcpClient {
  const client = new NcpClient({
    identity,
    transport: webSocketTransport(webSocketUrl()),
    store: new IndexedDbStore(device),
    clientName: `${phone ? "ncp-android" : "ncp-web"} (${deviceName()})`,
    media: { http: fetchHttp(), files: new IndexedDbMediaFiles(device), baseUrl: origin(), keepUpToBytes: KEEP_FILES_UP_TO },
    log: import.meta.env.DEV ? (line) => console.debug(line) : undefined,
  });
  // Development builds only: the client on window.ncp, for poking at it from the console.
  if (import.meta.env.DEV) (window as unknown as { ncp: NcpClient }).ncp = client;
  return client;
}

let phoneName = "";
/** Asked once, before anything is shown, so deviceName() can answer at once. */
export async function learnDeviceName(): Promise<void> {
  if (phone) phoneName = await phone.name().catch(() => "Android phone");
}

/** "Chrome on Windows", or a phone's make and model: this device's default name in its account's device list. */
export function deviceName(): string {
  if (phoneName) return phoneName;
  const agent = navigator.userAgent;
  const browser = /Edg\//.test(agent) ? "Edge" : /Firefox\//.test(agent) ? "Firefox" : /Chrome\//.test(agent) ? "Chrome" : /Safari\//.test(agent) ? "Safari" : "Browser";
  const system = /Windows/.test(agent) ? "Windows" : /Android/.test(agent) ? "Android" : /iPhone|iPad/.test(agent) ? "iOS" : /Mac OS X/.test(agent) ? "macOS" : /Linux/.test(agent) ? "Linux" : "";
  return system ? `${browser} on ${system}` : browser;
}
