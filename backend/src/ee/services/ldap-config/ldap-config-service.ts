import { Knex } from "knex";

import { OrgMembershipStatus } from "@app/db/schemas";
import type { TLdapClient } from "@app/domains/domains";
import { TPamPermissionService } from "@app/domains/pam/pam/ce/module";
import { LoginMethod, TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  TFederatedAccountService,
  UserAliasType,
  withSignInAudits
} from "@app/domains/platform/user-accounts/ce/module";
import {
  clearPersonalValuesInProjects,
  TClearPersonalValuesInProjectsDeps
} from "@app/ee/services/agent-vault-personal-value/agent-vault-personal-value-fns";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { TGroupDALFactory } from "@app/ee/services/group/group-dal";
import { addUsersToGroupByUserIds, removeUsersFromGroupByUserIds } from "@app/ee/services/group/group-fns";
import { TIdentityGroupMembershipDALFactory } from "@app/ee/services/group/identity-group-membership-dal";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { TPamAccountDALFactory } from "@app/ee/services/pam-account/pam-account-dal";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { AuthMethod } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { dataKeysOn } from "@app/lib/knex/kms-core-tx";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import {
  AuthAttemptAuthMethod,
  AuthAttemptAuthResult,
  authAttemptCounter,
  recordAuthAttemptMetric
} from "@app/lib/telemetry/metrics";
import { sanitizeEmail, validateEmail } from "@app/lib/validator/validate-email";
import { TAdditionalPrivilegeDALFactory } from "@app/services/additional-privilege/additional-privilege-dal";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { TMembershipGroupDALFactory } from "@app/services/membership-group/membership-group-dal";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectBotDALFactory } from "@app/services/project-bot/project-bot-dal";
import { TProjectKeyDALFactory } from "@app/services/project-key/project-key-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TEmailDomainDALFactory } from "../email-domain/email-domain-dal";
import { isIdpAuthoritativeForDomain, verifyEmailDomainOwnership } from "../email-domain/email-domain-fns";
import { TLdapConfigDALFactory } from "./ldap-config-dal";
import { TLdapLoginDTO } from "./ldap-config-types";
import { TLdapGroupMapDALFactory } from "./ldap-group-map-dal";

type TLdapConfigServiceFactoryDep = {
  ldapClient: TLdapClient;
  federatedAccountService: Pick<
    TFederatedAccountService,
    "findExternalAccount" | "resolveExternalAccount" | "signInWithExternalAccount"
  >;
  instanceConfigService: TInstanceConfigService;
  ldapConfigDAL: Pick<TLdapConfigDALFactory, "findOne">;
  ldapGroupMapDAL: Pick<TLdapGroupMapDALFactory, "find">;
  orgDAL: Pick<
    TOrgDALFactory,
    "createMembership" | "findMembership" | "findOrgById" | "findOne" | "updateById" | "lockActorsForOrgAccess"
  >;
  groupDAL: Pick<TGroupDALFactory, "find" | "findOne" | "findGroupOrgIds">;
  membershipGroupDAL: Pick<TMembershipGroupDALFactory, "find">;
  pamPermissionService: Pick<TPamPermissionService, "within">;
  projectKeyDAL: Pick<TProjectKeyDALFactory, "find" | "findLatestProjectKey" | "insertMany" | "delete">;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "pruneOutOfScopeRecipients">;
  eventEmitter: TEventEmitter;
  projectDAL: Pick<TProjectDALFactory, "findProjectGhostUser" | "findById">;
  projectBotDAL: Pick<TProjectBotDALFactory, "findOne">;
  userGroupMembershipDAL: Pick<
    TUserGroupMembershipDALFactory,
    "find" | "transaction" | "insertMany" | "filterProjectsByUserMembership" | "delete"
  >;
  userDAL: Pick<
    TUserDALFactory,
    | "create"
    | "findOne"
    | "findById"
    | "transaction"
    | "updateById"
    | "findUserEncKeyByUserIdsBatch"
    | "find"
    | "findUserEncKeyByUserId"
  >;
  additionalPrivilegeDAL: Pick<TAdditionalPrivilegeDALFactory, "delete">;
  usageMeteringService: TUsageMeteringService;
  kmsDataKeyService: TKmsDataKeyService;
  emailDomainDAL: Pick<TEmailDomainDALFactory, "findOne">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  pamAccountDAL: Pick<TPamAccountDALFactory, "find">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "find" | "update">;
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPAMConnectionDetails">;
  identityGroupMembershipDAL: Pick<TIdentityGroupMembershipDALFactory, "find">;
  agentVaultPersonalValueDAL: TClearPersonalValuesInProjectsDeps["agentVaultPersonalValueDAL"];
};

