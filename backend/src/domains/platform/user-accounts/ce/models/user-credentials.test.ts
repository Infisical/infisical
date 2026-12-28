import { randomUUID } from "node:crypto";

import { UsersSchema } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { EmailAddress } from "./email-address";
import { User } from "./user";

const account = (fields: Record<string, unknown> = {}) =>
  User.restore(
    UsersSchema.parse({
      id: randomUUID(),
      username: "ada@example.com",
      email: "ada@example.com",
      isAccepted: true,
      isEmailVerified: true,
      authMethods: [AuthMethod.EMAIL],
      createdAt: new Date(),
      updatedAt: new Date(),
      ...fields
    })
  );

describe("User password rules", () => {
  test("should refuse a password setup before signup is complete", () => {
    // Setup
    const unfinished = account({ isAccepted: false });

    // Action
    const attempt = () => unfinished.assertCanSetPassword();

    // Assert
    expect(attempt).toThrow("You must complete signup to set a password");
  });

  test("should turn email sign-in on when a password is set up", () => {
    // Setup
    const google = account({ authMethods: [AuthMethod.GOOGLE] });

    // Action
    google.setupPassword("hash");

    // Assert
    expect(google.authMethods).toEqual([AuthMethod.GOOGLE, AuthMethod.EMAIL]);
    expect(google.hasPassword).toBe(true);
  });

  test.each([
    [{ isAccepted: false }, "Invalid token"],
    [{ isEmailVerified: false }, "Invalid token"],
    [{ authMethods: [AuthMethod.GOOGLE] }, "Unable to reset password, no email authentication method is configured"]
  ])("should refuse a reset for %j", (fields, message) => {
    // Setup
    const subject = account(fields);

    // Action
    const attempt = () => subject.assertCanResetPassword();

    // Assert
    expect(attempt).toThrow(message);
    expect(attempt).toThrow(RuleViolationError);
  });

  test("should refuse a password change when no password is set", async () => {
    // Setup
    const subject = account({ hashedPassword: null });

    // Action
    const result = subject.assertCanChangePassword("anything");

    // Assert
    await expect(result).rejects.toThrow("Unable to change password, no password is set");
  });

  test("should refuse a password change without the current password", async () => {
    // Setup
    const subject = account({ hashedPassword: "hash" });

    // Action
    const result = subject.assertCanChangePassword(undefined);

    // Assert
    await expect(result).rejects.toThrow("Current password is required.");
  });

  test("should not add email sign-in twice", () => {
    // Setup
    const subject = account();

    // Action
    subject.enableEmailAuth();

    // Assert
    expect(subject.authMethods).toEqual([AuthMethod.EMAIL]);
  });
});

describe("User email change rules", () => {
  test("should refuse an LDAP account, naming the step", () => {
    // Setup
    const ldap = account({ authMethods: [AuthMethod.LDAP] });

    // Action
    const attempt = () => ldap.assertEmailChangeable("UpdateUserEmail");

    // Assert
    expect(attempt).toThrow("Cannot update email for LDAP users");
    expect(attempt).toThrow(expect.objectContaining({ name: "UpdateUserEmail" }) as Error);
  });

  test("should refuse an account without an email", () => {
    // Setup
    const subject = account({ email: null });

    // Action
    const attempt = () => subject.assertCanRequestEmailChange(EmailAddress.parse("new@example.com"), "step");

    // Assert
    expect(attempt).toThrow("Cannot change email: no current email address is set on this account.");
  });

  test("should refuse the address the account already has, in any case", () => {
    // Setup
    const subject = account();

    // Action
    const attempt = () => subject.assertCanRequestEmailChange(EmailAddress.parse("ADA@example.com"), "step");

    // Assert
    expect(attempt).toThrow("The new email address must be different from your current email address.");
  });

  test("should change email and username together and turn email sign-in on", () => {
    // Setup
    const subject = account({ authMethods: [AuthMethod.GOOGLE] });

    // Action
    subject.changeEmail(EmailAddress.parse("new@example.com"));

    // Assert
    expect(subject.toJSON()).toMatchObject({ email: "new@example.com", username: "new@example.com" });
    expect(subject.authMethods).toContain(AuthMethod.EMAIL);
  });
});
