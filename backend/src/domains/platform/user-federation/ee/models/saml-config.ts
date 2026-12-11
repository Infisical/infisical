import { randomUUID } from "node:crypto";

import { TSamlConfigs } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { asDate } from "@app/lib/fn/dates";
import { isPatchValueChanged } from "@app/lib/fn/undefined";

import { SamlProviders } from "./sso-config-fields";

export type TSamlConfigRecord = TSamlConfigs;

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

  private constructor(private record: TSamlConfigRecord) {}

  // hasCertificate: whether the certificate is non-empty, which only the caller can tell before encrypting. An inactive
  // draft may lack one: the admin needs its ID for the ACS URL before the identity provider issues the certificate.
  // Inactive drafts may omit the certificate: the UI creates one to get the config ID the ACS URL is built from, which
  // the admin needs before their identity provider issues the certificate.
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
    return new SamlConfig({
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
      encryptedEntryPoint: null,
      entryPointIV: null,
      entryPointTag: null,
      encryptedIssuer: null,
      issuerIV: null,
      issuerTag: null,
      encryptedCert: null,
      certIV: null,
      certTag: null,
      lastUsed: null,
      createdAt: now,
      updatedAt: now
    });
  }

  static restore(record: TSamlConfigRecord): SamlConfig {
    return new SamlConfig({
      ...record,
      lastUsed: asDate(record.lastUsed),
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

  get authProvider(): string {
    return this.record.authProvider;
  }

  get isActive(): boolean {
    return this.record.isActive;
  }

  get lastUsed(): Date | null {
    return this.record.lastUsed ?? null;
  }

  // Enforcing SSO needs a sign-in through this config first, so a broken config can't lock everyone out.
  get hasBeenUsed(): boolean {
    return Boolean(this.record.lastUsed);
  }

  // Whether sign-ins sync the user's groups. The caller still checks the plan includes groups.
  get syncsGroups(): boolean {
    return this.record.enableGroupSync;
  }

  get encryptedEntryPoint(): Buffer {
    return this.record.encryptedSamlEntryPoint;
  }

  get encryptedIssuer(): Buffer {
    return this.record.encryptedSamlIssuer;
  }

  get encryptedCertificate(): Buffer {
    return this.record.encryptedSamlCertificate;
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
    const current = this.record;
    const authProvider = patch.authProvider ?? current.authProvider;
    if (patch.enableGroupSync && !GROUP_SYNC_SUPPORTED_PROVIDERS.includes(authProvider)) {
      throw new RuleViolationError({ message: GROUP_SYNC_UNSUPPORTED });
    }
    if ((patch.isActive ?? current.isActive) && !hasCertificate) {
      throw new RuleViolationError({ message: CERTIFICATE_REQUIRED });
    }

    const connectionChanged =
      secretsChanged ||
      (
        [
          [patch.authProvider, current.authProvider],
          [patch.isActive, current.isActive],
          [patch.enableGroupSync, current.enableGroupSync]
        ] as [unknown, unknown][]
      ).some(([next, now]) => isPatchValueChanged(next, now));

    const defined = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    this.record = { ...current, ...defined, ...(connectionChanged ? { lastUsed: null } : {}) };
    // Moving to a provider that sends no group claims turns off group sync left on from the previous one.
    if (this.record.enableGroupSync && !GROUP_SYNC_SUPPORTED_PROVIDERS.includes(authProvider)) {
      this.record.enableGroupSync = false;
    }
    this.lastUsedReset = this.lastUsedReset || connectionChanged;
    return { connectionChanged, enforcementMustBeDisabled: connectionChanged && current.isActive };
  }

  recordUse(now: Date = new Date()): void {
    this.record = { ...this.record, lastUsed: now };
  }

  toJSON(): TSamlConfigRecord {
    return { ...this.record };
  }
}