export type TLdapConfigServiceFactory = ReturnType<typeof ldapConfigServiceFactory>;

export const ldapConfigServiceFactory = ({
  ldapClient,
  federatedAccountService,
  instanceConfigService,
  ldapConfigDAL,
  ldapGroupMapDAL,
  orgDAL,
  groupDAL,
  membershipGroupDAL,
  pamPermissionService,
  projectKeyDAL,
  alertChannelRecipientDAL,
  eventEmitter,
  projectDAL,
  projectBotDAL,
  userGroupMembershipDAL,
  userDAL,
  additionalPrivilegeDAL,
  usageMeteringService,
  kmsDataKeyService,
  emailDomainDAL,
  telemetryService,
  pamAccountDAL,
  pamSessionDAL,
  gatewayV2Service,
  identityGroupMembershipDAL,
  agentVaultPersonalValueDAL
}: TLdapConfigServiceFactoryDep) => {
  const getLdapCfg = async (filter: { orgId: string; isActive?: boolean; id?: string }, tx?: Knex) => {
    const ldapConfig = await ldapConfigDAL.findOne(filter, tx);
    if (!ldapConfig) {
      throw new NotFoundError({
        message: `Failed to find organization LDAP data in organization with ID '${filter.orgId}'`
      });
    }

    const { decryptor } = await dataKeysOn(kmsDataKeyService, tx).createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: ldapConfig.orgId
    });

    let bindDN = "";
    if (ldapConfig.encryptedLdapBindDN) {
      bindDN = decryptor({ cipherTextBlob: ldapConfig.encryptedLdapBindDN }).toString();
    }

    let bindPass = "";
    if (ldapConfig.encryptedLdapBindPass) {
      bindPass = decryptor({ cipherTextBlob: ldapConfig.encryptedLdapBindPass }).toString();
    }

    let caCert = "";
    if (ldapConfig.encryptedLdapCaCertificate) {
      caCert = decryptor({ cipherTextBlob: ldapConfig.encryptedLdapCaCertificate }).toString();
    }

    let clientCertificate = "";
    if (ldapConfig.encryptedLdapClientCertificate) {
      clientCertificate = decryptor({ cipherTextBlob: ldapConfig.encryptedLdapClientCertificate }).toString();
    }

    let clientKeyCertificate = "";
    if (ldapConfig.encryptedLdapClientKeyCertificate) {
      clientKeyCertificate = decryptor({ cipherTextBlob: ldapConfig.encryptedLdapClientKeyCertificate }).toString();
    }

    return {
      id: ldapConfig.id,
      organization: ldapConfig.orgId,
      isActive: ldapConfig.isActive,
      url: ldapConfig.url,
      bindDN,
      bindPass,
      uniqueUserAttribute: ldapConfig.uniqueUserAttribute,
      searchBase: ldapConfig.searchBase,
      searchFilter: ldapConfig.searchFilter,
      groupSearchBase: ldapConfig.groupSearchBase,
      groupSearchFilter: ldapConfig.groupSearchFilter,
      caCert,
      clientCertificate,
      clientKeyCertificate
    };
  };

  const bootLdap = async (organizationSlug: string) => {
    const organization = await orgDAL.findOne({ slug: organizationSlug });
    if (!organization) throw new NotFoundError({ message: `Organization with slug '${organizationSlug}' not found` });

    const ldapConfig = await getLdapCfg({
      orgId: organization.id,
      isActive: true
    });

    const { url, tlsOptions } = await ldapClient.pinTarget(ldapConfig.url, ldapClient.buildTlsOptions(ldapConfig));
    const opts = {
      server: {
        url,
        bindDN: ldapConfig.bindDN,
        bindCredentials: ldapConfig.bindPass,
        uniqueUserAttribute: ldapConfig.uniqueUserAttribute,
        searchBase: ldapConfig.searchBase,
        searchFilter: ldapConfig.searchFilter || "(uid={{username}})",
        // searchAttributes: ["uid", "uidNumber", "givenName", "sn", "mail"],
        ...(tlsOptions ? { tlsOptions } : {})
      },
      passReqToCallback: true
    };

    return { opts, ldapConfig };
  };

  const ldapLoginInner = async ({
    ldapConfigId,
    externalId,
    firstName,
    lastName,
    email,
    groups,
    orgId,
    ip,
    userAgent,
    callbackPort
  }: TLdapLoginDTO) => {
    const loginPolicy = await instanceConfigService.getLoginPolicy();

    if (!loginPolicy.allows(LoginMethod.LDAP)) {
      throw new ForbiddenRequestError({
        message: "Login with LDAP is disabled by administrator."
      });
    }

    const ownedDomain = await verifyEmailDomainOwnership({ email, orgId, emailDomainDAL });
    const sanitizedEmail = sanitizeEmail(email);
    validateEmail(sanitizedEmail);

    const ref = { aliasType: UserAliasType.LDAP, externalId, orgId };
    const account = await federatedAccountService.findExternalAccount(ref, sanitizedEmail);

    const organization = await requestMemoize(requestMemoKeys.orgFindOrgById(orgId), () => orgDAL.findOrgById(orgId));
    if (!organization) throw new NotFoundError({ message: `Organization with ID '${orgId}' not found` });

    // The IdP is authoritative only when the org enforces SSO and owns the asserted domain. The
    // instance-level trustLdapEmails flag is a server admin's own decision to skip verification and
    // is kept apart from it.
    const isIdpAuthoritative = isIdpAuthoritativeForDomain({ isAuthEnforced: organization.authEnforced, ownedDomain });
    const skipEmailVerification = isIdpAuthoritative || loginPolicy.trustsLdapEmails();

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
      mailboxTrust: skipEmailVerification,
      newUser: { authMethods: [] },
      newAlias: { orgId, username: sanitizedEmail },
      fillMissingName: true,
      admission: {
        orgId,
        status: OrgMembershipStatus.Invited,
        refuseInactive: true,
        seatCheck: UserAliasType.LDAP,
        inviteEmail: account.alias ? undefined : sanitizedEmail
      },
      skipWritesWhenStale: true
    });

    try {
      if (resolution.isNewUser) {
        void telemetryService.sendPostHogEvents({
          event: PostHogEventTypes.UserSignedUp,
          distinctId: sanitizedEmail,
          organizationId: orgId,
          properties: {
            username: sanitizedEmail,
            email: sanitizedEmail,
            signupMethod: "ldap"
          }
        });
      }
      await usageMeteringService.syncSeats(organization.id);

      const userId = resolution.user.id;
      const pamCancellations: (() => void)[] = [];
      if (groups && !resolution.isStale) {
        await userDAL.transaction(async (tx) => {
          const allLdapGroupMaps = await ldapGroupMapDAL.find({ ldapConfigId }, { tx });

          // cn equality in LDAP is case-insensitive (caseIgnoreMatch).
          const userLdapGroupCns = new Set(groups.map((group) => group.cn.toLowerCase()));
          const ldapGroupIdsToBePartOf = allLdapGroupMaps
            .filter((groupMap) => userLdapGroupCns.has(groupMap.ldapGroupCN.toLowerCase()))
            .map((groupMap) => groupMap.groupId);

          const groupsToBePartOf = await groupDAL.find(
            {
              orgId,
              $in: {
                id: ldapGroupIdsToBePartOf
              }
            },
            { tx }
          );
          const toBePartOfGroupIdsSet = new Set(groupsToBePartOf.map((groupToBePartOf) => groupToBePartOf.id));

          const ldapGroupIdsCurrentlyPartOf = (
            await userGroupMembershipDAL.find(
              {
                userId,
                $in: {
                  groupId: allLdapGroupMaps.map((groupMap) => groupMap.groupId)
                }
              },
              { tx }
            )
          ).map((userGroupMembership) => userGroupMembership.groupId);

          const userGroupMembershipGroupIdsSet = new Set(ldapGroupIdsCurrentlyPartOf);

          for await (const group of groupsToBePartOf) {
            if (!userGroupMembershipGroupIdsSet.has(group.id)) {
              // add user to group that they should be part of
              await addUsersToGroupByUserIds({
                group,
                userIds: [userId],
                userDAL,
                userGroupMembershipDAL,
                orgDAL,
                projectKeyDAL,
                projectDAL,
                projectBotDAL,
                membershipGroupDAL,
                usageMeteringService,
                tx
              });
            }
          }

          const groupsCurrentlyPartOf = await groupDAL.find(
            {
              orgId,
              $in: {
                id: ldapGroupIdsCurrentlyPartOf
              }
            },
            { tx }
          );

          const removedGroupProjectIds = new Set<string>();
          for await (const group of groupsCurrentlyPartOf) {
            if (!toBePartOfGroupIdsSet.has(group.id)) {
              // remove user from group that they should no longer be part of
              const { sendPamCancellations, projectIds } = await removeUsersFromGroupByUserIds({
                group,
                userIds: [userId],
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
                deferPersonalValueClear: true,
                tx
              });
              pamCancellations.push(sendPamCancellations);
              projectIds.forEach((projectId) => removedGroupProjectIds.add(projectId));
            }
          }

          // After every group's rows are locked, so the row locks come before the cleanup lock like every other removal.
          await clearPersonalValuesInProjects(
            { agentVaultPersonalValueDAL, userGroupMembershipDAL, identityGroupMembershipDAL },
            { projectIds: [...removedGroupProjectIds], userIds: [userId] },
            tx
          );
        });
      }
      pamCancellations.forEach((send) => send());

      // When SSO is enforced or the instance trusts LDAP emails, the account is verified before a session is issued.
      const {
        user: _user,
        alias: _alias,
        ...session
      } = await federatedAccountService.signInWithExternalAccount({
        account: resolution,
        email: sanitizedEmail,
        authMethod: AuthMethod.LDAP,
        organizationId: organization.id,
        markVerified: skipEmailVerification,
        profileSync: isIdpAuthoritative ? { orgId, firstName, lastName } : undefined,
        requireAcceptedAccount: true,
        ip,
        userAgent,
        callbackPort
      });

      return { ...session, audits: [...resolution.audits, ...session.audits] };
    } catch (error) {
      throw withSignInAudits(error, resolution.audits);
    }
  };

  const ldapLogin = async (dto: TLdapLoginDTO) => {
    const authMetricStartTime = performance.now();
    const appCfg = getConfig();
    try {
      const callbackResult = await ldapLoginInner(dto);

      if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
        authAttemptCounter.add(1, {
          "infisical.user.email": dto.email,
          "infisical.organization.id": dto.orgId,
          "infisical.auth.method": AuthAttemptAuthMethod.LDAP,
          "infisical.auth.result": AuthAttemptAuthResult.SUCCESS,
          "client.address": dto.ip,
          "user_agent.original": dto.userAgent
        });
      }

      recordAuthAttemptMetric({
        startTime: authMetricStartTime,
        method: AuthAttemptAuthMethod.LDAP,
        result: AuthAttemptAuthResult.SUCCESS,
        orgId: dto.orgId
      });

      return callbackResult;
    } catch (error) {
      if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
        authAttemptCounter.add(1, {
          "infisical.user.email": dto.email,
          "infisical.organization.id": dto.orgId,
          "infisical.auth.method": AuthAttemptAuthMethod.LDAP,
          "infisical.auth.result": AuthAttemptAuthResult.FAILURE,
          "client.address": dto.ip,
          "user_agent.original": dto.userAgent
        });
      }

      recordAuthAttemptMetric({
        startTime: authMetricStartTime,
        method: AuthAttemptAuthMethod.LDAP,
        result: AuthAttemptAuthResult.FAILURE,
        orgId: dto.orgId,
        error
      });

      throw error;
    }
  };

  return {
    getLdapCfg,
    ldapLogin,
    bootLdap
  };
};
