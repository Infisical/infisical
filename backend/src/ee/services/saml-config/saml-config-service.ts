/* eslint-disable no-await-in-loop */
import { Knex } from "knex";
import RE2 from "re2";

import {
  AccessScope,
  OrganizationActionScope,
  OrgMembershipRole,
  OrgMembershipStatus,
  TGroups,
  TSamlConfigs,
  TSamlConfigsUpdate
} from "@app/db/schemas";
import { TPamPermissionService } from "@app/domains/pam/pam/ce/module";
import { LoginMethod, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionSsoActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  TFederatedAccountService,
  UserAliasType,
  withSignInAudits
} from "@app/domains/platform/user-accounts/ce/module";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { crypto } from "@app/lib/crypto";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, ConflictError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { isPatchValueChanged } from "@app/lib/fn";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { recordSsoConfigChangeMetric, SsoConfigAction } from "@app/lib/telemetry/metrics";
import { SsoProvider } from "@app/lib/types";
import { sanitizeEmail, validateEmail } from "@app/lib/validator/validate-email";
import { TAdditionalPrivilegeDALFactory } from "@app/services/additional-privilege/additional-privilege-dal";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { TMembershipGroupDALFactory } from "@app/services/membership-group/membership-group-dal";
import { TMembershipRoleDALFactory } from "@app/services/membership/membership-role-dal";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectBotDALFactory } from "@app/services/project-bot/project-bot-dal";
import { TProjectKeyDALFactory } from "@app/services/project-key/project-key-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";
import { TUserDALFactory } from "@app/services/user/user-dal";

import {
  clearPersonalValuesInProjects,
  TClearPersonalValuesInProjectsDeps
} from "../agent-vault-personal-value/agent-vault-personal-value-fns";
import { TEmailDomainDALFactory } from "../email-domain/email-domain-dal";
import {
  assertOrgHasVerifiedEmailDomain,
  findOrgIdByVerifiedDomain,
  isIdpAuthoritativeForDomain,
  verifyEmailDomainOwnership
} from "../email-domain/email-domain-fns";
import { TGatewayV2ServiceFactory } from "../gateway-v2/gateway-v2-service";
import { TGroupDALFactory } from "../group/group-dal";
import { addUsersToGroupByUserIds, removeUsersFromGroupByUserIds } from "../group/group-fns";
import { TIdentityGroupMembershipDALFactory } from "../group/identity-group-membership-dal";
import { TUserGroupMembershipDALFactory } from "../group/user-group-membership-dal";
import { TLdapConfigDALFactory } from "../ldap-config/ldap-config-dal";
import { TOidcConfigDALFactory } from "../oidc/oidc-config-dal";
import { TPamAccountDALFactory } from "../pam-account/pam-account-dal";
import { TPamSessionDALFactory } from "../pam-session/pam-session-dal";
import { assertNoOtherActiveSsoMethod } from "../sso-config/sso-config-fns";
import { getSamlAssertionReplayDetails, getSamlAssertionReplayWindow } from "./saml-assertion-fns";
import { TSamlConfigDALFactory } from "./saml-config-dal";
import { buildSamlAcsUrl, getSamlSpEntityId } from "./saml-config-fns";
import { SamlProviders, TSamlConfigServiceFactory } from "./saml-config-types";

// SAML providers that support group sync
const GROUP_SYNC_SUPPORTED_PROVIDERS = [SamlProviders.GOOGLE_SAML] as SamlProviders[];

