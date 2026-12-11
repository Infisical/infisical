import { SmtpTemplates } from "@app/domains/lib/mail";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto/cryptography";

import { TokenType } from "../../models/one-time-token";
import { buildUserAccounts } from "../../testing/build-user-accounts";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

beforeAll(async () => {
  process.env.FIPS_ENABLED = "false";
  await crypto.initialize(async () => null);
});

afterAll(() => {
  delete process.env.FIPS_ENABLED;
});

const arrange = () => {
  const accessControl = buildAccessControl();
  const { orgPermissionService } = buildOrganizations(accessControl);
  const accounts = buildUserAccounts({ ...accessControl, orgPermissionService });
  const revoked: string[] = [];
  accounts.sessionService.revokeAllSessions = async (userId: string) => {
    revoked.push(userId);
  };
  const me = accounts.userStore.add({ username: "alice@corp.com", email: "alice@corp.com" });
  return { ...accounts, me, revoked };
};

// The success paths pad their response to a fixed duration to defeat timing enumeration, so the faked clock is advanced
// until the call settles. Hashing finishes on a real thread, hence the real setImmediate between steps.
const withTimers = async <T>(call: () => Promise<T>): Promise<T> => {
  let isDone = false;
  const settled = call()
    .then(
      (value) => ({ value, error: undefined }),
      (error: Error) => ({ value: undefined, error })
    )
    .finally(() => {
      isDone = true;
    });
  while (!isDone) {
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    // eslint-disable-next-line no-await-in-loop
    await vi.advanceTimersByTimeAsync(500);
  }
  const { value, error } = await settled;
  if (error) throw error;
  return value as T;
};

describe("EmailChangeService.requestChange", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("should mail a code to the current address, naming the requested one", async () => {
    // Setup
    const { emailChangeService, mailer, me } = arrange();

    // Action
    const result = await withTimers(() =>
      emailChangeService.requestChange({ userId: me.id, newEmail: "alice@newcorp.com" })
    );

    // Assert
    expect(result).toEqual({ success: true, message: "Verification code sent to current email address" });
    expect(mailer.sent).toHaveLength(1);
    expect(mailer.sent[0]).toMatchObject({
      template: SmtpTemplates.EmailChangeRequestNotification,
      recipients: ["alice@corp.com"],
      substitutions: { currentEmail: "alice@corp.com", requestedEmail: "alice@newcorp.com" }
    });
  });

  test("should take as long for an address that is taken as for one that is free", async () => {
    // Setup
    const { emailChangeService, userStore, me } = arrange();
    userStore.add({ username: "bob@newcorp.com", email: "bob@newcorp.com" });
    const started = Date.now();

    // Action
    await withTimers(() => emailChangeService.requestChange({ userId: me.id, newEmail: "bob@newcorp.com" }));

    // Assert
    expect(Date.now() - started).toBeGreaterThanOrEqual(2000);
  });

  test("should refuse a managed address with the policy's reason and send nothing", async () => {
    // Setup
    const { emailChangeService, managedEmailPolicy, mailer, me } = arrange();
    managedEmailPolicy.reasons.set(me.id, "Your email is managed by SCIM");

    // Action
    const result = withTimers(() => emailChangeService.requestChange({ userId: me.id, newEmail: "alice@newcorp.com" }));

    // Assert
    await expect(result).rejects.toMatchObject({
      message: "Your email is managed by SCIM",
      name: "RequestEmailChangeOTP"
    });
    expect(mailer.sent).toHaveLength(0);
  });

  test("should refuse a disposable domain before sending a code", async () => {
    // Setup
    const { emailChangeService, mailer, me } = arrange();

    // Action
    const result = withTimers(() =>
      emailChangeService.requestChange({ userId: me.id, newEmail: "alice@mailinator.com" })
    );

    // Assert
    await expect(result).rejects.toThrow(
      "Email address 'alice@mailinator.com' is from a disposable email provider. Use a different email address."
    );
    expect(mailer.sent).toHaveLength(0);
  });

  test("should refuse the address the account already has", async () => {
    // Setup
    const { emailChangeService, me } = arrange();

    // Action
    const result = withTimers(() => emailChangeService.requestChange({ userId: me.id, newEmail: "alice@corp.com" }));

    // Assert
    await expect(result).rejects.toThrow("The new email address must be different from your current email address.");
  });

  test("should answer an SMTP failure with a readable error", async () => {
    // Setup
    const { emailChangeService, mailer, me } = arrange();
    mailer.failWith = new Error("connect ECONNREFUSED");

    // Action
    const result = withTimers(() => emailChangeService.requestChange({ userId: me.id, newEmail: "alice@newcorp.com" }));

    // Assert
    await expect(result).rejects.toMatchObject({ name: "SmtpError" });
  });

  test("should refuse an LDAP account", async () => {
    // Setup
    const { emailChangeService, userStore } = arrange();
    const ldap = userStore.add({ authMethods: [AuthMethod.LDAP] });

    // Action
    const result = withTimers(() => emailChangeService.requestChange({ userId: ldap.id, newEmail: "x@newcorp.com" }));

    // Assert
    await expect(result).rejects.toThrow("Cannot update email for LDAP users");
  });
});

