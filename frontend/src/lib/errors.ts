import { Disconnected, ProtocolError_Code, ProtocolFailure } from "@network-chat/client";

/** An error whose message is already written for the person using the app. */
export class PlainError extends Error {}

/**
 * What to tell people, by the code the server or the client library gave the
 * failure. Their own messages are written for developers: they stay in the
 * browser's console, and in the command-line client.
 */
const REASONS: Record<string, string> = {
  // Signing up, recovering, linking
  BAD_USERNAME: "Usernames are 3 to 32 letters, numbers, dots, underscores or hyphens.",
  BAD_EMAIL: "That doesn't look like an email address.",
  USERNAME_TAKEN: "That username is taken. Try another one.",
  EMAIL_TAKEN: "That email address already has an account.",
  NO_ACCOUNT: "No account uses that email address.",
  EMAIL_FAILED: "We couldn't email your code. Check the address, or try again in a few minutes.",
  WRONG_CODE: "That code isn't right.",
  EXPIRED: "That code has expired. Go back to get a new one.",
  TOO_MANY_ATTEMPTS: "Too many wrong codes. Go back to get a new one.",
  TOO_MANY_RECOVERIES: "This account was sent too many codes today. Try again tomorrow.",
  NO_SUCH_CODE: "That link code isn't right, or it has expired.",
  TIMEOUT: "This device wasn't approved in time. Try again with a new link code.",
  // Files
  TOO_LARGE: "That file is too big to send.",
  STORAGE_FULL: "There's no room for new files right now. Try again later.",
  NO_LOCAL_COPY: "Attach the file again to send it.",
  GONE: "This file isn't available any more. Files can be downloaded for 30 days.",
  CORRUPT: "This file arrived damaged. Ask for it to be sent again.",
  // Saved chats
  NOT_A_BACKUP: "That file isn't a saved copy of your chats. Look for “pinggg chats”.",
  OTHER_ACCOUNT: "Those chats belong to a different account.",
  DAMAGED_BACKUP: "That copy of your chats is damaged and can't be opened.",
  // Messages and groups
  SAFETY_NUMBER_CHANGED: "Check the new safety number, then send it again.",
  UNSIGNED_DEVICE: "One of their devices couldn't be verified.",
  NOT_A_MEMBER: "You're no longer in this group.",
  NOT_READY: "They can't get messages yet. Try again later.",
  FORBIDDEN: "You can't do that any more.",
  DEVICE_REVOKED: "This device was signed out.",
  // The service
  RATE_LIMITED: "Too many tries. Wait a moment, then try again.",
  OVERLOADED: "pinggg! is busy right now. Try again in a moment.",
  UNAVAILABLE: "pinggg! is busy right now. Try again in a moment.",
};

/** Why a message wasn't sent, if there's something useful to say. */
export const explainCode = (code: string | undefined): string | undefined => (code ? REASONS[code] : undefined);

/** A failure in words for the person using the app; `fallback` when there's nothing more exact. */
export function explain(error: unknown, fallback = "Something went wrong. Please try again."): string {
  if (error instanceof PlainError) return error.message;
  console.error(error);
  if (error instanceof Disconnected) return "You're offline. Try again once you're connected.";
  if (error instanceof TypeError && /fetch|network|load failed/i.test(error.message)) return "Can't reach pinggg!. Check your internet connection and try again.";
  if (error instanceof DOMException && error.name === "QuotaExceededError") return "This device is out of space. Free some up and try again.";
  const code = error instanceof ProtocolFailure ? ProtocolError_Code[error.code] : (error as { code?: unknown } | null)?.code;
  return explainCode(typeof code === "string" ? code : undefined) ?? fallback;
}
