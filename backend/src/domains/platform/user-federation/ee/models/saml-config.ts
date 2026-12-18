import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { asDate } from "@app/lib/fn/dates";
import { isPatchValueChanged } from "@app/lib/fn/undefined";

import { SamlProviders } from "./sso-config-fields";

export type TSamlConfigRecord = {
  id: string;
  orgId: string;
  authProvider: string;
  isActive: boolean;
  enableGroupSync: boolean;
  mfaSignalAttribute?: string | null;
  mfaAuthnContexts?: string[] | null;
  mfaAttributeValues?: string[] | null;
  encryptedSamlEntryPoint: Buffer;
  encryptedSamlIssuer: Buffer;
  encryptedSamlCertificate: Buffer;
  lastUsed?: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

// What an admin sets. The entry point, issuer and certificate arrive encrypted under the org's data key.
export type TSamlConfigSettings = {
  authProvider: SamlProviders;
  isActive: boolean;
  enableGroupSync?: boolean;
  mfaSignalAttribute?: string | null;
  mfaAuthnContexts?: string[] | null;
  mfaAttributeValues?: string[] | null;
  encryptedSamlEntryPoint: Buffer;
  encryptedSamlIssuer: Buffer;
  encryptedSamlCertificate: Buffer;
};

// Only these providers send group claims Infisical reads.
const GROUP_SYNC_SUPPORTED_PROVIDERS: string[] = [SamlProviders.GOOGLE_SAML];

const CERTIFICATE_REQUIRED =
  "A certificate is required to activate SAML SSO. Add your identity provider's X.509 certificate and try again.";
const GROUP_SYNC_UNSUPPORTED = "Group sync is not supported for this SAML provider.";

// An org's SAML sign-in. One per org; at most one SSO method of an org is active at a time.
export class SamlConfig {
  private lastUsedReset = false;

  private constructor(
    readonly id: string,
    readonly orgId: string,
    private provider: string,
    private active: boolean,
    private enableGroupSync: boolean,
    private mfaSignalAttribute: string | null | undefined,
    private mfaAuthnContexts: string[] | null | undefined,
    private mfaAttributeValues: string[] | null | undefined,
    private encryptedSamlEntryPoint: Buffer,
    private encryptedSamlIssuer: Buffer,
    private encryptedSamlCertificate: Buffer,
    private lastUsedAt: Date | null | undefined,
    private readonly createdAt: Date,
    private readonly updatedAt: Date
  ) {}

  // hasCertificate: whether the certificate is non-empty, which only the caller can tell before encrypting. An inactive
  // draft may lack one: the UI creates it to get the config ID the ACS URL is built from, which the admin needs before
  // their identity provider issues the certificate.
  static assertCertificateFor({ isActive, hasCertificate }: { isActive: boolean; hasCertificate: boolean }): void {
    if (isActive && !hasCertificate) throw new RuleViolationError({ message: CERTIFICATE_REQUIRED });
  }

  static create(
    { orgId, ...settings }: { orgId: string } & TSamlConfigSettings,
    { hasCertificate }: { hasCertificate: boolean },
    now: Date = new Date()
  ): SamlConfig {
    SamlConfig.assertCertificateFor({ isActive: settings.isActive, hasCertificate });
    if (settings.enableGroupSync && !GROUP_SYNC_SUPPORTED_PROVIDERS.includes(settings.authProvider)) {
      throw new RuleViolationError({ message: GROUP_SYNC_UNSUPPORTED });
    }
    return SamlConfig.restore({
      id: randomUUID(),
      orgId,
      authProvider: settings.authProvider,
      isActive: settings.isActive,
      enableGroupSync: settings.enableGroupSync ?? false,
      mfaSignalAttribute: settings.mfaSignalAttribute ?? null,
      mfaAuthnContexts: settings.mfaAuthnContexts ?? null,
      mfaAttributeValues: settings.mfaAttributeValues ?? null,
      encryptedSamlEntryPoint: settings.encryptedSamlEntryPoint,
      encryptedSamlIssuer: settings.encryptedSamlIssuer,
      encryptedSamlCertificate: settings.encryptedSamlCertificate,
      lastUsed: null,
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TSamlConfigRecord): SamlConfig {
    return new SamlConfig(
      record.id,
      record.orgId,
      record.authProvider,
      record.isActive,
      record.enableGroupSync,
      record.mfaSignalAttribute,
      record.mfaAuthnContexts,
      record.mfaAttributeValues,
      record.encryptedSamlEntryPoint,
      record.encryptedSamlIssuer,
      record.encryptedSamlCertificate,
      asDate(record.lastUsed),
      asDate(record.createdAt),
      asDate(record.updatedAt)
    );
  }

  get authProvider(): string {
    return this.provider;
  }

  get isActive(): boolean {
    return this.active;
  }

  get lastUsed(): Date | null {
    return this.lastUsedAt ?? null;
  }

  // Enforcing SSO needs a sign-in through this config first, so a broken config can't lock everyone out.
  get hasBeenUsed(): boolean {
    return Boolean(this.lastUsedAt);
  }

  // Whether sign-ins sync the user's groups. The caller still checks the plan includes groups.
  get syncsGroups(): boolean {
    return this.enableGroupSync;
  }

  get encryptedEntryPoint(): Buffer {
    return this.encryptedSamlEntryPoint;
  }

  get encryptedIssuer(): Buffer {
    return this.encryptedSamlIssuer;
  }

  get encryptedCertificate(): Buffer {
    return this.encryptedSamlCertificate;
  }

  get isLastUsedReset(): boolean {
    return this.lastUsedReset;
  }

  // Unset fields keep their value. secretsChanged says whether the entry point, issuer or certificate differ from the
  // stored ones, and hasCertificate whether the resulting certificate is non-empty; only the caller can tell, after
  // decrypting. A changed connection must be signed in through again before SSO can be enforced, and enforcement
  // already on has to be turned off so nobody is locked out by a broken config.
  reconfigure(
    patch: Partial<TSamlConfigSettings>,
    { secretsChanged, hasCertificate }: { secretsChanged: boolean; hasCertificate: boolean }
  ): { connectionChanged: boolean; enforcementMustBeDisabled: boolean } {
    const wasActive = this.active;
    const authProvider = patch.authProvider ?? this.provider;
    if (patch.enableGroupSync && !GROUP_SYNC_SUPPORTED_PROVIDERS.includes(authProvider)) {
      throw new RuleViolationError({ message: GROUP_SYNC_UNSUPPORTED });
    }
    if ((patch.isActive ?? this.active) && !hasCertificate) {
      throw new RuleViolationError({ message: CERTIFICATE_REQUIRED });
    }

    const connectionChanged =
      secretsChanged ||
      (
        [
          [patch.authProvider, this.provider],
          [patch.isActive, this.active],
          [patch.enableGroupSync, this.enableGroupSync]
        ] as [unknown, unknown][]
      ).some(([next, now]) => isPatchValueChanged(next, now));

    this.provider = authProvider;
    this.active = patch.isActive ?? this.active;
    this.enableGroupSync = patch.enableGroupSync ?? this.enableGroupSync;
    if (patch.mfaSignalAttribute !== undefined) this.mfaSignalAttribute = patch.mfaSignalAttribute;
    if (patch.mfaAuthnContexts !== undefined) this.mfaAuthnContexts = patch.mfaAuthnContexts;
    if (patch.mfaAttributeValues !== undefined) this.mfaAttributeValues = patch.mfaAttributeValues;
    this.encryptedSamlEntryPoint = patch.encryptedSamlEntryPoint ?? this.encryptedSamlEntryPoint;
    this.encryptedSamlIssuer = patch.encryptedSamlIssuer ?? this.encryptedSamlIssuer;
    this.encryptedSamlCertificate = patch.encryptedSamlCertificate ?? this.encryptedSamlCertificate;
    if (connectionChanged) this.lastUsedAt = null;
    // Moving to a provider that sends no group claims turns off group sync left on from the previous one.
    if (this.enableGroupSync && !GROUP_SYNC_SUPPORTED_PROVIDERS.includes(authProvider)) {
      this.enableGroupSync = false;
    }
    this.lastUsedReset = this.lastUsedReset || connectionChanged;
    return { connectionChanged, enforcementMustBeDisabled: connectionChanged && wasActive };
  }

  recordUse(now: Date = new Date()): void {
    this.lastUsedAt = now;
  }

  toJSON(): TSamlConfigRecord {
    return {
      id: this.id,
      orgId: this.orgId,
      authProvider: this.provider,
      isActive: this.active,
      enableGroupSync: this.enableGroupSync,
      mfaSignalAttribute: this.mfaSignalAttribute,
      mfaAuthnContexts: this.mfaAuthnContexts,
      mfaAttributeValues: this.mfaAttributeValues,
      encryptedSamlEntryPoint: this.encryptedSamlEntryPoint,
      encryptedSamlIssuer: this.encryptedSamlIssuer,
      encryptedSamlCertificate: this.encryptedSamlCertificate,
      lastUsed: this.lastUsedAt,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
