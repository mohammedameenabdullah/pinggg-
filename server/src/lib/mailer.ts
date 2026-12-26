/**
 * How emailed codes leave the relay: printed to the log on a developer's
 * machine, or sent through Brevo's HTTPS API. An API rather than SMTP because
 * hosts commonly block outgoing SMTP ports to stop spam (Railway does on its
 * smaller plans), while port 443 is always open.
 */
import { APP_NAME, type EmailConfig } from "../config.js";

export interface Mailer {
  sendVerificationCode(email: string, username: string, code: string): Promise<void>;
  /** A code that takes the account over: the email says so, and what to do if they didn't ask for it. */
  sendRecoveryCode(email: string, username: string, code: string): Promise<void>;
}

/** Development mailer: prints the codes to the server log. */
export const logMailer = (log: (message: string) => void): Mailer => ({
  async sendVerificationCode(email, username, code) {
    log(`[email-dev] Verification code for ${username} <${email}>: ${code}`);
  },
  async sendRecoveryCode(email, username, code) {
    log(`[email-dev] Recovery code for ${username} <${email}>: ${code} (signs out all their devices; ignore it if they didn't ask)`);
  },
});

const BREVO_URL = "https://api.brevo.com/v3/smtp/email";
const TIMEOUT_MS = 10_000;

/** Brevo wouldn't take the email. The message is for the log: it never holds the address or the code. */
export class MailError extends Error {
  override name = "MailError";
}

/** Sends through Brevo (https://developers.brevo.com/reference/sendtransacemail). `request` is replaceable for tests. */
export function brevoMailer(config: { apiKey: string; senderEmail: string; senderName: string }, request: typeof fetch = fetch): Mailer {
  const send = async (to: string, subject: string, code: string, paragraphs: string[]) => {
    let response: Response;
    try {
      response = await request(BREVO_URL, {
        method: "POST",
        headers: { "api-key": config.apiKey, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          sender: { email: config.senderEmail, name: config.senderName },
          to: [{ email: to }],
          subject,
          textContent: [code, ...paragraphs].join("\n\n"),
          htmlContent: page(code, paragraphs),
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new MailError(`Brevo couldn't be reached: ${(error as Error).message}`);
    }
    if (response.ok) return void (await response.arrayBuffer()); // read to the end, so the connection can be reused
    // Only its machine-readable code: the human-readable message can quote the recipient.
    const { code: reason } = ((await response.json().catch(() => null)) ?? {}) as { code?: unknown };
    throw new MailError(`Brevo answered ${response.status}${typeof reason === "string" ? ` (${reason})` : ""}`);
  };
  return {
    // Whoever registers picks both the address and the username, so the username stays out of this one:
    // it would let a stranger write a few words of their own (a link, say) into someone else's inbox.
    sendVerificationCode: (email, _username, code) =>
      send(email, `${code} is your ${APP_NAME} code`, code, [
        `Enter this code to finish creating your ${APP_NAME} account. It works for 15 minutes.`,
        "If you didn't ask for it, ignore this email: no account is created without the code.",
      ]),
    sendRecoveryCode: (email, username, code) =>
      send(email, `${code} is your ${APP_NAME} recovery code`, code, [
        `Enter this code to recover the ${APP_NAME} account ${username} on a new device. It works for 15 minutes.`,
        "Using it signs out every other device on the account. Never give it to anyone.",
        "If you didn't ask for it, ignore this email: nothing changes without the code.",
      ]),
  };
}

/** The mailer the settings ask for. */
export const createMailer = (config: EmailConfig, log: (message: string) => void): Mailer => (config.mode === "send" ? brevoMailer(config) : logMailer(log));

const escapeHtml = (text: string) => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

function page(code: string, paragraphs: string[]): string {
  const body = paragraphs.map((paragraph) => `<p style="margin:0 0 12px">${escapeHtml(paragraph)}</p>`).join("");
  return (
    '<div style="font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#1a1a1a;max-width:440px;padding:16px">' +
    `<p style="font-size:22px;font-weight:800;letter-spacing:-0.02em;margin:0 0 20px">${APP_NAME}</p>` +
    `<p style="font:700 30px/1.2 ui-monospace,Consolas,monospace;letter-spacing:0.15em;margin:0 0 16px">${escapeHtml(code)}</p>${body}</div>`
  );
}
