import { randomUUID } from "node:crypto";

import { UsersSchema } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { AuthMethod } from "@app/lib/auth/actor-types";

import { User } from "./user";

const user = (authMethods: AuthMethod[], hashedPassword: string | null = "hash") =>
  User.restore(
    UsersSchema.parse({
      id: randomUUID(),
      username: "ada@example.com",
      authMethods,
      hashedPassword,
      createdAt: new Date(),
      updatedAt: new Date()
    })
  );

describe("User.changeAuthMethods", () => {
  test("should clear the password when email sign-in is dropped", () => {
    // Setup
    const account = user([AuthMethod.EMAIL, AuthMethod.GOOGLE]);

    // Action
    account.changeAuthMethods([AuthMethod.GOOGLE]);

    // Assert
    expect(account.authMethods).toEqual([AuthMethod.GOOGLE]);
    expect(account.hasPassword).toBe(false);
  });

  test("should keep the password while email sign-in stays", () => {
    // Setup
    const account = user([AuthMethod.EMAIL]);

    // Action
    account.changeAuthMethods([AuthMethod.EMAIL, AuthMethod.GITHUB]);

    // Assert
    expect(account.hasPassword).toBe(true);
  });

  test.each([
    ["the user signs in with LDAP", [AuthMethod.LDAP], [AuthMethod.EMAIL]],
    ["the change adds LDAP", [AuthMethod.EMAIL], [AuthMethod.EMAIL, AuthMethod.LDAP]]
  ])("should refuse the change when %s", (_, current, next) => {
    // Setup
    const account = user(current);

    // Action
    const change = () => account.changeAuthMethods(next);

    // Assert
    expect(change).toThrow(RuleViolationError);
    expect(change).toThrow("LDAP auth method cannot be updated");
  });
});
