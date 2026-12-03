import { OrganizationActionScope, TSamlConfigs } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionSsoActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { SamlProviders } from "@app/ee/services/saml-config/saml-config-types";
import { SsoProvider } from "@app/lib/types";

import { TOrgSsoSettingsService } from "../../../ce/services/org-sso-settings/service";
import { SamlConfig } from "../../models/saml-config";
import { SsoConfigChange, TSamlConfigStore, TSsoConfigMetrics, TUserFederationEeStores } from "../dependencies";
import { SsoConfigGuards } from "../helpers/sso-config-guards";

export type TSamlConfigInput = {
  authProvider: SamlProviders;
  isActive: boolean;
  entryPoint: string;
  issuer: string;
  idpCert: string;
  enableGroupSync?: boolean;
  mfaSignalAttribute?: string | null;
  mfaAuthnContexts?: string[] | null;
  mfaAttributeValues?: string[] | null;
};

// The stored row, with the org's name for the audit log.
export type TSamlConfigResult = TSamlConfigs & { organizationName: string };

// What an admin sees: the decrypted settings and the values to enter in the identity provider.
export type TSamlConfigView = {
  id: string;
  organization: string;
  orgId: string;
  authProvider: string;
  isActive: boolean;
  entryPoint: string;
  issuer: string;
  cert: string;
  lastUsed: Date | null;
  enableGroupSync: boolean;
  mfaSignalAttribute: string | null | undefined;
  mfaAuthnContexts: string[] | null | undefined;
  mfaAttributeValues: string[] | null | undefined;
  acsUrl: string;
  spEntityId: string;
};

export type TSamlService = {
  getConfig(actor: TActorContext): Promise<TSamlConfigView>;
  createConfig(input: { actor: TActorContext } & TSamlConfigInput): Promise<TSamlConfigResult>;
  updateConfig(
    input: { actor: TActorContext } & Partial<TSamlConfigInput>
  ): Promise<TSamlConfigResult & { ssoEnforcementDisabled: boolean }>;
  deleteConfig(actor: TActorContext): Promise<TSamlConfigResult>;
};

// An update or delete writes from what it read, so it reads the primary, not a replica that may lag the last write.
const PRIMARY = { readFrom: ReadFrom.Primary };

const configNotFound = (orgId: string) =>
  new EntityNotFoundError({ message: `SAML configuration for organization with ID '${orgId}' not found` });

const orgNotFound = (orgId: string) =>
  new EntityNotFoundError({ message: `Could not find organization with ID "${orgId}"` });

const assertGroupSyncInPlan = (enableGroupSync: boolean | undefined, hasGroups: boolean) => {
  if (enableGroupSync && !hasGroups) {
    throw new RuleViolationError({
      message: "Failed to enable SAML group sync due to plan restriction. Upgrade plan to enable group sync."
    });
  }
};

export class SamlService implements TSamlService {
  constructor(
    private readonly samlConfigStore: TSamlConfigStore,
    private readonly transactionRunner: TTransactionRunner<TUserFederationEeStores>,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">,
    private readonly orgSsoSettingsService: Pick<TOrgSsoSettingsService, "within">,
    private readonly guards: SsoConfigGuards,
    private readonly metrics: TSsoConfigMetrics,
    // SITE_URL: the identity provider posts assertions back to it.
    private readonly siteUrl: string | undefined
  ) {}

