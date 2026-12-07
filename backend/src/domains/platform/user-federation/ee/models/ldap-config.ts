import { randomUUID } from "node:crypto";

import { TLdapConfigs } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { asDate } from "@app/lib/fn/dates";
import { isPatchValueChanged } from "@app/lib/fn/undefined";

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

// An org's LDAP sign-in. One per org; at most one SSO method of an org is active at a time. Like SAML and OIDC it
// records its last sign-in, which enforcing SSO through it requires.
export class LdapConfig {
  private lastUsedReset = false;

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
      lastUsed: null,
      createdAt: now,
      updatedAt: now
    };
    LdapConfig.assertMtlsPaired({
      clientCertificate: record.encryptedLdapClientCertificate,
      clientKeyCertificate: record.encryptedLdapClientKeyCertificate
    });
    return new LdapConfig(record);
  }

  // Plain or encrypted, a client certificate and its key come together or not at all.
  static assertMtlsPaired({
    clientCertificate,
    clientKeyCertificate
  }: {
    clientCertificate?: unknown;
    clientKeyCertificate?: unknown;
  }): void {
    if (Boolean(clientCertificate) !== Boolean(clientKeyCertificate)) {
      throw new RuleViolationError({
        message: "clientCertificate and clientKeyCertificate must be provided together for mTLS."
      });
    }
  }

  static restore(record: TLdapConfigRecord): LdapConfig {
    return new LdapConfig({
      ...record,
      lastUsed: record.lastUsed ? asDate(record.lastUsed) : null,
      createdAt: asDate(record.createdAt),
      updatedAt: asDate(record.updatedAt)
    });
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

  get lastUsed(): Date | null {
    return this.record.lastUsed ?? null;
  }

  get isLastUsedReset(): boolean {
    return this.lastUsedReset;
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
  // credentialsChanged says whether the bind DN, bind password or a certificate differ from the stored ones, which only
  // the caller can tell after decrypting. A changed connection must be signed in through again before SSO can be
  // enforced, and enforcement already on has to be turned off so nobody is locked out by a broken config. Group search
  // fields change which groups sync, not whether anyone can sign in, so they never count.
  reconfigure(
    patch: Partial<TLdapConfigSettings>,
    { credentialsChanged }: { credentialsChanged: boolean }
  ): { connectionChanged: boolean; enforcementMustBeDisabled: boolean } {
    const current = this.record;
    const connectionChanged =
      credentialsChanged ||
      (
        [
          [patch.isActive, current.isActive],
          [patch.url, current.url],
          [patch.searchBase, current.searchBase],
          [patch.searchFilter, current.searchFilter],
          [patch.uniqueUserAttribute, current.uniqueUserAttribute]
        ] as [unknown, unknown][]
      ).some(([next, now]) => isPatchValueChanged(next, now));

    const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    const next = { ...current, ...defined, ...(connectionChanged ? { lastUsed: null } : {}) };
    LdapConfig.assertMtlsPaired({
      clientCertificate: next.encryptedLdapClientCertificate,
      clientKeyCertificate: next.encryptedLdapClientKeyCertificate
    });
    this.record = next;
    this.lastUsedReset = this.lastUsedReset || connectionChanged;
    return { connectionChanged, enforcementMustBeDisabled: connectionChanged && current.isActive };
  }

  recordUse(now: Date = new Date()): void {
    this.record = { ...this.record, lastUsed: now };
  }

  toJSON(): TLdapConfigRecord {
    return { ...this.record };
  }
}