type TSamlConfigServiceFactoryDep = {
  federatedAccountService: Pick<
    TFederatedAccountService,
    "findExternalAccount" | "resolveExternalAccount" | "signInWithExternalAccount"
  >;
  instanceConfigService: TInstanceConfigService;
  samlConfigDAL: Pick<
    TSamlConfigDALFactory,
    "create" | "findOne" | "update" | "findById" | "deleteById" | "transaction"
  >;
  oidcConfigDAL: Pick<TOidcConfigDALFactory, "findOne">;
  ldapConfigDAL: Pick<TLdapConfigDALFactory, "findOne">;
  userDAL: Pick<
    TUserDALFactory,
    | "create"
    | "findOne"
    | "find"
    | "transaction"
    | "updateById"
    | "findById"
    | "findUserEncKeyByUserId"
    | "findUserEncKeyByUserIdsBatch"
  >;
  orgDAL: Pick<
    TOrgDALFactory,
    "createMembership" | "findMembership" | "findOrgById" | "findOne" | "updateById" | "lockActorsForOrgAccess"
  >;
  pamPermissionService: Pick<TPamPermissionService, "within">;
  membershipRoleDAL: Pick<TMembershipRoleDALFactory, "create">;
  orgPermissionService: TOrgPermissionService;
  additionalPrivilegeDAL: Pick<TAdditionalPrivilegeDALFactory, "delete">;
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  kmsDataKeyService: TKmsDataKeyService;
  userGroupMembershipDAL: Pick<
    TUserGroupMembershipDALFactory,
    "find" | "delete" | "transaction" | "insertMany" | "filterProjectsByUserMembership"
  >;
  groupDAL: Pick<TGroupDALFactory, "create" | "findOne" | "find" | "transaction" | "findGroupOrgIds">;
  projectDAL: Pick<TProjectDALFactory, "findById" | "findProjectGhostUser">;
  projectBotDAL: Pick<TProjectBotDALFactory, "findOne">;
  projectKeyDAL: Pick<TProjectKeyDALFactory, "find" | "delete" | "findLatestProjectKey" | "insertMany">;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "pruneOutOfScopeRecipients">;
  eventEmitter: TEventEmitter;
  membershipGroupDAL: Pick<TMembershipGroupDALFactory, "find" | "create">;
  emailDomainDAL: Pick<TEmailDomainDALFactory, "findOne">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  keyStore: Pick<TKeyStoreFactory, "setItemWithExpiryNX">;
  pamAccountDAL: Pick<TPamAccountDALFactory, "find">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "find" | "update">;
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPAMConnectionDetails">;
  identityGroupMembershipDAL: Pick<TIdentityGroupMembershipDALFactory, "find">;
  agentVaultPersonalValueDAL: TClearPersonalValuesInProjectsDeps["agentVaultPersonalValueDAL"];
};

