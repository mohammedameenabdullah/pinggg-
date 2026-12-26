import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { brevoMailer, MailError } from "./mailer.js";

const config = { apiKey: "test-key", senderEmail: "chat@example.test", senderName: "pinggg!" };

interface SentEmail {
  sender: { email: string; name: string };
  to: { email: string }[];
  subject: string;
  textContent: string;
  htmlContent: string;
}

/** Stands in for Brevo: records what was sent and gives a fixed answer. */
function brevo(answer: () => Response | Promise<Response>) {
  const calls: { url: string; headers: Headers; email: SentEmail }[] = [];
  const request = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: new Headers(init.headers), email: JSON.parse(init.body as string) as SentEmail });
    return answer();
  }) as unknown as typeof fetch;
  return { calls, mailer: brevoMailer(config, request) };
}

describe("Brevo mailer", () => {
  it("sends a verification code the way Brevo's API asks for", async () => {
    const { calls, mailer } = brevo(() => Response.json({ messageId: "<1@relay>" }, { status: 201 }));
    await mailer.sendVerificationCode("ann@example.test", "visit-evil.example", "012345");
    assert.equal(calls.length, 1);
    const [{ url, headers, email }] = calls;
    assert.equal(url, "https://api.brevo.com/v3/smtp/email");
    assert.equal(headers.get("api-key"), "test-key");
    assert.equal(headers.get("content-type"), "application/json");
    assert.deepEqual(email.sender, { email: "chat@example.test", name: "pinggg!" });
    assert.deepEqual(email.to, [{ email: "ann@example.test" }]);
    for (const part of [email.subject, email.textContent, email.htmlContent]) {
      assert.match(part, /012345/);
      assert.doesNotMatch(part, /evil/, "a stranger can register any address, so nothing they typed goes into the email");
    }
  });

  it("says which account a recovery code is for, and what using it does", async () => {
    const { calls, mailer } = brevo(() => Response.json({}, { status: 201 }));
    await mailer.sendRecoveryCode("ann@example.test", "ann", "654321");
    assert.match(calls[0].email.textContent, /account ann /);
    assert.match(calls[0].email.textContent, /signs out every other device/);
  });

  it("reports a refusal without repeating the address or the code", async () => {
    const { mailer } = brevo(() => Response.json({ code: "invalid_parameter", message: "email ann@example.test is not valid" }, { status: 400 }));
    await assert.rejects(mailer.sendVerificationCode("ann@example.test", "ann", "012345"), (error: Error) => {
      assert.ok(error instanceof MailError);
      assert.equal(error.message, "Brevo answered 400 (invalid_parameter)");
      return true;
    });
  });

  it("copes with an answer that isn't JSON, and with no answer", async () => {
    await assert.rejects(brevo(() => new Response("<html>Bad gateway</html>", { status: 502 })).mailer.sendVerificationCode("a@b.test", "a", "1"), /^MailError: Brevo answered 502$/);
    await assert.rejects(brevo(() => Promise.reject(new Error("getaddrinfo ENOTFOUND"))).mailer.sendVerificationCode("a@b.test", "a", "1"), /couldn't be reached: getaddrinfo ENOTFOUND/);
  });
});
