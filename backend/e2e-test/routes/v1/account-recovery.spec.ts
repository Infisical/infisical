import { createHmac } from "node:crypto";

import { seedData1 } from "@app/db/seed-data";
import { EmailDispatchPurpose } from "@app/domains/platform/user-accounts/ce/module";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { normalizeEmail } from "@app/lib/validator";
import { TTestSmtpService } from "../../mocks/smtp";

const smtp = () => (globalThis as unknown as { testSmtp: TTestSmtpService }).testSmtp;
const keyStore = () => (globalThis as unknown as { testKeyStore: TKeyStoreFactory }).testKeyStore;

const mailboxHashOf = (email: string) =>
  createHmac("sha256", process.env.AUTH_SECRET as string)
    .update(normalizeEmail(email))
    .digest("hex");

const clearThrottle = async (email: string) => {
  await keyStore().deleteItemsByKeyIn([
    KeyStorePrefixes.EmailDispatchCooldown(EmailDispatchPurpose.AccountRecovery, mailboxHashOf(email)),
    KeyStorePrefixes.EmailDispatchMailboxSends(EmailDispatchPurpose.AccountRecovery, mailboxHashOf(email))
  ]);
};

const sendRecoveryEmail = (email: string) =>
  testServer.inject({ method: "POST", url: "/api/v1/account-recovery/send-email", body: { email } });

const waitForMailTo = async (email: string) => {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const mail = smtp()
      .getEmails()
      .find((candidate) => candidate.recipients?.includes(email));
    if (mail) return mail;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
  }
  return undefined;
};

describe("Account recovery", () => {
  beforeEach(async () => {
    smtp().clear();
    await clearThrottle(seedData1.email);
  });

  afterAll(async () => {
    await clearThrottle(seedData1.email);
  });

  test("answers the same whether or not the account exists", async () => {
    const unknown = await sendRecoveryEmail("nobody-recovery@localhost.local");
    const known = await sendRecoveryEmail(seedData1.email);

    expect(unknown.statusCode).toBe(200);
    expect(known.statusCode).toBe(200);
    expect(unknown.json()).toEqual(known.json());
    expect(known.json().message).toBe("If an account exists with this email, a recovery link has been sent");
    await waitForMailTo(seedData1.email);
  });

  test("mails a code, exchanges it for a recovery token and enables email auth with it", async () => {
    await sendRecoveryEmail(seedData1.email);
    const mail = await waitForMailTo(seedData1.email);
    const code = (mail?.substitutions as Record<string, string>)?.token;
    expect(code).toBeDefined();

    const verified = await testServer.inject({
      method: "POST",
      url: "/api/v1/account-recovery/verify-email",
      body: { email: seedData1.email, code }
    });
    expect(verified.statusCode, verified.body).toBe(200);
    expect(verified.json()).toMatchObject({ userEncryptionVersion: 2, user: { email: seedData1.email } });

    const enabled = await testServer.inject({
      method: "POST",
      url: "/api/v1/account-recovery/enable-email-auth",
      headers: { authorization: `Bearer ${verified.json().token}` }
    });
    expect(enabled.statusCode).toBe(200);
    expect(enabled.json().message).toBe("Email authentication enabled successfully");
  });

  test("refuses a second request while the mailbox cools down", async () => {
    await sendRecoveryEmail(seedData1.email);

    const second = await sendRecoveryEmail(seedData1.email);

    expect(second.statusCode).toBe(400);
    expect(second.json().message).toBe("Please wait before requesting another email");
  });

  test("refuses a wrong code", async () => {
    const res = await testServer.inject({
      method: "POST",
      url: "/api/v1/account-recovery/verify-email",
      body: { email: seedData1.email, code: "000000" }
    });

    expect(res.statusCode).toBe(400);
    expect(res.json().message).toBe("Invalid or expired verification request");
  });

  test("refuses a password reset without a recovery token", async () => {
    const res = await testServer.inject({
      method: "POST",
      url: "/api/v2/password/password-reset",
      body: { newPassword: "A-very-Strong-passw0rd!" }
    });

    expect(res.statusCode).toBe(401);
  });

  test("keeps the signed-in password and email change routes behind authentication", async () => {
    const routes = [
      { method: "POST", url: "/api/v1/password/email/password-setup", body: {} },
      { method: "POST", url: "/api/v2/password/user/password-reset", body: { oldPassword: "x", newPassword: "A-very-Strong-passw0rd!" } },
      { method: "POST", url: "/api/v2/users/me/email-change/otp", body: { newEmail: "someone@localhost.local" } },
      { method: "POST", url: "/api/v2/users/me/email-change/verify-current", body: { otpCode: "123456" } },
      { method: "PATCH", url: "/api/v2/users/me/email", body: { newEmail: "someone@localhost.local", otpCode: "123456" } }
    ] as const;

    const statuses = await Promise.all(
      routes.map(async ({ method, url, body }) => (await testServer.inject({ method, url, body })).statusCode)
    );

    expect(statuses.every((status) => status === 401 || status === 403)).toBe(true);
  });
});
