import { randomUUID } from "node:crypto";

import { asDate } from "@app/lib/fn/dates";

import { EmailAddress } from "./email-address";

export type TUserAliasRecord = {
  id: string;
  userId: string;
  username?: string | null;
  aliasType: string;
  externalId: string;
  emails?: string[] | null;
  orgId?: string | null;
  createdAt: Date;
  updatedAt: Date;
  isEmailVerified?: boolean | null;
};

export enum UserAliasType {
  LDAP = "ldap",
  SAML = "saml",
  OIDC = "oidc",
  GOOGLE = "google",
  GITHUB = "github",
  GITLAB = "gitlab"
}

// Alias types scoped to one org. Social aliases carry a null orgId and are global, so letting them resolve a
// provisioning identifier would let an org admin name a user in another tenant.
export const ORG_SCOPED_USER_ALIAS_TYPES: readonly UserAliasType[] = [
  UserAliasType.OIDC,
  UserAliasType.SAML,
  UserAliasType.LDAP
];

// A user's identity at an identity provider: the provider's stable id for them (externalId) and the addresses it
// asserted. SSO aliases belong to the org whose provider issued them.
export class UserAlias {
  private constructor(
    readonly id: string,
    readonly userId: string,
    private readonly username: string | null | undefined,
    readonly aliasType: string,
    readonly externalId: string,
    private currentEmails: string[] | null | undefined,
    private readonly scopeOrgId: string | null | undefined,
    private readonly createdAt: Date,
    private readonly updatedAt: Date,
    private emailVerified: boolean | null | undefined
  ) {}

  static restore(record: TUserAliasRecord): UserAlias {
    return new UserAlias(
      record.id,
      record.userId,
      record.username,
      record.aliasType,
      record.externalId,
      record.emails,
      record.orgId,
      asDate(record.createdAt),
      asDate(record.updatedAt),
      record.isEmailVerified
    );
  }

  static create({
    userId,
    aliasType,
    externalId,
    emails,
    orgId,
    isEmailVerified,
    username = null
  }: {
    userId: string;
    aliasType: UserAliasType;
    externalId: string;
    emails: string[];
    orgId: string | null;
    isEmailVerified: boolean;
    // LDAP's own login name.
    username?: string | null;
  }): UserAlias {
    const now = new Date();
    return new UserAlias(
      randomUUID(),
      userId,
      username,
      aliasType,
      externalId,
      emails,
      orgId,
      now,
      now,
      isEmailVerified
    );
  }

  get emails(): string[] {
    return this.currentEmails ?? [];
  }

  get orgId(): string | null {
    return this.scopeOrgId ?? null;
  }

  get isEmailVerified(): boolean {
    return Boolean(this.emailVerified);
  }

  // The legacy SSO flow persisted aliases before email verification completed, so an unverified alias may point at
  // another user's account. It is stale when the address asserted in this sign-in is none of the aliased account's
  // known addresses: the provider hasn't proven control of the account, so nothing may be written to it or issued for
  // it until the separate email verification does. A verified alias is trusted, so it is never stale.
  isStaleFor(account: { username: string; email: string | null }, assertedEmail: string): boolean {
    if (this.isEmailVerified) return false;
    const asserted = assertedEmail ? EmailAddress.normalize(assertedEmail) : "";
    const known = new Set(
      [account.username, account.email, ...this.emails]
        .filter((email): email is string => Boolean(email))
        .map((email) => EmailAddress.normalize(email))
    );
    return !asserted || !known.has(asserted);
  }

  markEmailVerified(): void {
    this.emailVerified = true;
  }

  // The provider moved the identity to a new address and vouched for it, or didn't.
  replaceEmails(emails: string[], isEmailVerified: boolean): void {
    this.currentEmails = emails;
    this.emailVerified = isEmailVerified;
  }

  addEmail(email: string): void {
    if (this.emails.includes(email)) return;
    this.currentEmails = [...this.emails, email];
  }

  toJSON(): TUserAliasRecord {
    return {
      id: this.id,
      userId: this.userId,
      username: this.username,
      aliasType: this.aliasType,
      externalId: this.externalId,
      emails: [...this.emails],
      orgId: this.scopeOrgId,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      isEmailVerified: this.emailVerified
    };
  }
}
