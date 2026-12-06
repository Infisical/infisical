import { randomUUID } from "node:crypto";

import { TUserAliases } from "@app/db/schemas";
import { asDate } from "@app/lib/fn/dates";

export type TUserAliasRecord = TUserAliases;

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

const normalized = (email: string) => email.toLowerCase().trim();

// A user's identity at an identity provider: the provider's stable id for them (externalId) and the addresses it
// asserted. SSO aliases belong to the org whose provider issued them.
export class UserAlias {
  private constructor(private record: TUserAliasRecord) {}

  static restore(record: TUserAliasRecord): UserAlias {
    return new UserAlias({ ...record, createdAt: asDate(record.createdAt), updatedAt: asDate(record.updatedAt) });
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
    return new UserAlias({
      id: randomUUID(),
      userId,
      username,
      aliasType,
      externalId,
      emails,
      orgId,
      isEmailVerified,
      createdAt: now,
      updatedAt: now
    });
  }

  get id(): string {
    return this.record.id;
  }

  get userId(): string {
    return this.record.userId;
  }

  get aliasType(): string {
    return this.record.aliasType;
  }

  get externalId(): string {
    return this.record.externalId;
  }

  get emails(): string[] {
    return this.record.emails ?? [];
  }

  get orgId(): string | null {
    return this.record.orgId ?? null;
  }

  get isEmailVerified(): boolean {
    return Boolean(this.record.isEmailVerified);
  }

  // The legacy SSO flow persisted aliases before email verification completed, so an unverified alias may point at
  // another user's account. It is stale when the address asserted in this sign-in is none of the aliased account's
  // known addresses: the provider hasn't proven control of the account, so nothing may be written to it or issued for
  // it until the separate email verification does. A verified alias is trusted, so it is never stale.
  isStaleFor(account: { username: string; email: string | null }, assertedEmail: string): boolean {
    if (this.isEmailVerified) return false;
    const asserted = assertedEmail ? normalized(assertedEmail) : "";
    const known = new Set(
      [account.username, account.email, ...this.emails]
        .filter((email): email is string => Boolean(email))
        .map(normalized)
    );
    return !asserted || !known.has(asserted);
  }

  markEmailVerified(): void {
    this.record = { ...this.record, isEmailVerified: true };
  }

  // The provider moved the identity to a new address and vouched for it, or didn't.
  replaceEmails(emails: string[], isEmailVerified: boolean): void {
    this.record = { ...this.record, emails, isEmailVerified };
  }

  addEmail(email: string): void {
    if (this.emails.includes(email)) return;
    this.record = { ...this.record, emails: [...this.emails, email] };
  }

  toJSON(): TUserAliasRecord {
    return { ...this.record, emails: [...this.emails] };
  }
}
