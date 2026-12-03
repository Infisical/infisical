import { randomUUID } from "node:crypto";

import { TLdapConfigs } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { asDate } from "@app/lib/fn/dates";

export type TLdapConfigRecord = TLdapConfigs;

// What an admin sets. The bind DN, bind password and certificates arrive encrypted under the org's data key; a client
// certificate or key the admin removed is null.
export type TLdapConfigSettings = {
  isActive: boolean;
  url: string;
  searchBase: string;
  searchFilter?: string;
  groupSearchBase?: string;
  groupSearchFilter?: string;
  uniqueUserAttribute?: string;
  encryptedLdapBindDN: Buffer;
  encryptedLdapBindPass: Buffer;
  encryptedLdapCaCertificate?: Buffer | null;
  encryptedLdapClientCertificate?: Buffer | null;
  encryptedLdapClientKeyCertificate?: Buffer | null;
};

const assertMtlsPaired = (
  record: Pick<TLdapConfigRecord, "encryptedLdapClientCertificate" | "encryptedLdapClientKeyCertificate">
) => {
  if (Boolean(record.encryptedLdapClientCertificate) !== Boolean(record.encryptedLdapClientKeyCertificate)) {
    throw new RuleViolationError({
      message: "clientCertificate and clientKeyCertificate must be provided together for mTLS."
    });
  }
};

// An org's LDAP sign-in. One per org; at most one SSO method of an org is active at a time. Unlike SAML and OIDC it
// records no last use, so it never blocks enforcing SSO.
export class LdapConfig {
  private constructor(private record: TLdapConfigRecord) {}

  static create({ orgId, ...settings }: { orgId: string } & TLdapConfigSettings, now: Date = new Date()): LdapConfig {
    const record: TLdapConfigRecord = {
      id: randomUUID(),
      orgId,
      isActive: settings.isActive,
      url: settings.url,
      searchBase: settings.searchBase,
      searchFilter: settings.searchFilter ?? "",
      groupSearchBase: settings.groupSearchBase ?? "",
      groupSearchFilter: settings.groupSearchFilter ?? "",
      uniqueUserAttribute: settings.uniqueUserAttribute ?? "",
      encryptedLdapBindDN: settings.encryptedLdapBindDN,
      encryptedLdapBindPass: settings.encryptedLdapBindPass,
      encryptedLdapCaCertificate: settings.encryptedLdapCaCertificate ?? null,
      encryptedLdapClientCertificate: settings.encryptedLdapClientCertificate ?? null,
      encryptedLdapClientKeyCertificate: settings.encryptedLdapClientKeyCertificate ?? null,
      encryptedBindDN: null,
      bindDNIV: null,
      bindDNTag: null,
      encryptedBindPass: null,
      bindPassIV: null,
      bindPassTag: null,
      encryptedCACert: null,
      caCertIV: null,
      caCertTag: null,
      createdAt: now,
      updatedAt: now
    };
    assertMtlsPaired(record);
    return new LdapConfig(record);
  }

  static restore(record: TLdapConfigRecord): LdapConfig {
    return new LdapConfig({ ...record, createdAt: asDate(record.createdAt), updatedAt: asDate(record.updatedAt) });
  }

  get id(): string {
    return this.record.id;
  }

  get orgId(): string {
    return this.record.orgId;
  }

  get isActive(): boolean {
    return this.record.isActive;
  }

  get url(): string {
    return this.record.url;
  }

  get groupSearchBase(): string {
    return this.record.groupSearchBase;
  }

  get encryptedBindDN(): Buffer {
    return this.record.encryptedLdapBindDN;
  }

  get encryptedBindPass(): Buffer {
    return this.record.encryptedLdapBindPass;
  }

  get encryptedCaCertificate(): Buffer | null {
    return this.record.encryptedLdapCaCertificate ?? null;
  }

  get encryptedClientCertificate(): Buffer | null {
    return this.record.encryptedLdapClientCertificate ?? null;
  }

  get encryptedClientKeyCertificate(): Buffer | null {
    return this.record.encryptedLdapClientKeyCertificate ?? null;
  }

  // Group maps resolve an LDAP group by CN under this base, so mapping groups needs one.
  assertGroupSearchConfigured(): void {
    if (!this.record.groupSearchBase) {
      throw new RuleViolationError({
        message: "Configure a group search base in your LDAP configuration in order to proceed."
      });
    }
  }

  // Unset fields keep their value; null removes a client certificate or key. The result must still pair them.
  reconfigure(patch: Partial<TLdapConfigSettings>): void {
    const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    const next = { ...this.record, ...defined };
    assertMtlsPaired(next);
    this.record = next;
  }

  toJSON(): TLdapConfigRecord {
    return { ...this.record };
  }
}