  async getConfig(actor: TActorContext): Promise<TSamlConfigView> {
    const orgId = actor.org.id;
    const config = await this.samlConfigStore.findByOrgId(orgId);
    if (!config) throw configNotFound(orgId);

    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId: config.orgId,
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
      organization: record.orgId,
      orgId: record.orgId,
      authProvider: record.authProvider,
      isActive: record.isActive,
      entryPoint: decrypt(record.encryptedSamlEntryPoint),
      issuer: decrypt(record.encryptedSamlIssuer),
      cert: decrypt(record.encryptedSamlCertificate),
      lastUsed: record.lastUsed ?? null,
      enableGroupSync: record.enableGroupSync,
      mfaSignalAttribute: record.mfaSignalAttribute,
      mfaAuthnContexts: record.mfaAuthnContexts,
      mfaAttributeValues: record.mfaAttributeValues,
      acsUrl: `${this.siteUrl}/api/v1/sso/saml2/${record.id}`,
      spEntityId: this.siteUrl || ""
    };
  }

  async createConfig({
    actor,
    idpCert,
    entryPoint,
    issuer,
    ...settings
  }: { actor: TActorContext } & TSamlConfigInput): Promise<TSamlConfigResult> {
    const orgId = actor.org.id;
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Create, subject: OrgPermissionSubjects.Sso });

    const plan = await this.licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.SamlSso)) {
      throw new RuleViolationError({
        message:
          "Failed to create SAML SSO configuration due to plan restriction. Upgrade plan to create SSO configuration."
      });
    }

    const org = await this.guards.findOrg(orgId);
    if (!org) throw orgNotFound(orgId);
    await this.guards.assertVerifiedEmailDomain(orgId);
    if (org.isGoogleSsoEnforced && settings.isActive) {
      throw new RuleViolationError({
        message:
          "You cannot enable SAML SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable SAML SSO."
      });
    }

    // The certificate and active-method refusals come before the group sync ones, the order the legacy route answered in.
    SamlConfig.assertCertificateFor({ isActive: settings.isActive, hasCertificate: Boolean(idpCert) });
    if (settings.isActive) await this.guards.assertCanActivate(orgId, SsoProvider.Saml);

    const { encryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    const encrypt = (value: string) => encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
    const config = SamlConfig.create(
      {
        orgId,
        ...settings,
        encryptedSamlEntryPoint: encrypt(entryPoint),
        encryptedSamlIssuer: encrypt(issuer),
        encryptedSamlCertificate: encrypt(idpCert)
      },
      { hasCertificate: Boolean(idpCert) }
    );
    assertGroupSyncInPlan(settings.enableGroupSync, plan.has(PlanFeature.Groups));

    const created = await this.samlConfigStore.insert(config);
    this.metrics.recordConfigChange({ provider: SsoProvider.Saml, action: SsoConfigChange.Create, orgId });
    return { ...created.toJSON(), organizationName: org.name };
  }

  async updateConfig({
    actor,
    idpCert,
    entryPoint,
    issuer,
    ...settings
  }: { actor: TActorContext } & Partial<TSamlConfigInput>): Promise<
    TSamlConfigResult & { ssoEnforcementDisabled: boolean }
  > {
    const orgId = actor.org.id;
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Edit, subject: OrgPermissionSubjects.Sso });

    const plan = await this.licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.SamlSso)) {
      throw new RuleViolationError({
        message:
          "Failed to update SAML SSO configuration due to plan restriction. Upgrade plan to update SSO configuration."
      });
    }

    const org = await this.guards.findOrg(orgId);
    if (!org) throw orgNotFound(orgId);
    const config = await this.samlConfigStore.findByOrgId(orgId, PRIMARY);
    if (!config) throw configNotFound(orgId);
    if (org.isGoogleSsoEnforced && settings.isActive) {
      throw new RuleViolationError({
        message:
          "Cannot enable SAML SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable SAML SSO."
      });
    }
    if (settings.isActive && !config.isActive) await this.guards.assertCanActivate(orgId, SsoProvider.Saml);

    const { encryptor, decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    const encrypt = (value: string | undefined) =>
      value === undefined ? undefined : encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
    const decrypt = (cipherTextBlob: Buffer | null) => (cipherTextBlob ? decryptor({ cipherTextBlob }).toString() : "");

    const current = {
      entryPoint: decrypt(config.encryptedEntryPoint),
      issuer: decrypt(config.encryptedIssuer),
      cert: decrypt(config.encryptedCertificate)
    };
    const changedSecret = (next: string | undefined, now: string) => next !== undefined && next !== now;
    const { enforcementMustBeDisabled } = config.reconfigure(
      {
        ...settings,
        encryptedSamlEntryPoint: encrypt(entryPoint),
        encryptedSamlIssuer: encrypt(issuer),
        encryptedSamlCertificate: encrypt(idpCert)
      },
      {
        secretsChanged:
          changedSecret(entryPoint, current.entryPoint) ||
          changedSecret(issuer, current.issuer) ||
          changedSecret(idpCert, current.cert),
        hasCertificate: Boolean(idpCert ?? current.cert)
      }
    );
    assertGroupSyncInPlan(settings.enableGroupSync, plan.has(PlanFeature.Groups));

    const { saved, ssoEnforcementDisabled } = await this.transactionRunner.run(async ({ stores, tx }) => ({
      saved: await stores.samlConfigStore.saveConfiguration(config),
      ssoEnforcementDisabled:
        enforcementMustBeDisabled && (await this.orgSsoSettingsService.within(tx).disableEnforcement(orgId))
    }));
    if (!saved) throw configNotFound(orgId);

    this.metrics.recordConfigChange({ provider: SsoProvider.Saml, action: SsoConfigChange.Update, orgId });
    return { ...saved.toJSON(), organizationName: org.name, ssoEnforcementDisabled };
  }

  async deleteConfig(actor: TActorContext): Promise<TSamlConfigResult> {
    const orgId = actor.org.id;
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Delete, subject: OrgPermissionSubjects.Sso });

    const config = await this.samlConfigStore.findByOrgId(orgId, PRIMARY);
    if (!config) throw configNotFound(orgId);
    const org = await this.guards.findOrg(orgId);

    // Enforcement and SCIM need an active SSO config. An inactive one may sit beside another method's active
    // config, whose enforcement must stay.
    const deleted = await this.transactionRunner.run(async ({ stores, tx }) => {
      const removed = await stores.samlConfigStore.delete(config.id);
      if (config.isActive) await this.orgSsoSettingsService.within(tx).disableEnforcement(orgId);
      return removed;
    });
    if (!deleted) throw configNotFound(orgId);

    this.metrics.recordConfigChange({ provider: SsoProvider.Saml, action: SsoConfigChange.Delete, orgId });
    return { ...deleted.toJSON(), organizationName: org?.name ?? "" };
  }
}
