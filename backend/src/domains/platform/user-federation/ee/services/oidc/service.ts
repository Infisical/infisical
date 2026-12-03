import { OrganizationActionScope, TOidcConfigs } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionSsoActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { SsoProvider } from "@app/lib/types";

import { TOrgSsoSettingsService } from "../../../ce/services/org-sso-settings/service";
import { OidcConfig, TOidcConfigSettings } from "../../models/oidc-config";
import {
  SsoConfigChange,
  TOidcClient,
  TOidcConfigStore,
  TSmtpHealth,
  TSsoConfigMetrics,
  TSubjectTokenClient,
  TUserFederationEeStores
} from "../dependencies";
import { SsoConfigGuards } from "../helpers/sso-config-guards";

export type TOidcConfigInput = Omit<TOidcConfigSettings, "encryptedOidcClientId" | "encryptedOidcClientSecret"> & {
  clientId: string;
  clientSecret: string;
};

// The stored row, with the org's name for the audit log.
export type TOidcConfigResult = TOidcConfigs & { organizationName: string };

// What an admin sees: the settings with the client credentials decrypted.
export type TOidcConfigView = Pick<
  TOidcConfigs,
  | "id"
  | "issuer"
  | "authorizationEndpoint"
  | "configurationType"
  | "discoveryURL"
  | "jwksUri"
  | "tokenEndpoint"
  | "userinfoEndpoint"
  | "orgId"
  | "isActive"
  | "allowedEmailDomains"
  | "manageGroupMemberships"
  | "jwtSignatureAlgorithm"
  | "mfaClaimName"
  | "mfaAmrValues"
> & { clientId: string; clientSecret: string };

export type TOidcService = {
  // Whether the org's active OIDC config syncs group memberships from the identity provider, in which case members
  // are added to and removed from its groups only there.
  managesGroupMemberships(orgId: string): Promise<boolean>;
  // The emails the org's active config would refuse by its allowed email domains.
  findEmailsRefusedByOidc(orgId: string, emails: string[]): Promise<string[]>;
  getConfig(actor: TActorContext): Promise<TOidcConfigView>;
  createConfig(input: { actor: TActorContext } & TOidcConfigInput): Promise<TOidcConfigResult>;
  updateConfig(
    input: { actor: TActorContext } & Partial<TOidcConfigInput>
  ): Promise<TOidcConfigResult & { ssoEnforcementDisabled: boolean }>;
  deleteConfig(actor: TActorContext): Promise<TOidcConfigResult>;
  // Why the org's OIDC config cannot verify the tokens an application exchanges (none, or turned off), for the admin
  // setting the application up. Null when it can.
  findSubjectTokenVerificationBlocker(orgId: string): Promise<string | null>;
  // The subject of a token the org's OIDC issuer signed for this audience. A token that fails is an
  // AuthenticationRefusedError; a config or provider that cannot verify it is an ExternalSystemError.
  verifySubjectToken(input: {
    orgId: string;
    subjectToken: string;
    expectedAudience: string;
  }): Promise<{ subject: string; issuer: string }>;
};

// An update or delete writes from what it read, so it reads the primary, not a replica that may lag the last write.
const PRIMARY = { readFrom: ReadFrom.Primary };

const configNotFound = (orgId: string) =>
  new EntityNotFoundError({ message: `OIDC configuration for organization with ID '${orgId}' not found` });

const orgNotFound = (orgId: string) =>
  new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });

const NO_OIDC_CONFIG_FOR_TOKEN_EXCHANGE =
  "Token exchange verifies user tokens against your organization's OIDC SSO issuer, and your organization has no OIDC SSO configuration. Set one up under Settings > SSO & Provisioning first.";

const OIDC_DISABLED_FOR_TOKEN_EXCHANGE =
  "Token exchange verifies user tokens against your organization's OIDC SSO issuer, and your organization's OIDC SSO is disabled. Enable it under Settings > SSO & Provisioning first.";

const subjectTokenVerificationBlocker = (config: OidcConfig | null): string | null => {
  if (!config) return NO_OIDC_CONFIG_FOR_TOKEN_EXCHANGE;
  if (!config.isActive) return OIDC_DISABLED_FOR_TOKEN_EXCHANGE;
  return null;
};

const GOOGLE_SSO_ENFORCED =
  "You cannot enable OIDC SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable OIDC SSO.";

