import { OrganizationActionScope, TLdapConfigs, TLdapGroupMaps } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TGroupManagementService, TGroupService } from "@app/domains/platform/access-control/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSsoActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { isPatchValueChanged } from "@app/lib/fn/undefined";
import { SsoProvider } from "@app/lib/types";

import { TOrgSsoSettingsService } from "../../../ce/services/org-sso-settings/service";
import { LdapConfig } from "../../models/ldap-config";
import { LdapGroupMap } from "../../models/ldap-group-map";
import {
  SsoConfigChange,
  TLdapClient,
  TLdapConfigStore,
  TLdapGroupMapStore,
  TLdapGroupMapWithGroup,
  TLdapServer,
  TSsoConfigMetrics,
  TUserFederationEeStores
} from "../dependencies";
import { SsoConfigGuards } from "../helpers/sso-config-guards";

export type TLdapConfigInput = {
  isActive: boolean;
  url: string;
  bindDN: string;
  bindPass: string;
  uniqueUserAttribute: string;
  searchBase: string;
  searchFilter: string;
  groupSearchBase: string;
  groupSearchFilter: string;
  caCert: string;
  clientCertificate: string;
  clientKeyCertificate: string;
};

// The stored row, with the org's name for the audit log.
export type TLdapConfigResult = TLdapConfigs & { organizationName: string };

// What an admin sees: the settings decrypted, without the client key.
export type TLdapConfigView = {
  id: string;
  organization: string;
  orgId: string;
  isActive: boolean;
  url: string;
  bindDN: string;
  bindPass: string;
  uniqueUserAttribute: string;
  searchBase: string;
  searchFilter: string;
  groupSearchBase: string;
  groupSearchFilter: string;
  caCert: string;
  clientCertificate: string;
  hasClientKeyCertificate: boolean;
};

export type TLdapGroupMapResult = TLdapGroupMaps & { groupSlug: string; organizationName: string };

export type TLdapService = {
  getConfig(actor: TActorContext): Promise<TLdapConfigView>;
  createConfig(input: { actor: TActorContext } & TLdapConfigInput): Promise<TLdapConfigResult>;
  updateConfig(
    input: { actor: TActorContext } & Partial<TLdapConfigInput>
  ): Promise<TLdapConfigResult & { ssoEnforcementDisabled: boolean }>;
  deleteConfig(actor: TActorContext): Promise<TLdapConfigResult>;
  listGroupMaps(input: { actor: TActorContext; ldapConfigId: string }): Promise<TLdapGroupMapWithGroup[]>;
  createGroupMap(input: {
    actor: TActorContext;
    ldapConfigId: string;
    ldapGroupCN: string;
    groupSlug: string;
  }): Promise<TLdapGroupMapResult>;
  deleteGroupMap(input: {
    actor: TActorContext;
    ldapConfigId: string;
    ldapGroupMapId: string;
  }): Promise<TLdapGroupMapResult>;
  // Whether the service account binds. A host that does not resolve is false, as a connection to it would be.
  testConnection(
    input: { actor: TActorContext } & Pick<
      TLdapConfigInput,
      "url" | "bindDN" | "bindPass" | "caCert" | "clientCertificate" | "clientKeyCertificate"
    >
  ): Promise<boolean>;
};

// An update or delete writes from what it read, so it reads the primary, not a replica that may lag the last write.
const PRIMARY = { readFrom: ReadFrom.Primary };

const configNotFound = (orgId: string) =>
  new EntityNotFoundError({ message: `LDAP configuration for organization with ID '${orgId}' not found` });

const orgNotFound = (orgId: string) =>
  new EntityNotFoundError({ message: `Could not find organization with ID "${orgId}"` });

const configInOrgNotFound = (ldapConfigId: string, orgId: string) =>
  new EntityNotFoundError({
    message: `Failed to find organization LDAP data with ID '${ldapConfigId}' in organization with ID ${orgId}`
  });

const orgLdapNotFound = (orgId: string) =>
  new EntityNotFoundError({ message: `Failed to find organization LDAP data in organization with ID '${orgId}'` });

const GOOGLE_SSO_ENFORCED =
  "You cannot enable LDAP SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable LDAP SSO.";

const CONNECTION_FAILED =
  "Failed to establish connection to LDAP directory. Please verify that your credentials are correct.";

const MTLS_UNPAIRED = "clientCertificate and clientKeyCertificate must be provided together for mTLS.";

export class LdapService implements TLdapService {
  constructor(
    private readonly ldapConfigStore: TLdapConfigStore,
    private readonly ldapGroupMapStore: TLdapGroupMapStore,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly groupManagementService: TGroupManagementService,
    private readonly guards: SsoConfigGuards,
    private readonly metrics: TSsoConfigMetrics,
    private readonly ldapClient: Pick<TLdapClient, "assertUrlAllowed" | "testConnection" | "searchGroups">,
    private readonly transactionRunner: TTransactionRunner<TUserFederationEeStores>,
    private readonly orgSsoSettingsService: TOrgSsoSettingsService,
    private readonly groupService: Pick<TGroupService, "findGroupsByIds">
  ) {}

