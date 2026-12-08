import slugify from "@sindresorhus/slugify";

import { IdentityAuthMethod } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";

import { AccessTokenPolicy } from "./access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "./auth-method-config";
import { LockoutPolicy, TLockoutPolicyRecord } from "./lockout-policy";
import { TrackedRecord } from "./tracked-record";

// An attribute the LDAP user must carry, with the comma separated values it may hold.
export type TLdapAllowedField = { key: string; value: string };

export type TLdapAuthRecord = TAuthMethodConfigRecord &
  TLockoutPolicyRecord & {
    // The service account the login searches with, and the server's CA, encrypted under the org's data key.
    encryptedBindDN: Buffer;
    encryptedBindPass: Buffer;
    encryptedLdapCaCertificate: Buffer | null;
    url: string;
    searchBase: string;
    searchFilter: string;
    // Null does not restrict.
    allowedFields: TLdapAllowedField[] | null;
    templateId: string | null;
  };

// What a login found for the username: the attributes passport-ldapauth reads off the directory entry.
export type TLdapUser = Record<string, unknown> & { uid?: string; mail?: string };

export type TLdapAuthSettings = {
  url: string;
  searchBase: string;
  searchFilter: string;
  encryptedBindDN: Buffer;
  encryptedBindPass: Buffer;
  encryptedLdapCaCertificate: Buffer | null;
  allowedFields: TLdapAllowedField[] | null;
  templateId: string | null;
};

// A field left out (or a credential left empty) keeps its value. templateId is always written: an update that names no
// template unlinks the one the config had.
export type TLdapAuthChange = Partial<Omit<TLdapAuthSettings, "templateId" | "allowedFields">> & {
  allowedFields?: TLdapAllowedField[];
  templateId: string | null;
  lockout: Partial<TLockoutPolicyRecord>;
};

// An identity's LDAP auth config: the directory it binds to, the attributes a user must carry, and its lockout.
export class LdapAuth extends TrackedRecord<TLdapAuthRecord> {
  private constructor(record: TLdapAuthRecord) {
    super(record);
  }

  static create(
    {
      identityId,
      policy,
      lockout,
      ...settings
    }: TLdapAuthSettings & { identityId: string; policy: AccessTokenPolicy; lockout: TLockoutPolicyRecord },
    now: Date = new Date()
  ): LdapAuth {
    return new LdapAuth({ ...newAuthMethodConfigRecord(identityId, policy, now), ...lockout, ...settings });
  }

  static restore(record: TLdapAuthRecord): LdapAuth {
    return new LdapAuth({
      ...record,
      encryptedLdapCaCertificate: record.encryptedLdapCaCertificate ?? null,
      allowedFields: record.allowedFields ? record.allowedFields.map((field) => ({ ...field })) : null,
      templateId: record.templateId ?? null,
      accessTokenTrustedIps: [...(record.accessTokenTrustedIps ?? [])]
    });
  }

  get id(): string {
    return this.record.id;
  }

  get identityId(): string {
    return this.record.identityId;
  }

  get policy(): AccessTokenPolicy {
    return policyOf(this.record);
  }

  get lockoutPolicy(): LockoutPolicy {
    return LockoutPolicy.restore(this.record);
  }

  get url(): string {
    return this.record.url;
  }

  get searchBase(): string {
    return this.record.searchBase;
  }

  get searchFilter(): string {
    return this.record.searchFilter;
  }

  get templateId(): string | null {
    return this.record.templateId;
  }

  get encryptedBindDN(): Buffer {
    return this.record.encryptedBindDN;
  }

  get encryptedBindPass(): Buffer {
    return this.record.encryptedBindPass;
  }

  get encryptedLdapCaCertificate(): Buffer | null {
    return this.record.encryptedLdapCaCertificate;
  }

  // One lockout counter per username, so one user's wrong passwords do not lock out the others.
  lockoutSelector(username: string): { identityId: string; authMethod: IdentityAuthMethod; slug: string } {
    return {
      identityId: this.record.identityId,
      authMethod: IdentityAuthMethod.LDAP_AUTH,
      slug: slugify(username.trim().toLowerCase())
    };
  }

  // The stored bind password cannot be read back for a different server, so moving to another URL needs a new one.
  assertMayMoveTo({ url, bindPass, templateName }: { url?: string; bindPass?: string; templateName?: string }): void {
    const nextUrl = url?.trim();
    if (!nextUrl || nextUrl === this.record.url.trim() || bindPass) return;
    throw new RuleViolationError({
      message:
        templateName !== undefined
          ? `LDAP auth template '${templateName}' has no bind password stored, so it cannot move this identity to a different LDAP URL. Add a bind password to the template first.`
          : "Changing the LDAP URL requires supplying bindPass, because the stored bind password cannot be read back. Send the bind password for the new server with this change."
    });
  }

  // Why the user may not log in, or null. A multi-valued attribute never matches, as legacy compared it.
  findUserRefusal(user: TLdapUser): string | null {
    for (const field of this.record.allowedFields ?? []) {
      const key = field.key.trim();
      const actual = user[key];
      if (!actual) return `Invalid request. Missing field ${key} on user.`;
      if (
        !field.value
          .replace(/\s/g, "")
          .split(",")
          .includes(actual as string)
      ) {
        return `Invalid request. User field '${key}' does not match required fields.`;
      }
    }
    return null;
  }

  update(change: TLdapAuthChange, policy: AccessTokenPolicy): void {
    const { lockout } = change;
    this.set({
      url: change.url ?? undefined,
      searchBase: change.searchBase ?? undefined,
      searchFilter: change.searchFilter ?? undefined,
      encryptedBindDN: change.encryptedBindDN ?? undefined,
      encryptedBindPass: change.encryptedBindPass ?? undefined,
      encryptedLdapCaCertificate: change.encryptedLdapCaCertificate ?? undefined,
      allowedFields: change.allowedFields ?? undefined,
      templateId: change.templateId,
      lockoutEnabled: lockout.lockoutEnabled ?? undefined,
      lockoutThreshold: lockout.lockoutThreshold ?? undefined,
      lockoutDurationSeconds: lockout.lockoutDurationSeconds ?? undefined,
      lockoutCounterResetSeconds: lockout.lockoutCounterResetSeconds ?? undefined
    });
    this.setWhereChanged(policy.toJSON());
  }

  toJSON(): TLdapAuthRecord {
    return {
      ...this.record,
      allowedFields: this.record.allowedFields ? this.record.allowedFields.map((field) => ({ ...field })) : null,
      accessTokenTrustedIps: [...this.record.accessTokenTrustedIps]
    };
  }
}