export class OidcService implements TOidcService {
  constructor(
    private readonly oidcConfigStore: TOidcConfigStore,
    private readonly transactionRunner: TTransactionRunner<TUserFederationEeStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">,
    private readonly orgSsoSettingsService: Pick<TOrgSsoSettingsService, "within">,
    private readonly guards: SsoConfigGuards,
    private readonly metrics: TSsoConfigMetrics,
    private readonly oidcClient: Pick<TOidcClient, "assertUrlAllowed">,
    private readonly smtpHealth: TSmtpHealth,
    private readonly subjectTokenClient: TSubjectTokenClient
  ) {}

  async managesGroupMemberships(orgId: string): Promise<boolean> {
    const config = await this.oidcConfigStore.findActiveByOrgId(orgId);
    return Boolean(config?.managesGroupMemberships);
  }

  async findEmailsRefusedByOidc(orgId: string, emails: string[]): Promise<string[]> {
    const config = await this.oidcConfigStore.findActiveByOrgId(orgId);
    return config ? emails.filter((email) => !config.allowsEmail(email)) : [];
  }

  async findSubjectTokenVerificationBlocker(orgId: string): Promise<string | null> {
    return subjectTokenVerificationBlocker(await this.oidcConfigStore.findByOrgId(orgId));
  }

  async verifySubjectToken({
    orgId,
    subjectToken,
    expectedAudience
  }: {
    orgId: string;
    subjectToken: string;
    expectedAudience: string;
  }): Promise<{ subject: string; issuer: string }> {
    const config = await this.oidcConfigStore.findByOrgId(orgId);
    const blocker = subjectTokenVerificationBlocker(config);
    if (blocker || !config) throw new ExternalSystemError({ message: blocker ?? NO_OIDC_CONFIG_FOR_TOKEN_EXCHANGE });

    return this.subjectTokenClient.verify({ issuerConfig: config.toJSON(), subjectToken, expectedAudience });
  }