export const samlConfigServiceFactory = ({
  federatedAccountService,
  instanceConfigService,
  samlConfigDAL,
  oidcConfigDAL,
  ldapConfigDAL,
  orgDAL,
  userDAL,
  groupDAL,
  userGroupMembershipDAL,
  projectDAL,
  projectBotDAL,
  projectKeyDAL,
  alertChannelRecipientDAL,
  eventEmitter,
  additionalPrivilegeDAL,
  orgPermissionService,
  licenseService,
  usageMeteringService,
  kmsDataKeyService,
  pamPermissionService,
  membershipRoleDAL,
  membershipGroupDAL,
  emailDomainDAL,
  telemetryService,
  keyStore,
  pamAccountDAL,
  pamSessionDAL,
  gatewayV2Service,
  identityGroupMembershipDAL,
  agentVaultPersonalValueDAL
}: TSamlConfigServiceFactoryDep): TSamlConfigServiceFactory => {
  const parseSamlGroups = (groupsValue: string): string[] => {
    let samlGroups: string[] = [];

    try {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      const parsed = JSON.parse(groupsValue);
      if (Array.isArray(parsed)) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        samlGroups = parsed;
      } else if (typeof parsed === "string") {
        samlGroups = parsed
          .split(",")
          .map((g) => g.trim())
          .filter(Boolean);
      }
    } catch {
      samlGroups = groupsValue
        .split(",")
        .map((g) => g.trim())
        .filter(Boolean);
    }

    return samlGroups;
  };

  const syncUserGroupMemberships = async ({
    userId,
    orgId,
    samlGroups,
    tx
  }: {
    userId: string;
    orgId: string;
    samlGroups: string[];
    tx?: Knex;
  }) => {
    const pamCancellations: (() => void)[] = [];

    const processGroupSync = async (transaction: Knex) => {
      const currentGroupMemberships = await userGroupMembershipDAL.find(
        {
          userId
        },
        { tx: transaction }
      );

      const orgGroups = await groupDAL.find({ orgId }, { tx: transaction });
      const orgGroupsMap = new Map(orgGroups.map((g: TGroups) => [g.name, g]));
      const orgGroupIds = new Set(orgGroups.map((g) => g.id));

      const currentOrgGroupMemberships = currentGroupMemberships.filter((m) => orgGroupIds.has(m.groupId));
      const currentGroupNames = new Set(
        currentOrgGroupMemberships
          .map((m) => {
            const group = orgGroups.find((g) => g.id === m.groupId);
            return group?.name;
          })
          .filter(Boolean)
      );

      const targetGroupNames = new Set(samlGroups);
      const groupsToAdd = samlGroups.filter((groupName) => !currentGroupNames.has(groupName));
      const groupsToRemove = Array.from(currentGroupNames).filter(
        (groupName) => groupName && !targetGroupNames.has(groupName)
      );
      // eslint-disable-next-line no-await-in-loop
      for (const groupName of groupsToAdd) {
        if (!orgGroupsMap.has(groupName)) {
          const newGroup = await groupDAL.create(
            {
              name: groupName,
              slug: `${groupName.toLowerCase().replace(new RE2("[^a-z0-9]", "g"), "-")}-${Date.now()}`,
              orgId
            },
            transaction
          );
          orgGroupsMap.set(groupName, newGroup);
          const orgMembership = await membershipGroupDAL.create(
            {
              actorGroupId: newGroup.id,
              scope: AccessScope.Organization,
              scopeOrgId: orgId
            },
            transaction
          );
          await membershipRoleDAL.create(
            {
              membershipId: orgMembership.id,
              role: OrgMembershipRole.NoAccess,
              customRoleId: null
            },
            transaction
          );
        }
      }

      // eslint-disable-next-line no-await-in-loop
      for (const groupName of groupsToAdd) {
        const group = orgGroupsMap.get(groupName);
        if (group) {
          await addUsersToGroupByUserIds({
            userIds: [userId],
            group,
            userDAL,
            userGroupMembershipDAL,
            orgDAL,
            projectKeyDAL,
            projectDAL,
            projectBotDAL,
            membershipGroupDAL,
            usageMeteringService,
            shouldFailOnMissingMembers: false,
            tx: transaction
          });
        }
      }

      const removedGroupProjectIds = new Set<string>();
      // eslint-disable-next-line no-await-in-loop
      for (const groupName of groupsToRemove) {
        if (groupName) {
          const group = orgGroupsMap.get(groupName);
          if (group) {
            const { sendPamCancellations, projectIds } = await removeUsersFromGroupByUserIds({
              userIds: [userId],
              group,
              userDAL,
              userGroupMembershipDAL,
              identityGroupMembershipDAL,
              agentVaultPersonalValueDAL,
              membershipGroupDAL,
              groupDAL,
              projectKeyDAL,
              additionalPrivilegeDAL,
              usageMeteringService,
              alertChannelRecipientDAL,
              eventEmitter,
              pamPermissionService,
              pamAccountDAL,
              pamSessionDAL,
              gatewayV2Service,
              shouldFailOnMissingMembers: false,
              deferPersonalValueClear: true,
              tx: transaction
            });
            pamCancellations.push(sendPamCancellations);
            projectIds.forEach((projectId) => removedGroupProjectIds.add(projectId));
          }
        }
      }

      // After every group's rows are locked, so the row locks come before the cleanup lock like every other removal.
      await clearPersonalValuesInProjects(
        { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
        { projectIds: [...removedGroupProjectIds], userIds: [userId] },
        transaction
      );
    };

    if (tx) {
      await processGroupSync(tx);
    } else {
      await userDAL.transaction(processGroupSync);
    }

    return () => pamCancellations.forEach((send) => send());
  };

  const createSamlCfg: TSamlConfigServiceFactory["createSamlCfg"] = async ({
    idpCert,
    actor,
    issuer,
    isActive,
    entryPoint,
    authProvider,
    enableGroupSync,
    mfaSignalAttribute,
    mfaAuthnContexts,
    mfaAttributeValues
  }) => {
    const orgId = actor.org.id;
    const permission = await orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Create, subject: OrgPermissionSubjects.Sso });

    const plan = await licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.SamlSso))
      throw new BadRequestError({
        message:
          "Failed to create SAML SSO configuration due to plan restriction. Upgrade plan to create SSO configuration."
      });

    const org = await requestMemoize(requestMemoKeys.orgFindOrgById(orgId), () => orgDAL.findOrgById(orgId));

    if (!org) {
      throw new NotFoundError({ message: `Could not find organization with ID "${orgId}"` });
    }

    await assertOrgHasVerifiedEmailDomain({ orgId, emailDomainDAL });

    if (org.googleSsoAuthEnforced && isActive) {
      throw new BadRequestError({
        message:
          "You cannot enable SAML SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable SAML SSO."
      });
    }

    // Inactive drafts may omit the cert: the UI creates one to get the config ID the ACS URL is built from,
    // which the admin needs before their identity provider issues the certificate.
    if (isActive && !idpCert) {
      throw new BadRequestError({
        message:
          "A certificate is required to activate SAML SSO. Add your identity provider's X.509 certificate and try again."
      });
    }

    if (isActive) {
      await assertNoOtherActiveSsoMethod({
        orgId,
        method: SsoProvider.Saml,
        otherMethods: { [SsoProvider.Oidc]: oidcConfigDAL, [SsoProvider.Ldap]: ldapConfigDAL }
      });
    }

    if (enableGroupSync && !GROUP_SYNC_SUPPORTED_PROVIDERS.includes(authProvider)) {
      throw new BadRequestError({
        message: "Group sync is not supported for this SAML provider."
      });
    }

    if (enableGroupSync && !plan.has(PlanFeature.Groups)) {
      throw new BadRequestError({
        message: "Failed to enable SAML group sync due to plan restriction. Upgrade plan to enable group sync."
      });
    }

    const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });

    const samlConfig = await samlConfigDAL
      .create({
        orgId,
        authProvider,
        isActive,
        encryptedSamlCertificate: encryptor({ plainText: Buffer.from(idpCert) }).cipherTextBlob,
        encryptedSamlEntryPoint: encryptor({ plainText: Buffer.from(entryPoint) }).cipherTextBlob,
        encryptedSamlIssuer: encryptor({ plainText: Buffer.from(issuer) }).cipherTextBlob,
        enableGroupSync: enableGroupSync || false,
        mfaSignalAttribute,
        mfaAuthnContexts,
        mfaAttributeValues
      })
      .catch((err: unknown) => {
        if (hasPostgresErrorCode(err, DatabaseErrorCode.UniqueViolation)) {
          throw new ConflictError({
            message: `A SAML configuration already exists for organization with ID '${orgId}'.`
          });
        }
        throw err;
      });

    recordSsoConfigChangeMetric({ provider: SsoProvider.Saml, action: SsoConfigAction.Create, orgId });

    return { ...samlConfig, organizationName: org.name };
  };

  const updateSamlCfg: TSamlConfigServiceFactory["updateSamlCfg"] = async ({
    actor,
    idpCert,
    issuer,
    isActive,
    entryPoint,
    authProvider,
    enableGroupSync,
    mfaSignalAttribute,
    mfaAuthnContexts,
    mfaAttributeValues
  }) => {
    const orgId = actor.org.id;
    const permission = await orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Edit, subject: OrgPermissionSubjects.Sso });
    const plan = await licenseService.getPlan(orgId);
    if (!plan.has(PlanFeature.SamlSso))
      throw new BadRequestError({
        message:
          "Failed to update SAML SSO configuration due to plan restriction. Upgrade plan to update SSO configuration."
      });

    const org = await requestMemoize(requestMemoKeys.orgFindOrgById(orgId), () => orgDAL.findOrgById(orgId));

    if (!org) {
      throw new NotFoundError({ message: `Could not find organization with ID "${orgId}"` });
    }

    const existingCfg = await samlConfigDAL.findOne({ orgId });
    if (!existingCfg) {
      throw new NotFoundError({ message: `SAML configuration for organization with ID '${orgId}' not found` });
    }

    if (org.googleSsoAuthEnforced && isActive) {
      throw new BadRequestError({
        message:
          "Cannot enable SAML SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable SAML SSO."
      });
    }

    if (isActive && !existingCfg.isActive) {
      await assertNoOtherActiveSsoMethod({
        orgId,
        method: SsoProvider.Saml,
        otherMethods: { [SsoProvider.Oidc]: oidcConfigDAL, [SsoProvider.Ldap]: ldapConfigDAL }
      });
    }

    if (enableGroupSync && authProvider && !GROUP_SYNC_SUPPORTED_PROVIDERS.includes(authProvider)) {
      throw new BadRequestError({
        message: "Group sync is not supported for this SAML provider."
      });
    }

    if (enableGroupSync && !plan.has(PlanFeature.Groups)) {
      throw new BadRequestError({
        message: "Failed to enable SAML group sync due to plan restriction. Upgrade plan to enable group sync."
      });
    }

    const { encryptor, decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    const decrypt = (cipherTextBlob?: Buffer | null) =>
      cipherTextBlob ? decryptor({ cipherTextBlob }).toString() : "";

    const willBeActive = isActive ?? existingCfg.isActive;
    const resultingCert = idpCert ?? decrypt(existingCfg.encryptedSamlCertificate);
    if (willBeActive && !resultingCert) {
      throw new BadRequestError({
        message:
          "A certificate is required to activate SAML SSO. Add your identity provider's X.509 certificate and try again."
      });
    }

    // Any change to SAML config should not lock users out, if auth/scim is enforced prior to it
    const samlConnectionConfigs: [unknown, unknown][] = [
      [authProvider, existingCfg.authProvider],
      [isActive, existingCfg.isActive],
      [enableGroupSync, existingCfg.enableGroupSync],
      [entryPoint, decrypt(existingCfg.encryptedSamlEntryPoint)],
      [issuer, decrypt(existingCfg.encryptedSamlIssuer)],
      [idpCert, decrypt(existingCfg.encryptedSamlCertificate)]
    ];
    const isConnectionChanged = samlConnectionConfigs.some(([next, current]) => isPatchValueChanged(next, current));

    const shouldDisableEnforcement =
      isConnectionChanged && existingCfg.isActive && Boolean(org.authEnforced || org.scimEnabled);

    const updateQuery: TSamlConfigsUpdate = {
      authProvider,
      isActive,
      ...(isConnectionChanged && { lastUsed: null })
    };

    if (enableGroupSync !== undefined) {
      updateQuery.enableGroupSync = enableGroupSync;
    }
    if (mfaSignalAttribute !== undefined) {
      updateQuery.mfaSignalAttribute = mfaSignalAttribute;
    }
    if (mfaAuthnContexts !== undefined) {
      updateQuery.mfaAuthnContexts = mfaAuthnContexts;
    }
    if (mfaAttributeValues !== undefined) {
      updateQuery.mfaAttributeValues = mfaAttributeValues;
    }

    if (entryPoint !== undefined) {
      updateQuery.encryptedSamlEntryPoint = encryptor({ plainText: Buffer.from(entryPoint) }).cipherTextBlob;
    }

    if (issuer !== undefined) {
      updateQuery.encryptedSamlIssuer = encryptor({ plainText: Buffer.from(issuer) }).cipherTextBlob;
    }

    if (idpCert !== undefined) {
      updateQuery.encryptedSamlCertificate = encryptor({ plainText: Buffer.from(idpCert) }).cipherTextBlob;
    }

    const ssoConfig = await samlConfigDAL.transaction(async (tx) => {
      const [cfg] = await samlConfigDAL.update({ orgId }, updateQuery, tx);
      if (shouldDisableEnforcement) {
        await orgDAL.updateById(orgId, { authEnforced: false, scimEnabled: false }, tx);
      }
      return cfg;
    });

    recordSsoConfigChangeMetric({ provider: SsoProvider.Saml, action: SsoConfigAction.Update, orgId });

    return { ...ssoConfig, organizationName: org.name, ssoEnforcementDisabled: shouldDisableEnforcement };
  };

  const deleteSamlCfg: TSamlConfigServiceFactory["deleteSamlCfg"] = async ({ actor }) => {
    const orgId = actor.org.id;
    const permission = await orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Delete, subject: OrgPermissionSubjects.Sso });

    const samlConfig = await samlConfigDAL.findOne({ orgId });
    if (!samlConfig) {
      throw new NotFoundError({ message: `SAML configuration for organization with ID '${orgId}' not found` });
    }

    const org = await requestMemoize(requestMemoKeys.orgFindOrgById(orgId), () => orgDAL.findOrgById(orgId));

    const deletedCfg = await samlConfigDAL.transaction(async (tx) => {
      const deleted = await samlConfigDAL.deleteById(samlConfig.id, tx);
      // SSO enforcement and SCIM both require an active SSO config; leaving them on would lock users out.
      // An inactive config may sit beside another method's active one, whose enforcement must stay.
      if (samlConfig.isActive) {
        await orgDAL.updateById(orgId, { authEnforced: false, scimEnabled: false }, tx);
      }
      return { ...deleted, organizationName: org.name };
    });

    recordSsoConfigChangeMetric({ provider: SsoProvider.Saml, action: SsoConfigAction.Delete, orgId });

    return deletedCfg;
  };

  const getSaml: TSamlConfigServiceFactory["getSaml"] = async (dto) => {
    let samlConfig: TSamlConfigs | undefined;
    if (dto.type === "org") {
      const orgId = dto.actor.org.id;
      samlConfig = await samlConfigDAL.findOne({ orgId });
      if (!samlConfig) {
        throw new NotFoundError({
          message: `SAML configuration for organization with ID '${orgId}' not found`
        });
      }
    } else if (dto.type === "domain") {
      const verifiedDomain = await findOrgIdByVerifiedDomain({ domain: dto.domain, emailDomainDAL });
      if (!verifiedDomain) {
        throw new NotFoundError({ message: `No verified domain found for '${dto.domain}'` });
      }
      samlConfig = await samlConfigDAL.findOne({ orgId: verifiedDomain.orgId, isActive: true });
    } else if (dto.type === "orgSlug") {
      const org = await orgDAL.findOne({ slug: dto.orgSlug, rootOrgId: null });
      if (!org) {
        throw new NotFoundError({ message: `Organization with slug '${dto.orgSlug}' not found` });
      }
      samlConfig = await samlConfigDAL.findOne({ orgId: org.id, isActive: true });
    } else if (dto.type === "ssoId") {
      // TODO:
      // We made this change because saml config ids were not moved over during the migration
      // This will patch this issue.
      // Remove in the future
      const UUIDToMongoId: Record<string, string> = {
        "64c81ff7905fadcfead01e9a": "0978bcbe-8f94-4d95-8600-009787262613",
        "652d4777c74d008c85c8bed5": "42044bf5-119e-443e-a51b-0308ac7e45ea",
        "6527df39771217236f8721f6": "6311ec4b-d692-4422-b52a-337f719ae6b0",
        "650374a561d12cd3d835aeb8": "6453516c-930d-4ff0-ad3b-496ba6eb80ca",
        "655d67d10a0f4d307c8b1536": "73b9f1b1-f946-4f18-9a2d-310f157f7df5",
        "64f23239a5d4ed17f1e544c4": "9256337f-e3da-43d7-8266-39c9276e8426",
        "65348e49db355e6e4782571f": "b8a227c7-843e-410e-8982-b4976a599b69",
        "657a219fc8a80c2eff97eb38": "fcab1573-ae7f-4fcf-9645-646207acf035"
      };

      const id = UUIDToMongoId[dto.id] ?? dto.id;

      samlConfig = await samlConfigDAL.findById(id);
    }
    if (!samlConfig) throw new NotFoundError({ message: `Failed to find SSO data` });

    // when dto is type id means it's internally used
    if (dto.type === "org") {
      const permission = await orgPermissionService.getOrgPermission({
        actor: dto.actor,
        orgId: samlConfig.orgId,
        scope: OrganizationActionScope.ParentOrganization
      });
      permission.assert({ action: OrgPermissionSsoActions.Read, subject: OrgPermissionSubjects.Sso });
    }
    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: samlConfig.orgId
    });

    let entryPoint = "";
    if (samlConfig.encryptedSamlEntryPoint) {
      entryPoint = decryptor({ cipherTextBlob: samlConfig.encryptedSamlEntryPoint }).toString();
    }

    let issuer = "";
    if (samlConfig.encryptedSamlIssuer) {
      issuer = decryptor({ cipherTextBlob: samlConfig.encryptedSamlIssuer }).toString();
    }

    let cert = "";
    if (samlConfig.encryptedSamlCertificate) {
      cert = decryptor({ cipherTextBlob: samlConfig.encryptedSamlCertificate }).toString();
    }

    return {
      id: samlConfig.id,
      organization: samlConfig.orgId,
      orgId: samlConfig.orgId,
      authProvider: samlConfig.authProvider,
      isActive: samlConfig.isActive,
      entryPoint,
      issuer,
      cert,
      lastUsed: samlConfig.lastUsed,
      enableGroupSync: samlConfig.enableGroupSync,
      mfaSignalAttribute: samlConfig.mfaSignalAttribute,
      mfaAuthnContexts: samlConfig.mfaAuthnContexts,
      mfaAttributeValues: samlConfig.mfaAttributeValues,
      acsUrl: buildSamlAcsUrl(samlConfig.id),
      spEntityId: getSamlSpEntityId()
    };
  };

  // Called with the assertion node-saml has already verified, before any login logic. The ID is claimed in
  // Redis, which every instance shares, until the assertion expires, so a captured response cannot start a
  // second session; that matters most when the org trusts the MFA it carries. This covers IdP-initiated logins
  // too, which InResponseTo validation would not.
  const consumeSamlAssertion: TSamlConfigServiceFactory["consumeSamlAssertion"] = async ({
    samlConfigId,
    parsedAssertion
  }) => {
    const { assertionId, issuedAt, expiresAt } = getSamlAssertionReplayDetails(parsedAssertion);
    if (!assertionId) {
      throw new BadRequestError({
        message:
          "The SAML response from your identity provider has no assertion ID, so Infisical cannot make sure it is used only once. Check the SAML app settings in your identity provider."
      });
    }

    const replayWindow = getSamlAssertionReplayWindow({ expiresAt, issuedAt });
    if (!replayWindow.accepted) {
      throw new BadRequestError({
        message:
          replayWindow.reason === "expired"
            ? "This SAML response has expired. Sign in again through your identity provider."
            : "The SAML response from your identity provider has no expiry (NotOnOrAfter) or issue time (IssueInstant), so Infisical cannot make sure it is used only once. Check the SAML app settings in your identity provider."
      });
    }

    const assertionIdHash = crypto.nativeCrypto.createHash("sha256").update(assertionId).digest("hex");
    const claimed = await keyStore.setItemWithExpiryNX(
      KeyStorePrefixes.SamlAssertionReplay(samlConfigId, assertionIdHash),
      replayWindow.ttlSeconds,
      "1"
    );

    if (!claimed) {
      logger.warn(
        { samlConfigId, assertionIdHash },
        `Rejected a SAML assertion that was already used [samlConfigId=${samlConfigId}] [assertionIdHash=${assertionIdHash}]`
      );
      throw new BadRequestError({
        message: "This SAML response was already used. Sign in again through your identity provider."
      });
    }
  };

  const samlLogin: TSamlConfigServiceFactory["samlLogin"] = async ({
    externalId,
    email,
    firstName,
    lastName,
    authProvider,
    orgId,
    ip,
    userAgent,
    callbackPort,
    metadata,
    idpMfa
  }) => {
    const loginPolicy = await instanceConfigService.getLoginPolicy();

    if (!loginPolicy.allows(LoginMethod.SAML)) {
      throw new ForbiddenRequestError({
        message: "Login with SAML is disabled by administrator."
      });
    }

    const ref = { aliasType: UserAliasType.SAML, externalId, orgId };
    const ownedDomain = await verifyEmailDomainOwnership({ email, orgId, emailDomainDAL });
    const sanitizedEmail = sanitizeEmail(email);
    validateEmail(sanitizedEmail);
    const account = await federatedAccountService.findExternalAccount(ref, sanitizedEmail);

    const organization = await requestMemoize(requestMemoKeys.orgFindOrgById(orgId), () => orgDAL.findOrgById(orgId));
    if (!organization) throw new NotFoundError({ message: `Organization with ID '${orgId}' not found` });

    // The IdP is authoritative, and the separate email-verification step is skipped, only when the
    // org enforces SSO and owns the asserted domain. Enforcement alone would promote an alias for
    // any address the IdP asserts; ownership is what makes the assertion proof of the mailbox.
    const isIdpAuthoritative = isIdpAuthoritativeForDomain({ isAuthEnforced: organization.authEnforced, ownedDomain });

    const samlConfig = await samlConfigDAL.findOne({ orgId });
    const groupsMetadata = metadata?.find(({ key }) => key === "groups");

    const plan = await licenseService.getPlan(orgId);
    const shouldSyncGroups = !!samlConfig?.enableGroupSync && plan.has(PlanFeature.Groups);

    // Verify the existing user's stored email domain + cross-org check
    if (account.alias && account.user) {
      await verifyEmailDomainOwnership({ email: account.user.username, orgId, emailDomainDAL });
    }

    // A stale, still-unverified alias may point at another user's account, so the port writes nothing to it and the
    // group sync below skips it until the IdP proves control of it (the email-verification fallback issues no session).
    const resolution = await federatedAccountService.resolveExternalAccount({
      ref,
      expectedAliasId: account.alias?.id ?? null,
      email: sanitizedEmail,
      firstName,
      lastName,
      mailboxTrust: isIdpAuthoritative,
      newUser: { authMethods: [] },
      newAlias: { orgId },
      fillMissingName: true,
      admission: {
        orgId,
        status: OrgMembershipStatus.Invited,
        refuseInactive: true,
        seatCheck: UserAliasType.SAML,
        inviteEmail: sanitizedEmail,
        attributes: metadata
      },
      skipWritesWhenStale: true
    });

    try {
      if (shouldSyncGroups && metadata && !resolution.isStale) {
        const sendPamCancellations = await syncUserGroupMemberships({
          userId: resolution.user.id,
          orgId,
          samlGroups: groupsMetadata?.value ? parseSamlGroups(groupsMetadata.value) : []
        });
        sendPamCancellations();
      }

      if (resolution.isNewUser) {
        void telemetryService.sendPostHogEvents({
          event: PostHogEventTypes.UserSignedUp,
          distinctId: resolution.user.username ?? "",
          organizationId: orgId,
          properties: {
            username: resolution.user.username,
            email: resolution.user.email ?? "",
            signupMethod: "saml"
          }
        });
      }

      await usageMeteringService.syncSeats(organization.id);

      await samlConfigDAL.update({ orgId }, { lastUsed: new Date() });

      // The IdP is authoritative for identity in an org that enforces SSO, so the account is verified and a mailbox or
      // name changed there is carried onto it rather than left to go stale.
      const {
        user,
        alias: _alias,
        ...session
      } = await federatedAccountService.signInWithExternalAccount({
        account: resolution,
        email: sanitizedEmail,
        authMethod: authProvider as AuthMethod,
        organizationId: organization.id,
        markVerified: isIdpAuthoritative,
        profileSync: isIdpAuthoritative ? { orgId, firstName, lastName } : undefined,
        requireAcceptedAccount: true,
        ip,
        userAgent,
        callbackPort,
        idpMfa
      });

      return {
        ...session,
        audits: [...resolution.audits, ...session.audits],
        userId: user.id,
        orgId: organization.id,
        orgName: organization.name
      };
    } catch (error) {
      throw withSignInAudits(error, resolution.audits);
    }
  };

  return {
    createSamlCfg,
    updateSamlCfg,
    deleteSamlCfg,
    getSaml,
    samlLogin,
    consumeSamlAssertion
  };
};
