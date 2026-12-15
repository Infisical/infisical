import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { asDate } from "@app/lib/fn/dates";
import { isPatchValueChanged } from "@app/lib/fn/undefined";

export type TLdapConfigRecord = {
  id: string;
  orgId: string;
  isActive: boolean;
  url: string;
  searchBase: string;
  searchFilter: string;
  groupSearchBase: string;
  groupSearchFilter: string;
  uniqueUserAttribute: string;
  encryptedLdapBindDN: Buffer;
  encryptedLdapBindPass: Buffer;
  encryptedLdapCaCertificate?: Buffer | null;
  encryptedLdapClientCertificate?: Buffer | null;
  encryptedLdapClientKeyCertificate?: Buffer | null;
  lastUsed?: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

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

  private constructor(
    readonly id: string,
    readonly orgId: string,
    private active: boolean,
    private serverUrl: string,
    private searchBase: string,
    private searchFilter: string,
    private groupBase: string,
    private groupSearchFilter: string,
    private uniqueUserAttribute: string,
    private encryptedLdapBindDN: Buffer,
    private encryptedLdapBindPass: Buffer,
    private encryptedLdapCaCertificate: Buffer | null | undefined,
    private encryptedLdapClientCertificate: Buffer | null | undefined,
    private encryptedLdapClientKeyCertificate: Buffer | null | undefined,
    private lastUsedAt: Date | null,
    private readonly createdAt: Date,
    private readonly updatedAt: Date
  ) {}

  static create({ orgId, ...settings }: { orgId: string } & TLdapConfigSettings, now: Date = new Date()): LdapConfig {
    LdapConfig.assertMtlsPaired({
      clientCertificate: settings.encryptedLdapClientCertificate ?? null,
      clientKeyCertificate: settings.encryptedLdapClientKeyCertificate ?? null
    });
    return LdapConfig.restore({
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
      lastUsed: null,
      createdAt: now,
      updatedAt: now
    });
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
    return new LdapConfig(
      record.id,
      record.orgId,
      record.isActive,
      record.url,
      record.searchBase,
      record.searchFilter,
      record.groupSearchBase,
      record.groupSearchFilter,
      record.uniqueUserAttribute,
      record.encryptedLdapBindDN,
      record.encryptedLdapBindPass,
      record.encryptedLdapCaCertificate,
      record.encryptedLdapClientCertificate,
      record.encryptedLdapClientKeyCertificate,
      record.lastUsed ? asDate(record.lastUsed) : null,
      asDate(record.createdAt),
      asDate(record.updatedAt)
    );
  }

  get isActive(): boolean {
    return this.active;
  }

  get lastUsed(): Date | null {
    return this.lastUsedAt ?? null;
  }

  get isLastUsedReset(): boolean {
    return this.lastUsedReset;
  }

  get url(): string {
    return this.serverUrl;
  }

  get groupSearchBase(): string {
    return this.groupBase;
  }

  get encryptedBindDN(): Buffer {
    return this.encryptedLdapBindDN;
  }

  get encryptedBindPass(): Buffer {
    return this.encryptedLdapBindPass;
  }

  get encryptedCaCertificate(): Buffer | null {
    return this.encryptedLdapCaCertificate ?? null;
  }

  get encryptedClientCertificate(): Buffer | null {
    return this.encryptedLdapClientCertificate ?? null;
  }

  get encryptedClientKeyCertificate(): Buffer | null {
    return this.encryptedLdapClientKeyCertificate ?? null;
  }

  // Group maps resolve an LDAP group by CN under this base, so mapping groups needs one.
  assertGroupSearchConfigured(): void {
    if (!this.groupBase) {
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
    const wasActive = this.active;
    const connectionChanged =
      credentialsChanged ||
      (
        [
          [patch.isActive, this.active],
          [patch.url, this.serverUrl],
          [patch.searchBase, this.searchBase],
          [patch.searchFilter, this.searchFilter],
          [patch.uniqueUserAttribute, this.uniqueUserAttribute]
        ] as [unknown, unknown][]
      ).some(([next, now]) => isPatchValueChanged(next, now));

    const clientCertificate =
      patch.encryptedLdapClientCertificate === undefined
        ? this.encryptedLdapClientCertificate
        : patch.encryptedLdapClientCertificate;
    const clientKeyCertificate =
      patch.encryptedLdapClientKeyCertificate === undefined
        ? this.encryptedLdapClientKeyCertificate
        : patch.encryptedLdapClientKeyCertificate;
    LdapConfig.assertMtlsPaired({ clientCertificate, clientKeyCertificate });

    this.active = patch.isActive ?? this.active;
    this.serverUrl = patch.url ?? this.serverUrl;
    this.searchBase = patch.searchBase ?? this.searchBase;
    this.searchFilter = patch.searchFilter ?? this.searchFilter;
    this.groupBase = patch.groupSearchBase ?? this.groupBase;
    this.groupSearchFilter = patch.groupSearchFilter ?? this.groupSearchFilter;
    this.uniqueUserAttribute = patch.uniqueUserAttribute ?? this.uniqueUserAttribute;
    this.encryptedLdapBindDN = patch.encryptedLdapBindDN ?? this.encryptedLdapBindDN;
    this.encryptedLdapBindPass = patch.encryptedLdapBindPass ?? this.encryptedLdapBindPass;
    if (patch.encryptedLdapCaCertificate !== undefined)
      this.encryptedLdapCaCertificate = patch.encryptedLdapCaCertificate;
    this.encryptedLdapClientCertificate = clientCertificate;
    this.encryptedLdapClientKeyCertificate = clientKeyCertificate;
    if (connectionChanged) this.lastUsedAt = null;
    this.lastUsedReset = this.lastUsedReset || connectionChanged;
    return { connectionChanged, enforcementMustBeDisabled: connectionChanged && wasActive };
  }

  recordUse(now: Date = new Date()): void {
    this.lastUsedAt = now;
  }

  toJSON(): TLdapConfigRecord {
    return {
      id: this.id,
      orgId: this.orgId,
      isActive: this.active,
      url: this.serverUrl,
      searchBase: this.searchBase,
      searchFilter: this.searchFilter,
      groupSearchBase: this.groupBase,
      groupSearchFilter: this.groupSearchFilter,
      uniqueUserAttribute: this.uniqueUserAttribute,
      encryptedLdapBindDN: this.encryptedLdapBindDN,
      encryptedLdapBindPass: this.encryptedLdapBindPass,
      encryptedLdapCaCertificate: this.encryptedLdapCaCertificate,
      encryptedLdapClientCertificate: this.encryptedLdapClientCertificate,
      encryptedLdapClientKeyCertificate: this.encryptedLdapClientKeyCertificate,
      lastUsed: this.lastUsedAt,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