  async getConfig(actor: TActorContext): Promise<TOidcConfigView> {
    const orgId = actor.org.id;
    const config = await this.oidcConfigStore.findByOrgId(orgId);
    if (!config) throw new EntityNotFoundError({ message: "Failed to find OIDC SSO data" });

    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Read, subject: OrgPermissionSubjects.Sso });

    const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: config.orgId
    });
    const decrypt = (cipherTextBlob: Buffer | null) => (cipherTextBlob ? decryptor({ cipherTextBlob }).toString() : "");
    const record = config.toJSON();

    return {
      id: record.id,
      issuer: record.issuer,
      authorizationEndpoint: record.authorizationEndpoint,
      configurationType: record.configurationType,
      discoveryURL: record.discoveryURL,
      jwksUri: record.jwksUri,
      tokenEndpoint: record.tokenEndpoint,
      userinfoEndpoint: record.userinfoEndpoint,
      orgId: record.orgId,
      isActive: record.isActive,
      allowedEmailDomains: record.allowedEmailDomains,
      clientId: decrypt(record.encryptedOidcClientId),
      clientSecret: decrypt(record.encryptedOidcClientSecret),
      manageGroupMemberships: record.manageGroupMemberships,
      jwtSignatureAlgorithm: record.jwtSignatureAlgorithm,
      mfaClaimName: record.mfaClaimName,
      mfaAmrValues: record.mfaAmrValues
    };
  }

  async createConfig({
    actor,
    clientId,
    clientSecret,
    ...settings
  }: { actor: TActorContext } & TOidcConfigInput): Promise<TOidcConfigResult> {
    const orgId = actor.org.id;
    const org = await this.guards.findOrg(orgId);
    if (!org) throw orgNotFound(orgId);

    const plan = await this.licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.OidcSso)) {
      throw new RuleViolationError({
        message:
          "Failed to create OIDC SSO configuration due to plan restriction. Upgrade plan to update SSO configuration."
      });
    }

    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Create, subject: OrgPermissionSubjects.Sso });

    await this.guards.assertVerifiedEmailDomain(orgId);
    if (org.isGoogleSsoEnforced && settings.isActive) throw new RuleViolationError({ message: GOOGLE_SSO_ENFORCED });
    if (settings.isActive) await this.guards.assertCanActivate(orgId, SsoProvider.Oidc);
    await this.assertEndpointsAllowed(settings);

    const { encryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    const encrypt = (value: string) => encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;

    const created = await this.oidcConfigStore.insert(
      OidcConfig.create({
        orgId,
        ...settings,
        encryptedOidcClientId: encrypt(clientId),
        encryptedOidcClientSecret: encrypt(clientSecret)
      })
    );
    this.metrics.recordConfigChange({ provider: SsoProvider.Oidc, action: SsoConfigChange.Create, orgId });
    return { ...created.toJSON(), organizationName: org.name };
  }

  async updateConfig({
    actor,
    clientId,
    clientSecret,
    ...settings
  }: { actor: TActorContext } & Partial<TOidcConfigInput>): Promise<
    TOidcConfigResult & { ssoEnforcementDisabled: boolean }
  > {
    const orgId = actor.org.id;
    const org = await this.guards.findOrg(orgId);
    if (!org) throw orgNotFound(orgId);

    const plan = await this.licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.OidcSso)) {
      throw new RuleViolationError({
        message:
          "Failed to update OIDC SSO configuration due to plan restriction. Upgrade plan to update SSO configuration."
      });
    }

    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Edit, subject: OrgPermissionSubjects.Sso });

    const config = await this.oidcConfigStore.findByOrgId(orgId, PRIMARY);
    if (!config) throw configNotFound(orgId);
    if (org.isGoogleSsoEnforced && settings.isActive) throw new RuleViolationError({ message: GOOGLE_SSO_ENFORCED });
    if (settings.isActive && !config.isActive) await this.guards.assertCanActivate(orgId, SsoProvider.Oidc);

    const { encryptor, decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });

    // Members it provisions are sent mail, so an active config needs a working SMTP server.
    if (settings.isActive && !(await this.smtpHealth.verify())) {
      throw new RuleViolationError({
        message:
          "Cannot enable OIDC when there are issues with the instance's SMTP configuration. Verify the instance's SMTP settings and try again."
      });
    }
    await this.assertEndpointsAllowed(settings);

    const encrypt = (value: string | undefined) =>
      value === undefined ? undefined : encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
    const decrypt = (cipherTextBlob: Buffer | null) => (cipherTextBlob ? decryptor({ cipherTextBlob }).toString() : "");
    const changed = (next: string | undefined, current: Buffer) => next !== undefined && next !== decrypt(current);

    const { enforcementMustBeDisabled } = config.reconfigure(
      {
        ...settings,
        encryptedOidcClientId: encrypt(clientId),
        encryptedOidcClientSecret: encrypt(clientSecret)
      },
      {
        secretsChanged:
          changed(clientId, config.encryptedClientId) || changed(clientSecret, config.encryptedClientSecret)
      }
    );

    const { saved, ssoEnforcementDisabled } = await this.transactionRunner.run(async ({ stores, tx }) => ({
      saved: await stores.oidcConfigStore.saveConfiguration(config),
      ssoEnforcementDisabled:
        enforcementMustBeDisabled && (await this.orgSsoSettingsService.within(tx).disableEnforcement(orgId))
    }));
    if (!saved) throw configNotFound(orgId);

    this.metrics.recordConfigChange({ provider: SsoProvider.Oidc, action: SsoConfigChange.Update, orgId });
    return { ...saved.toJSON(), organizationName: org.name, ssoEnforcementDisabled };
  }

  async deleteConfig(actor: TActorContext): Promise<TOidcConfigResult> {
    const orgId = actor.org.id;
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Delete, subject: OrgPermissionSubjects.Sso });

    const config = await this.oidcConfigStore.findByOrgId(orgId, PRIMARY);
    if (!config) throw configNotFound(orgId);
    const org = await this.guards.findOrg(orgId);

    // Enforcement and SCIM need an active SSO config. An inactive one may sit beside another method's active
    // config, whose enforcement must stay.
    const deleted = await this.transactionRunner.run(async ({ stores, tx }) => {
      const removed = await stores.oidcConfigStore.delete(config.id);
      if (config.isActive) await this.orgSsoSettingsService.within(tx).disableEnforcement(orgId);
      return removed;
    });
    if (!deleted) throw configNotFound(orgId);

    this.metrics.recordConfigChange({ provider: SsoProvider.Oidc, action: SsoConfigChange.Delete, orgId });
    return { ...deleted.toJSON(), organizationName: org?.name ?? "" };
  }

  private async assertEndpointsAllowed(
    settings: Pick<Partial<TOidcConfigSettings>, "discoveryURL" | "jwksUri" | "tokenEndpoint" | "userinfoEndpoint">
  ): Promise<void> {
    for (const url of [settings.discoveryURL, settings.jwksUri, settings.tokenEndpoint, settings.userinfoEndpoint]) {
      // eslint-disable-next-line no-await-in-loop
      if (url) await this.oidcClient.assertUrlAllowed(url);
    }
  }
}