describe("EmailChangeService.verifyCurrentEmail", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test("should mail a verification code to a free new address", async () => {
    // Setup
    const { emailChangeService, oneTimeTokenService, mailer, me } = arrange();
    const otpCode = await oneTimeTokenService.issue({
      type: TokenType.TOKEN_EMAIL_CHANGE_CURRENT_OTP,
      userId: me.id,
      payload: "alice@newcorp.com"
    });

    // Action
    const result = await withTimers(() => emailChangeService.verifyCurrentEmail({ userId: me.id, otpCode }));

    // Assert
    expect(result).toEqual({ success: true, newEmail: "alice@newcorp.com" });
    expect(mailer.sent[0]).toMatchObject({
      template: SmtpTemplates.EmailVerification,
      recipients: ["alice@newcorp.com"]
    });
  });

  test("should tell the owner of a taken address instead of issuing a code, answering the same", async () => {
    // Setup
    const { emailChangeService, oneTimeTokenService, userStore, mailer, me } = arrange();
    userStore.add({ username: "bob@newcorp.com", email: "bob@newcorp.com" });
    const otpCode = await oneTimeTokenService.issue({
      type: TokenType.TOKEN_EMAIL_CHANGE_CURRENT_OTP,
      userId: me.id,
      payload: "bob@newcorp.com"
    });

    // Action
    const result = await withTimers(() => emailChangeService.verifyCurrentEmail({ userId: me.id, otpCode }));

    // Assert
    expect(result).toEqual({ success: true, newEmail: "bob@newcorp.com" });
    expect(mailer.sent[0]).toMatchObject({
      template: SmtpTemplates.EmailChangeExistingAccount,
      recipients: ["bob@newcorp.com"]
    });
  });

  test("should refuse a wrong code", async () => {
    // Setup
    const { emailChangeService, me } = arrange();

    // Action
    const result = withTimers(() => emailChangeService.verifyCurrentEmail({ userId: me.id, otpCode: "000000" }));

    // Assert
    await expect(result).rejects.toMatchObject({ message: "Invalid verification code", name: "VerifyCurrentEmailOTP" });
  });
});

describe("EmailChangeService.updateEmail", () => {
  const issueNewAddressCode = (
    oneTimeTokenService: ReturnType<typeof arrange>["oneTimeTokenService"],
    userId: string,
    email = "alice@newcorp.com"
  ) => oneTimeTokenService.issue({ type: TokenType.TOKEN_EMAIL_CHANGE_OTP, userId, payload: email });

  test("should change the email and username, drop aliases and sign the user out everywhere", async () => {
    // Setup
    const { emailChangeService, oneTimeTokenService, userStore, userAliasStore, revoked, me } = arrange();
    userAliasStore.add(me.id);
    const otpCode = await issueNewAddressCode(oneTimeTokenService, me.id);

    // Action
    const user = await emailChangeService.updateEmail({ userId: me.id, newEmail: "Alice@NewCorp.com", otpCode });

    // Assert
    expect(user.email).toBe("alice@newcorp.com");
    expect(userStore.row(me.id)).toMatchObject({ email: "alice@newcorp.com", username: "alice@newcorp.com" });
    expect(userStore.row(me.id)?.authMethods).toContain(AuthMethod.EMAIL);
    expect(userAliasStore.count(me.id)).toBe(0);
    expect(revoked).toEqual([me.id]);
  });

  test("should refuse a code issued for another address", async () => {
    // Setup
    const { emailChangeService, oneTimeTokenService, userStore, me } = arrange();
    const otpCode = await issueNewAddressCode(oneTimeTokenService, me.id, "other@newcorp.com");

    // Action
    const result = emailChangeService.updateEmail({ userId: me.id, newEmail: "alice@newcorp.com", otpCode });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "Invalid verification code", name: "UpdateUserEmail" });
    expect(userStore.row(me.id)?.email).toBe("alice@corp.com");
  });

  test("should refuse when the address was taken after the code was issued, changing nothing", async () => {
    // Setup
    const { emailChangeService, oneTimeTokenService, userStore, userAliasStore, revoked, me } = arrange();
    userAliasStore.add(me.id);
    const otpCode = await issueNewAddressCode(oneTimeTokenService, me.id);
    userStore.add({ username: "alice@newcorp.com", email: "alice@newcorp.com" });

    // Action
    const result = emailChangeService.updateEmail({ userId: me.id, newEmail: "alice@newcorp.com", otpCode });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "Email is no longer available", name: "UpdateUserEmail" });
    expect(userStore.row(me.id)?.email).toBe("alice@corp.com");
    expect(userAliasStore.count(me.id)).toBe(1);
    expect(revoked).toEqual([]);
  });

  test("should refuse when the address is taken between the check and the save, changing nothing", async () => {
    // Setup
    const { emailChangeService, oneTimeTokenService, userStore, userAliasStore, revoked, me } = arrange();
    userAliasStore.add(me.id);
    const otpCode = await issueNewAddressCode(oneTimeTokenService, me.id);
    userStore.add({ username: "alice@newcorp.com", email: "alice@newcorp.com" });
    vi.spyOn(userStore, "findByUsername").mockResolvedValueOnce(null);

    // Action
    const result = emailChangeService.updateEmail({ userId: me.id, newEmail: "alice@newcorp.com", otpCode });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "Email is no longer available", name: "UpdateUserEmail" });
    expect(userStore.row(me.id)?.email).toBe("alice@corp.com");
    expect(userAliasStore.count(me.id)).toBe(1);
    expect(revoked).toEqual([]);
  });

  test("should refuse a managed account", async () => {
    // Setup
    const { emailChangeService, oneTimeTokenService, managedEmailPolicy, me } = arrange();
    managedEmailPolicy.reasons.set(me.id, "Your email is managed by SSO");
    const otpCode = await issueNewAddressCode(oneTimeTokenService, me.id);

    // Action
    const result = emailChangeService.updateEmail({ userId: me.id, newEmail: "alice@newcorp.com", otpCode });

    // Assert
    await expect(result).rejects.toMatchObject({ message: "Your email is managed by SSO" });
  });
});
