/**
 * Getting a device its identity, through the HTTPS bootstrap API (SPEC.md §11):
 * registering a new account, linking a device to an existing one (§5.8), or
 * recovering an account whose devices are lost (§5.10).
 * The HTTP calls are passed in, so browsers can use fetch and Node can use a
 * request that trusts a development certificate.
 *
 * In every case, the device creates its key pair and prekeys locally; only the
 * public halves are sent.
 */
import { deviceFingerprint } from "./crypto/misc.js";
import { createSeedKeys, type SeedKeys } from "./e2ee.js";
import { base64url, generateDeviceKeys, type Identity } from "./identity.js";

export type PostJson = (path: string, body: unknown) => Promise<{ status: number; body: unknown }>;
export type GetJson = (path: string) => Promise<{ status: number; body: unknown }>;

export class RegistrationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RegistrationError";
  }
}

function failure(status: number, body: unknown): RegistrationError {
  const error = (body as { error?: { code?: string; message?: string } } | null)?.error;
  return new RegistrationError(status, error?.code ?? "HTTP_ERROR", error?.message ?? `HTTP ${status}`);
}

export interface PendingRegistration {
  pendingId: string;
  username: string;
  secretKey: Uint8Array;
}

/** Step 1: creates this device's key and asks for a verification code to be emailed. */
export async function startRegistration(post: PostJson, details: { username: string; email: string; deviceName: string }): Promise<PendingRegistration> {
  const keys = generateDeviceKeys();
  const response = await post("/v2/accounts", {
    username: details.username,
    email: details.email,
    device: { signing_key: base64url.encode(keys.publicKey), name: details.deviceName },
  });
  if (response.status !== 202) throw failure(response.status, response.body);
  return { pendingId: (response.body as { pending_id: string }).pending_id, username: details.username, secretKey: keys.secretKey };
}

/** Step 2: confirms the code, uploading prekeys so others can message this device straight away. */
export async function completeRegistration(post: PostJson, pending: PendingRegistration, code: string): Promise<Identity> {
  const { seed, json } = createSeedKeys(pending.secretKey);
  const response = await post("/v2/accounts/verify", { pending_id: pending.pendingId, code: code.trim(), prekeys: json });
  if (response.status !== 201) throw failure(response.status, response.body);
  const { account_id, device_id } = response.body as { account_id: string; device_id: number };
  return { accountId: BigInt(account_id), deviceId: device_id, primary: true, username: pending.username, secretKey: pending.secretKey, seedKeys: seed };
}

export interface PendingRecovery {
  pendingId: string;
  secretKey: Uint8Array;
}

/** Recovery, step 1: creates this device's key and asks for a code to be emailed to the account's address. */
export async function startRecovery(post: PostJson, details: { email: string; deviceName: string }): Promise<PendingRecovery> {
  const keys = generateDeviceKeys();
  const response = await post("/v2/accounts/recover", {
    email: details.email,
    device: { signing_key: base64url.encode(keys.publicKey), name: details.deviceName },
  });
  if (response.status !== 202) throw failure(response.status, response.body);
  return { pendingId: (response.body as { pending_id: string }).pending_id, secretKey: keys.secretKey };
}

/** Recovery, step 2: confirms the code. This device becomes the account's primary, and its other devices are signed out. */
export async function completeRecovery(post: PostJson, pending: PendingRecovery, code: string): Promise<Identity> {
  const { seed, json } = createSeedKeys(pending.secretKey);
  const response = await post("/v2/accounts/recover/verify", { pending_id: pending.pendingId, code: code.trim(), prekeys: json });
  if (response.status !== 201) throw failure(response.status, response.body);
  const { account_id, device_id, username } = response.body as { account_id: string; device_id: number; username: string };
  return { accountId: BigInt(account_id), deviceId: device_id, primary: true, username, secretKey: pending.secretKey, seedKeys: seed };
}

export interface PendingLink {
  requestId: string;
  secretKey: Uint8Array;
  seedKeys: SeedKeys;
  /** Shown here and on the primary device: the user checks they match before approving. */
  fingerprint: string;
}

/** Linking, step 1 (on the new device): redeems the code the primary device showed. */
export async function startLink(post: PostJson, code: string, deviceName: string): Promise<PendingLink> {
  const keys = generateDeviceKeys();
  const { seed, json } = createSeedKeys(keys.secretKey);
  const response = await post("/v2/devices/link", { code: code.trim(), signing_key: base64url.encode(keys.publicKey), name: deviceName, prekeys: json });
  if (response.status !== 202) throw failure(response.status, response.body);
  return { requestId: (response.body as { request_id: string }).request_id, secretKey: keys.secretKey, seedKeys: seed, fingerprint: deviceFingerprint(keys.publicKey) };
}

/** Linking, step 2: waits (polling) until the primary device approves, then returns this device's identity. */
export async function finishLink(get: GetJson, pending: PendingLink, options: { pollMs?: number; timeoutMs?: number } = {}): Promise<Identity> {
  const deadline = Date.now() + (options.timeoutMs ?? 10 * 60_000);
  for (;;) {
    const response = await get(`/v2/devices/link/${pending.requestId}`);
    if (response.status === 200) {
      const { account_id, device_id, username } = response.body as { account_id: string; device_id: number; username: string };
      return { accountId: BigInt(account_id), deviceId: device_id, primary: false, username, secretKey: pending.secretKey, seedKeys: pending.seedKeys };
    }
    if (response.status !== 202) throw failure(response.status, response.body);
    if (Date.now() > deadline) throw new RegistrationError(408, "TIMEOUT", "the primary device didn't approve the link in time");
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 1_000));
  }
}

async function readResponse(response: Response): Promise<{ status: number; body: unknown }> {
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** A PostJson for environments with a working fetch (browsers, or plain-HTTP servers from Node). */
export const fetchPoster =
  (baseUrl: string): PostJson =>
  async (path, body) =>
    readResponse(await fetch(new URL(path, baseUrl), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }));

/** A GetJson for environments with a working fetch. */
export const fetchGetter =
  (baseUrl: string): GetJson =>
  async (path) =>
    readResponse(await fetch(new URL(path, baseUrl)));
