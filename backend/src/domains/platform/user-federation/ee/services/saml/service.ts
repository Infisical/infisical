import { OrganizationActionScope } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionSsoActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { SsoProvider } from "@app/lib/types";

import { SamlConfig, TSamlConfigRecord } from "../../models/saml-config";
import { SamlProviders } from "../../models/sso-config-fields";
import { SsoConfigChange, TSamlConfigStore } from "../dependencies";
import { orgCipher } from "../helpers/org-cipher";
import { toSamlConfigView } from "../helpers/saml-config-view";
import { SsoConfigLifecycle, TSsoConfigProvider } from "../helpers/sso-config-lifecycle";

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
export type TSamlConfigResult = TSamlConfigRecord & { organizationName: string };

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

const configNotFound = (orgId: string) =>
  new EntityNotFoundError({ message: `SAML configuration for organization with ID '${orgId}' not found` });

const assertGroupSyncInPlan = (enableGroupSync: boolean | undefined, hasGroups: boolean) => {
  if (enableGroupSync && !hasGroups) {
    throw new RuleViolationError({
      message: "Failed to enable SAML group sync due to plan restriction. Upgrade plan to enable group sync."
    });
  }
};

const SAML_CONFIG: TSsoConfigProvider<SamlConfig> = {
  method: SsoProvider.Saml,
  planFeature: PlanFeature.SamlSso,
  planRestriction: {
    [SsoConfigChange.Create]:
      "Failed to create SAML SSO configuration due to plan restriction. Upgrade plan to create SSO configuration.",
    [SsoConfigChange.Update]:
      "Failed to update SAML SSO configuration due to plan restriction. Upgrade plan to update SSO configuration."
  },
  permissions: {
    [SsoConfigChange.Create]: { action: OrgPermissionSsoActions.Create, subject: OrgPermissionSubjects.Sso },
    [SsoConfigChange.Update]: { action: OrgPermissionSsoActions.Edit, subject: OrgPermissionSubjects.Sso },
    [SsoConfigChange.Delete]: { action: OrgPermissionSsoActions.Delete, subject: OrgPermissionSubjects.Sso }
  },
  configNotFound,
  orgNotFound: (orgId) => new EntityNotFoundError({ message: `Could not find organization with ID "${orgId}"` }),
  store: (stores) => stores.samlConfigStore
};

export class SamlService implements TSamlService {
  constructor(
    private readonly samlConfigStore: TSamlConfigStore,
    private readonly lifecycle: SsoConfigLifecycle,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly kmsDataKeyService: TKmsDataKeyService,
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

    return toSamlConfigView(this.kmsDataKeyService, config, this.siteUrl);
  }

  createConfig({
    actor,
    idpCert,
    entryPoint,
    issuer,
    ...settings
  }: { actor: TActorContext } & TSamlConfigInput): Promise<TSamlConfigResult> {
    const orgId = actor.org.id;
    return this.lifecycle.create(SAML_CONFIG, actor, {
      isActive: settings.isActive,
      // The certificate and active-method refusals come before the group sync ones, the order the legacy route
      // answered in.
      assertBeforeActivation: () =>
        SamlConfig.assertCertificateFor({ isActive: settings.isActive, hasCertificate: Boolean(idpCert) }),
      build: async ({ plan }) => {
        const { encrypt } = await orgCipher(this.kmsDataKeyService, orgId);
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
        return config;
      }
    });
  }

  updateConfig({
    actor,
    idpCert,
    entryPoint,
    issuer,
    ...settings
  }: { actor: TActorContext } & Partial<TSamlConfigInput>): Promise<
    TSamlConfigResult & { ssoEnforcementDisabled: boolean }
  > {
    const orgId = actor.org.id;
    return this.lifecycle.update(SAML_CONFIG, actor, {
      isActive: settings.isActive,
      reconfigure: async (config, { plan }) => {
        const { encryptOptional, decrypt } = await orgCipher(this.kmsDataKeyService, orgId);

        const current = {
          entryPoint: decrypt(config.encryptedEntryPoint),
          issuer: decrypt(config.encryptedIssuer),
          cert: decrypt(config.encryptedCertificate)
        };
        const changedSecret = (next: string | undefined, now: string) => next !== undefined && next !== now;
        const change = config.reconfigure(
          {
            ...settings,
            encryptedSamlEntryPoint: encryptOptional(entryPoint),
            encryptedSamlIssuer: encryptOptional(issuer),
            encryptedSamlCertificate: encryptOptional(idpCert)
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
        return change;
      }
    });
  }

  deleteConfig(actor: TActorContext): Promise<TSamlConfigResult> {
    return this.lifecycle.delete(SAML_CONFIG, actor);
  }
}