  async getConfig(actor: TActorContext): Promise<TLdapConfigView> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Read);

    const config = await this.ldapConfigStore.findByOrgId(orgId);
    if (!config) throw orgLdapNotFound(orgId);
    const server = await this.decryptServer(config);
    const record = config.toJSON();

    return {
      id: record.id,
      organization: record.orgId,
      isActive: record.isActive,
      url: record.url,
      bindDN: server.bindDN,
      bindPass: server.bindPass,
      uniqueUserAttribute: record.uniqueUserAttribute,
      searchBase: record.searchBase,
      searchFilter: record.searchFilter,
      groupSearchBase: record.groupSearchBase,
      groupSearchFilter: record.groupSearchFilter,
      caCert: server.caCert,
      clientCertificate: server.clientCertificate,
      orgId: record.orgId,
      hasClientKeyCertificate: Boolean(server.clientKeyCertificate)
    };
  }

  async createConfig({
    actor,
    bindDN,
    bindPass,
    caCert,
    clientCertificate,
    clientKeyCertificate,
    ...settings
  }: { actor: TActorContext } & TLdapConfigInput): Promise<TLdapConfigResult> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Create);
    await this.assertInPlan(
      orgId,
      "Failed to create LDAP configuration due to plan restriction. Upgrade plan to create LDAP configuration."
    );

    const org = await this.guards.findOrg(orgId);
    if (!org) throw orgNotFound(orgId);
    await this.guards.assertVerifiedEmailDomain(orgId);
    if (org.isGoogleSsoEnforced && settings.isActive) throw new RuleViolationError({ message: GOOGLE_SSO_ENFORCED });
    if (settings.isActive) await this.guards.assertCanActivate(orgId, SsoProvider.Ldap);
    await this.ldapClient.assertUrlAllowed(settings.url);

    const { encryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    const encrypt = (value: string) => encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
    const config = LdapConfig.create({
      orgId,
      ...settings,
      encryptedLdapBindDN: encrypt(bindDN),
      encryptedLdapBindPass: encrypt(bindPass),
      encryptedLdapCaCertificate: encrypt(caCert),
      encryptedLdapClientCertificate: clientCertificate ? encrypt(clientCertificate) : null,
      encryptedLdapClientKeyCertificate: clientKeyCertificate ? encrypt(clientKeyCertificate) : null
    });

    const isConnected = await this.ldapClient.testConnection({
      url: settings.url,
      bindDN,
      bindPass,
      caCert,
      clientCertificate,
      clientKeyCertificate
    });
    if (!isConnected) throw new RuleViolationError({ message: CONNECTION_FAILED });

    const created = await this.ldapConfigStore.insert(config);
    this.metrics.recordConfigChange({ provider: SsoProvider.Ldap, action: SsoConfigChange.Create, orgId });
    return { ...created.toJSON(), organizationName: org.name };
  }

  async updateConfig({
    actor,
    bindDN,
    bindPass,
    caCert,
    clientCertificate,
    clientKeyCertificate,
    ...settings
  }: { actor: TActorContext } & Partial<TLdapConfigInput>): Promise<
    TLdapConfigResult & { ssoEnforcementDisabled: boolean }
  > {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Edit);
    await this.assertInPlan(
      orgId,
      "Failed to update LDAP configuration due to plan restriction. Upgrade plan to update LDAP configuration."
    );

    const org = await this.guards.findOrg(orgId);
    if (!org) throw orgNotFound(orgId);
    if (org.isGoogleSsoEnforced && settings.isActive) throw new RuleViolationError({ message: GOOGLE_SSO_ENFORCED });

    const config = await this.ldapConfigStore.findByOrgId(orgId, PRIMARY);
    if (!config) throw configNotFound(orgId);
    if (settings.isActive && !config.isActive) await this.guards.assertCanActivate(orgId, SsoProvider.Ldap);
    if (settings.url) await this.ldapClient.assertUrlAllowed(settings.url);

    const current = await this.decryptServer(config);
    const { encryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    const encrypt = (value: string) => encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
    // An empty client certificate or key removes it.
    const encryptOptional = (value: string) => (value ? encrypt(value) : null);
    const credentialsChanged = (
      [
        [bindDN, current.bindDN],
        [bindPass, current.bindPass],
        [caCert, current.caCert],
        [clientCertificate, current.clientCertificate],
        [clientKeyCertificate, current.clientKeyCertificate]
      ] as [string | undefined, string][]
    ).some(([next, now]) => isPatchValueChanged(next, now));
    const { enforcementMustBeDisabled } = config.reconfigure(
      {
        ...settings,
        encryptedLdapBindDN: bindDN === undefined ? undefined : encrypt(bindDN),
        encryptedLdapBindPass: bindPass === undefined ? undefined : encrypt(bindPass),
        encryptedLdapCaCertificate: caCert === undefined ? undefined : encrypt(caCert),
        encryptedLdapClientCertificate:
          clientCertificate === undefined ? undefined : encryptOptional(clientCertificate),
        encryptedLdapClientKeyCertificate:
          clientKeyCertificate === undefined ? undefined : encryptOptional(clientKeyCertificate)
      },
      { credentialsChanged }
    );
    // Turning enforcement off changes an SSO setting, so it needs the permission that guards that setting.
    if (enforcementMustBeDisabled && org.isSsoEnforced) await this.assertSsoEditAllowed(actor);
    const server: TLdapServer = {
      url: config.url,
      bindDN: bindDN ?? current.bindDN,
      bindPass: bindPass ?? current.bindPass,
      caCert: caCert ?? current.caCert,
      clientCertificate: clientCertificate ?? current.clientCertificate,
      clientKeyCertificate: clientKeyCertificate ?? current.clientKeyCertificate
    };

    // Bound before the write, so a slow directory never holds a pooled connection open in a transaction.
    if (!(await this.ldapClient.testConnection(server))) throw new RuleViolationError({ message: CONNECTION_FAILED });
    // Enforcement requires a working sign-in; leaving it on after the connection changed could lock members out.
    const { saved, ssoEnforcementDisabled } = await this.transactionRunner.run(async ({ stores, tx }) => ({
      saved: await stores.ldapConfigStore.saveConfiguration(config),
      ssoEnforcementDisabled:
        enforcementMustBeDisabled && (await this.orgSsoSettingsService.within(tx).disableEnforcement(orgId))
    }));
    if (!saved) throw configNotFound(orgId);

    this.metrics.recordConfigChange({ provider: SsoProvider.Ldap, action: SsoConfigChange.Update, orgId });
    return { ...saved.toJSON(), organizationName: org.name, ssoEnforcementDisabled };
  }

  async deleteConfig(actor: TActorContext): Promise<TLdapConfigResult> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Delete);

    const config = await this.ldapConfigStore.findByOrgId(orgId, PRIMARY);
    if (!config) throw configNotFound(orgId);
    const org = await this.guards.findOrg(orgId);
    if (config.isActive && org?.isSsoEnforced) await this.assertSsoEditAllowed(actor);

    // Enforcement needs an active SSO config. An inactive one may sit beside another method's active config, whose
    // enforcement must stay.
    const deleted = await this.transactionRunner.run(async ({ stores, tx }) => {
      const removed = await stores.ldapConfigStore.delete(config.id);
      if (config.isActive) await this.orgSsoSettingsService.within(tx).disableEnforcement(orgId);
      return removed;
    });
    if (!deleted) throw configNotFound(orgId);

    this.metrics.recordConfigChange({ provider: SsoProvider.Ldap, action: SsoConfigChange.Delete, orgId });
    return { ...deleted.toJSON(), organizationName: org?.name ?? "" };
  }

  async listGroupMaps({
    actor,
    ldapConfigId
  }: {
    actor: TActorContext;
    ldapConfigId: string;
  }): Promise<TLdapGroupMapWithGroup[]> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Read);

    const config = await this.ldapConfigStore.findInOrg({ id: ldapConfigId, orgId });
    if (!config) throw configInOrgNotFound(ldapConfigId, orgId);
    const maps = (await this.ldapGroupMapStore.listByConfigId(config.id)).map((map) => map.toJSON());
    const groups = await this.groupService.findGroupsByIds({ ids: [...new Set(maps.map(({ groupId }) => groupId))] });
    const groupById = new Map(groups.map(({ id, name, slug }) => [id, { id, name, slug }]));
    return maps.flatMap(({ id, ldapGroupCN, groupId }) => {
      const group = groupById.get(groupId);
      return group ? [{ id, ldapConfigId: config.id, ldapGroupCN, group }] : [];
    });
  }

  async createGroupMap({
    actor,
    ldapConfigId,
    ldapGroupCN,
    groupSlug
  }: {
    actor: TActorContext;
    ldapConfigId: string;
    ldapGroupCN: string;
    groupSlug: string;
  }): Promise<TLdapGroupMapResult> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Create);
    await this.assertInPlan(
      orgId,
      "Failed to create LDAP group map due to plan restriction. Upgrade plan to create LDAP group map."
    );

    const config = await this.ldapConfigStore.findInOrg({ id: ldapConfigId, orgId });
    if (!config) throw orgLdapNotFound(orgId);
    const server = await this.decryptServer(config);
    config.assertGroupSearchConfigured();

    const found = await this.ldapClient.searchGroups(server, {
      filter: `(cn=${ldapGroupCN})`,
      base: config.groupSearchBase
    });
    const cn = LdapGroupMap.matchCn(
      ldapGroupCN,
      found.map((group) => group.cn)
    );
    if (!cn) throw new EntityNotFoundError({ message: "Failed to find LDAP Group CN" });

    const group = await this.findOwnGroup(orgId, (candidate) => candidate.slug === groupSlug);
    if (!group) {
      throw new EntityNotFoundError({
        message: `Failed to find group with slug '${groupSlug}' in organization with ID '${orgId}'`
      });
    }

    const map = await this.ldapGroupMapStore.insert(
      LdapGroupMap.create({ ldapConfigId: config.id, ldapGroupCN: cn, groupId: group.id })
    );
    if (!map) {
      throw new StateConflictError({ message: `LDAP group '${cn}' is already mapped to group '${groupSlug}'.` });
    }

    const org = await this.guards.findOrg(orgId);
    return { ...map.toJSON(), groupSlug: group.slug, organizationName: org?.name ?? "" };
  }

  async deleteGroupMap({
    actor,
    ldapConfigId,
    ldapGroupMapId
  }: {
    actor: TActorContext;
    ldapConfigId: string;
    ldapGroupMapId: string;
  }): Promise<TLdapGroupMapResult> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Delete);

    const config = await this.ldapConfigStore.findInOrg({ id: ldapConfigId, orgId });
    if (!config) throw configInOrgNotFound(ldapConfigId, orgId);

    const map = await this.ldapGroupMapStore.delete({ ldapConfigId: config.id, id: ldapGroupMapId });
    if (!map) {
      throw new EntityNotFoundError({
        message: `LDAP group map with ID '${ldapGroupMapId}' not found in LDAP configuration with ID '${ldapConfigId}'`
      });
    }

    const group = await this.findOwnGroup(orgId, (candidate) => candidate.id === map.groupId);
    const org = await this.guards.findOrg(orgId);
    return { ...map.toJSON(), groupSlug: group?.slug ?? "", organizationName: org?.name ?? "" };
  }

  async testConnection({
    actor,
    ...server
  }: { actor: TActorContext } & Pick<
    TLdapConfigInput,
    "url" | "bindDN" | "bindPass" | "caCert" | "clientCertificate" | "clientKeyCertificate"
  >): Promise<boolean> {
    const orgId = actor.org.id;
    await this.assertAllowed(actor, OrgPermissionActions.Create);
    await this.assertInPlan(
      orgId,
      "Failed to test LDAP connection due to plan restriction. Upgrade plan to test the LDAP connection."
    );

    try {
      await this.ldapClient.assertUrlAllowed(server.url);
    } catch (error) {
      if (error instanceof RuleViolationError) throw error;
      return false;
    }
    if (Boolean(server.clientCertificate) !== Boolean(server.clientKeyCertificate)) {
      throw new RuleViolationError({ message: MTLS_UNPAIRED });
    }

    return this.ldapClient.testConnection(server);
  }

  private async assertAllowed(actor: TActorContext, action: OrgPermissionActions): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId: actor.org.id,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action, subject: OrgPermissionSubjects.Ldap });
  }

  private async assertSsoEditAllowed(actor: TActorContext): Promise<void> {
    const permission = await this.orgPermissionService.getOrgPermission({
      actor,
      orgId: actor.org.id,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Edit, subject: OrgPermissionSubjects.Sso });
  }

  private async assertInPlan(orgId: string, message: string): Promise<void> {
    const plan = await this.licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.Ldap)) throw new RuleViolationError({ message });
  }

  // A group the org owns, not one a sub-org links from its root.
  private async findOwnGroup(orgId: string, matches: (group: { id: string; slug: string }) => boolean) {
    const groups = await this.groupManagementService.listOrgGroups(orgId);
    return groups.find((group) => group.orgId === orgId && matches(group)) ?? null;
  }

  private async decryptServer(config: LdapConfig): Promise<Required<TLdapServer>> {
    const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: config.orgId
    });
    const decrypt = (cipherTextBlob: Buffer | null) => (cipherTextBlob ? decryptor({ cipherTextBlob }).toString() : "");
    return {
      url: config.url,
      bindDN: decrypt(config.encryptedBindDN),
      bindPass: decrypt(config.encryptedBindPass),
      caCert: decrypt(config.encryptedCaCertificate),
      clientCertificate: decrypt(config.encryptedClientCertificate),
      clientKeyCertificate: decrypt(config.encryptedClientKeyCertificate)
    };
  }
}
