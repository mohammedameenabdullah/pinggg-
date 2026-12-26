import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError, loadConfig } from "./config.js";

process.env.DATABASE_URL ??= "postgresql://nobody@127.0.0.1:1/unused"; // loadConfig wants one; nothing connects

describe("settings for a hosted relay", () => {
  const brevo = { BREVO_API_KEY: "test-key", BREVO_SENDER_EMAIL: "chat@example.test" };

  it("listens on the port the platform assigns, unless HTTP_PORT says otherwise", () => {
    assert.equal(loadConfig({}).httpPort, 8765);
    assert.equal(loadConfig({ PORT: "3000" }).httpPort, 3000);
    assert.equal(loadConfig({ PORT: "3000", HTTP_PORT: "9000" }).httpPort, 9000);
  });

  it("prints codes in development and sends them in production", () => {
    assert.deepEqual(loadConfig({}).email, { mode: "log" });
    assert.deepEqual(loadConfig({ NODE_ENV: "production", ...brevo }).email, { mode: "send", apiKey: "test-key", senderEmail: "chat@example.test", senderName: "pinggg!" });
    assert.deepEqual(loadConfig({ NODE_ENV: "production", EMAIL_MODE: "log" }).email, { mode: "log" });
  });

  it("refuses to start in production without a way to send codes", () => {
    assert.throws(() => loadConfig({ NODE_ENV: "production" }), ConfigError);
    assert.throws(() => loadConfig({ EMAIL_MODE: "send", BREVO_API_KEY: "test-key" }), /BREVO_SENDER_EMAIL/);
    assert.throws(() => loadConfig({ EMAIL_MODE: "smtp" }), /EMAIL_MODE must be log or send/);
  });

  it("reads the client address header and the storage limit", () => {
    assert.equal(loadConfig({}).clientIpHeader, null);
    assert.equal(loadConfig({ CLIENT_IP_HEADER: "X-Real-IP" }).clientIpHeader, "x-real-ip");
    assert.equal(loadConfig({}).media.maxTotalBytes, null);
    assert.equal(loadConfig({ MEDIA_STORAGE_MB: "4000" }).media.maxTotalBytes, 4000 * 1024 * 1024);
    assert.throws(() => loadConfig({ MEDIA_STORAGE_MB: "4GB" }), ConfigError);
  });
});
