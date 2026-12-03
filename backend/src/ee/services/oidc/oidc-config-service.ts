/* eslint-disable @typescript-eslint/no-unsafe-call */
import { requestContext } from "@fastify/request-context";
import { Issuer, Issuer as OpenIdIssuer, Strategy as OpenIdStrategy, TokenSet } from "openid-client";

import { OrganizationActionScope, OrgMembershipStatus } from "@app/db/schemas";
import { TOidcConfigsUpdate } from "@app/db/schemas/oidc-configs";
import type { TOidcClient } from "@app/domains/domains";
import { TActorContext } from "@app/domains/lib/actor-context";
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
  signInAuditsOf,
  TFederatedAccountService,
  TSignInAudit,
  UserAliasType,
  withSignInAudits
} from "@app/domains/platform/user-accounts/ce/module";
import { TClearPersonalValuesInProjectsDeps } from "@app/ee/services/agent-vault-personal-value/agent-vault-personal-value-fns";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { TGroupDALFactory } from "@app/ee/services/group/group-dal";
import { addUsersToGroupByUserIds, removeUsersFromGroupByUserIds } from "@app/ee/services/group/group-fns";
import { TIdentityGroupMembershipDALFactory } from "@app/ee/services/group/identity-group-membership-dal";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { TLdapConfigDALFactory } from "@app/ee/services/ldap-config/ldap-config-dal";
import { TPamAccountDALFactory } from "@app/ee/services/pam-account/pam-account-dal";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { TSamlConfigDALFactory } from "@app/ee/services/saml-config/saml-config-dal";
import { assertNoOtherActiveSsoMethod } from "@app/ee/services/sso-config/sso-config-fns";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, ConflictError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { executeIfDefined, isPatchValueChanged } from "@app/lib/fn";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { RequestContextKey } from "@app/lib/request-context/request-context-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import {
  AuthAttemptAuthMethod,
  AuthAttemptAuthResult,
  authAttemptCounter,
  recordAuthAttemptMetric,
  recordSsoConfigChangeMetric,
  SsoConfigAction
} from "@app/lib/telemetry/metrics";
import { SsoProvider } from "@app/lib/types";
import {
  blockLocalAndPrivateIpAddresses,
  matchesAllowedEmailDomain,
  normalizeAllowedEmailDomains,
  sanitizeEmail,
  validateEmail
} from "@app/lib/validator";
import { TAdditionalPrivilegeDALFactory } from "@app/services/additional-privilege/additional-privilege-dal";
import { TAlertChannelRecipientDALFactory } from "@app/services/alert/alert-channel-recipient-dal";
import { matchIdpMfaSignal } from "@app/services/auth/idp-mfa-signal";
import { TMembershipGroupDALFactory } from "@app/services/membership-group/membership-group-dal";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectBotDALFactory } from "@app/services/project-bot/project-bot-dal";
import { TProjectKeyDALFactory } from "@app/services/project-key/project-key-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TSmtpService } from "@app/services/smtp/smtp-service";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";
import { PostHogEventTypes } from "@app/services/telemetry/telemetry-types";
import { resolveAssertedProfileName } from "@app/services/user-alias/user-alias-fns";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TEmailDomainDALFactory } from "../email-domain/email-domain-dal";
import {
  assertOrgHasVerifiedEmailDomain,
  findOrgIdByVerifiedDomain,
  isIdpAuthoritativeForDomain,
  verifyEmailDomainOwnership
} from "../email-domain/email-domain-fns";
import { TOidcConfigDALFactory } from "./oidc-config-dal";
import { resolveOidcGroupMembershipChanges } from "./oidc-config-fns";
import {
  OIDCConfigurationType,
  TCreateOidcCfgDTO,
  TDeleteOidcCfgDTO,
  TGetOidcCfgDTO,
  TOidcLoginDTO,
  TUpdateOidcCfgDTO
} from "./oidc-config-types";

type TOidcConfigServiceFactoryDep = {
  oidcClient: TOidcClient;
  federatedAccountService: Pick<
    TFederatedAccountService,
    "findExternalAccount" | "resolveExternalAccount" | "signInWithExternalAccount"
  >;
  // Records the audits a failed sign-in carries, since the strategy answers passport itself.
  signInAuditRecorder: { record(audits: TSignInAudit[]): Promise<void> };
  instanceConfigService: TInstanceConfigService;
  userDAL: Pick<
    TUserDALFactory,
    | "create"
    | "findOne"
    | "updateById"
    | "findById"
    | "findUserEncKeyByUserId"
    | "findUserEncKeyByUserIdsBatch"
    | "find"
    | "transaction"
  >;
  orgDAL: Pick<
    TOrgDALFactory,
    "createMembership" | "findMembership" | "findOrgById" | "findOne" | "find" | "updateById" | "lockActorsForOrgAccess"
  >;
  membershipGroupDAL: Pick<TMembershipGroupDALFactory, "find">;
  pamPermissionService: Pick<TPamPermissionService, "within">;
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  smtpService: Pick<TSmtpService, "sendMail" | "verify">;
  orgPermissionService: TOrgPermissionService;
  additionalPrivilegeDAL: Pick<TAdditionalPrivilegeDALFactory, "delete">;
  oidcConfigDAL: Pick<TOidcConfigDALFactory, "findOne" | "update" | "create" | "deleteById" | "transaction">;
  samlConfigDAL: Pick<TSamlConfigDALFactory, "findOne">;
  ldapConfigDAL: Pick<TLdapConfigDALFactory, "findOne">;
  groupDAL: Pick<TGroupDALFactory, "findByOrgId" | "findGroupOrgIds">;
  userGroupMembershipDAL: Pick<
    TUserGroupMembershipDALFactory,
    | "find"
    | "transaction"
    | "insertMany"
    | "findGroupMembershipsByUserIdInOrg"
    | "delete"
    | "filterProjectsByUserMembership"
  >;
  projectKeyDAL: Pick<TProjectKeyDALFactory, "find" | "findLatestProjectKey" | "insertMany" | "delete">;
  alertChannelRecipientDAL: Pick<TAlertChannelRecipientDALFactory, "pruneOutOfScopeRecipients">;
  eventEmitter: TEventEmitter;
  projectDAL: Pick<TProjectDALFactory, "findProjectGhostUser" | "findById">;
  projectBotDAL: Pick<TProjectBotDALFactory, "findOne">;
  kmsDataKeyService: TKmsDataKeyService;
  emailDomainDAL: Pick<TEmailDomainDALFactory, "findOne">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  pamAccountDAL: Pick<TPamAccountDALFactory, "find">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "find" | "update">;
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPAMConnectionDetails">;
  identityGroupMembershipDAL: Pick<TIdentityGroupMembershipDALFactory, "find">;
  agentVaultPersonalValueDAL: TClearPersonalValuesInProjectsDeps["agentVaultPersonalValueDAL"];
};

export type TOidcConfigServiceFactory = ReturnType<typeof oidcConfigServiceFactory>;

export const oidcConfigServiceFactory = ({
  oidcClient,
  federatedAccountService,
  signInAuditRecorder,
  instanceConfigService,
  samlConfigDAL,
  ldapConfigDAL,
  orgDAL,
  userDAL,
  licenseService,
  usageMeteringService,
  additionalPrivilegeDAL,
  orgPermissionService,
  smtpService,
  oidcConfigDAL,
  userGroupMembershipDAL,
  groupDAL,
  membershipGroupDAL,
  pamPermissionService,
  projectKeyDAL,
  alertChannelRecipientDAL,
  eventEmitter,
  projectDAL,
  projectBotDAL,
  kmsDataKeyService,
  emailDomainDAL,
  telemetryService,
  pamAccountDAL,
  pamSessionDAL,
  gatewayV2Service,
  identityGroupMembershipDAL,
  agentVaultPersonalValueDAL
}: TOidcConfigServiceFactoryDep) => {
  const getOidc = async (dto: TGetOidcCfgDTO) => {
    const organizationId = dto.type === "external" ? dto.actor.org.id : dto.organizationId;
    const oidcCfg = await oidcConfigDAL.findOne({
      orgId: organizationId
    });
    if (!oidcCfg) {
      throw new NotFoundError({
        message: "Failed to find OIDC SSO data"
      });
    }

    if (dto.type === "external") {
      const permission = await orgPermissionService.getOrgPermission({
        actor: dto.actor,
        orgId: organizationId,
        scope: OrganizationActionScope.ParentOrganization
      });
      permission.assert({ action: OrgPermissionSsoActions.Read, subject: OrgPermissionSubjects.Sso });
    }

    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: oidcCfg.orgId
    });

    let clientId = "";
    if (oidcCfg.encryptedOidcClientId) {
      clientId = decryptor({ cipherTextBlob: oidcCfg.encryptedOidcClientId }).toString();
    }

    let clientSecret = "";
    if (oidcCfg.encryptedOidcClientSecret) {
      clientSecret = decryptor({ cipherTextBlob: oidcCfg.encryptedOidcClientSecret }).toString();
    }

    return {
      id: oidcCfg.id,
      issuer: oidcCfg.issuer,
      authorizationEndpoint: oidcCfg.authorizationEndpoint,
      configurationType: oidcCfg.configurationType,
      discoveryURL: oidcCfg.discoveryURL,
      jwksUri: oidcCfg.jwksUri,
      tokenEndpoint: oidcCfg.tokenEndpoint,
      userinfoEndpoint: oidcCfg.userinfoEndpoint,
      orgId: oidcCfg.orgId,
      isActive: oidcCfg.isActive,
      allowedEmailDomains: oidcCfg.allowedEmailDomains,
      clientId,
      clientSecret,
      manageGroupMemberships: oidcCfg.manageGroupMemberships,
      jwtSignatureAlgorithm: oidcCfg.jwtSignatureAlgorithm,
      mfaClaimName: oidcCfg.mfaClaimName,
      mfaAmrValues: oidcCfg.mfaAmrValues
    };
  };

  const oidcLogin = async ({
    email,
    externalId,
    firstName,
    lastName,
    orgId,
    ip,
    userAgent,
    callbackPort,
    groups = [],
    manageGroupMemberships,
    idpMfa
  }: TOidcLoginDTO) => {
    const loginPolicy = await instanceConfigService.getLoginPolicy();

    if (!loginPolicy.allows(LoginMethod.OIDC)) {
      throw new ForbiddenRequestError({
        message: "Login with OIDC is disabled by administrator."
      });
    }

    const ownedDomain = await verifyEmailDomainOwnership({ email, orgId, emailDomainDAL });
    const sanitizedEmail = sanitizeEmail(email);
    validateEmail(sanitizedEmail);

    const ref = { aliasType: UserAliasType.OIDC, externalId, orgId };
    const account = await federatedAccountService.findExternalAccount(ref, sanitizedEmail);

    const organization = await requestMemoize(requestMemoKeys.orgFindOrgById(orgId), () => orgDAL.findOrgById(orgId));
    if (!organization) throw new NotFoundError({ message: `Organization with ID '${orgId}' not found` });

    // The IdP is authoritative, and the separate email-verification step is skipped, only when the
    // org enforces SSO and owns the asserted domain. Enforcement alone would promote an alias for
    // any address the IdP asserts; ownership is what makes the assertion proof of the mailbox.
    const isIdpAuthoritative = isIdpAuthoritativeForDomain({ isAuthEnforced: organization.authEnforced, ownedDomain });

    // Verify the existing user's stored email domain + cross-org check
    if (account.alias && account.user) {
      await verifyEmailDomainOwnership({ email: account.user.username, orgId, emailDomainDAL });
    }

    // A stale, still-unverified alias may point at another user's account, so the port writes nothing to it and the
    // group mapping below skips it until the IdP proves control of it (the email-verification fallback issues no
    // session). Provisioning may have made a placeholder keyed on the IdP identifier instead of the mailbox; the port
    // adopts it rather than stranding what it was granted on an account nobody can sign in to.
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
      adoptPlaceholder: { orgId, rootOrgId: organization.rootOrgId || orgId },
      admission: {
        orgId,
        status: OrgMembershipStatus.Invited,
        refuseInactive: true,
        seatCheck: UserAliasType.OIDC,
        inviteEmail: account.alias ? undefined : sanitizedEmail
      },
      skipWritesWhenStale: true
    });

    const audits: TSignInAudit[] = [...resolution.audits];
    const platformAudit = (event: TSignInAudit["event"]): TSignInAudit => ({
      orgId,
      principal: null,
      actor: { type: ActorType.PLATFORM, metadata: {} },
      event
    });
    try {
      const { user } = resolution;
      if (resolution.isNewUser) {
        void telemetryService.sendPostHogEvents({
          event: PostHogEventTypes.UserSignedUp,
          distinctId: user.username ?? "",
          organizationId: orgId,
          properties: {
            username: user.username,
            email: user.email ?? "",
            signupMethod: "oidc"
          }
        });
      }

      if (manageGroupMemberships && !resolution.isStale) {
        const userGroups = await userGroupMembershipDAL.findGroupMembershipsByUserIdInOrg(user.id, orgId);
        const orgGroups = await groupDAL.findByOrgId(orgId);

        const { groupsToAddUserTo, groupsToRemoveUserFrom } = resolveOidcGroupMembershipChanges({
          idpGroups: groups,
          userGroupMemberships: userGroups,
          orgGroups
        });

        for await (const group of groupsToAddUserTo) {
          await addUsersToGroupByUserIds({
            userIds: [user.id],
            group,
            userDAL,
            userGroupMembershipDAL,
            orgDAL,
            membershipGroupDAL,
            projectKeyDAL,
            projectDAL,
            projectBotDAL,
            usageMeteringService
          });
        }

        if (groupsToAddUserTo.length) {
          audits.push(
            platformAudit({
              type: EventType.OIDC_GROUP_MEMBERSHIP_MAPPING_ASSIGN_USER,
              metadata: {
                userId: user.id,
                userEmail: user.email ?? user.username,
                assignedToGroups: groupsToAddUserTo.map(({ id, name }) => ({ id, name })),
                userGroupsClaim: groups
              }
            })
          );
        }

        for await (const group of groupsToRemoveUserFrom) {
          const { sendPamCancellations } = await removeUsersFromGroupByUserIds({
            userIds: [user.id],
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
            gatewayV2Service
          });
          sendPamCancellations();
        }

        if (groupsToRemoveUserFrom.length) {
          audits.push(
            platformAudit({
              type: EventType.OIDC_GROUP_MEMBERSHIP_MAPPING_REMOVE_USER,
              metadata: {
                userId: user.id,
                userEmail: user.email ?? user.username,
                removedFromGroups: groupsToRemoveUserFrom.map(({ id, name }) => ({ id, name })),
                userGroupsClaim: groups
              }
            })
          );
        }
      }

      await usageMeteringService.syncSeats(organization.id);

      await oidcConfigDAL.update({ orgId }, { lastUsed: new Date() });

      // The IdP is authoritative for identity in an org that enforces SSO, so the account is verified and a mailbox or
      // name changed there is carried onto it rather than left to go stale.
      const {
        user: signedIn,
        alias: _alias,
        ...session
      } = await federatedAccountService.signInWithExternalAccount({
        account: resolution,
        email: sanitizedEmail,
        authMethod: AuthMethod.OIDC,
        organizationId: organization.id,
        markVerified: isIdpAuthoritative,
        profileSync: isIdpAuthoritative ? { orgId, firstName, lastName } : undefined,
        requireAcceptedAccount: true,
        verificationMailFailure: {
          name: "OidcAuthError",
          messagePrefix:
            "Error sending email confirmation code for user registration - contact the Infisical instance admin. "
        },
        ip,
        userAgent,
        callbackPort: callbackPort ? Number(callbackPort) : undefined,
        idpMfa
      });

      return { ...session, audits: [...audits, ...session.audits], userId: signedIn.id };
    } catch (error) {
      throw withSignInAudits(error, audits);
    }
  };

  const updateOidcCfg = async ({
    allowedEmailDomains,
    configurationType,
    discoveryURL,
    actor,
    issuer,
    isActive,
    authorizationEndpoint,
    jwksUri,
    tokenEndpoint,
    userinfoEndpoint,
    clientId,
    clientSecret,
    manageGroupMemberships,
    jwtSignatureAlgorithm,
    mfaClaimName,
    mfaAmrValues
  }: TUpdateOidcCfgDTO) => {
    const organizationId = actor.org.id;
    const org = await orgDAL.findOne({ id: organizationId });

    if (!org) {
      throw new NotFoundError({
        message: `Organization with ID '${organizationId}' not found`
      });
    }

    const plan = await licenseService.getPlan(org.id);
    if (!plan.has(PlanFeature.OidcSso))
      throw new BadRequestError({
        message:
          "Failed to update OIDC SSO configuration due to plan restriction. Upgrade plan to update SSO configuration."
      });

    const permission = await orgPermissionService.getOrgPermission({
      actor,
      orgId: org.id,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Edit, subject: OrgPermissionSubjects.Sso });

    const existingCfg = await oidcConfigDAL.findOne({ orgId: org.id });
    if (!existingCfg) {
      throw new NotFoundError({
        message: `OIDC configuration for organization with ID '${org.id}' not found`
      });
    }

    if (org.googleSsoAuthEnforced && isActive) {
      throw new BadRequestError({
        message:
          "You cannot enable OIDC SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable OIDC SSO."
      });
    }

    if (isActive && !existingCfg.isActive) {
      await assertNoOtherActiveSsoMethod({
        orgId: org.id,
        method: SsoProvider.Oidc,
        otherMethods: { [SsoProvider.Saml]: samlConfigDAL, [SsoProvider.Ldap]: ldapConfigDAL }
      });
    }

    const { encryptor, decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: org.id
    });

    if (isActive) {
      const isSmtpConnected = await smtpService.verify();
      if (!isSmtpConnected) {
        throw new BadRequestError({
          message:
            "Cannot enable OIDC when there are issues with the instance's SMTP configuration. Verify the instance's SMTP settings and try again."
        });
      }
    }

    if (discoveryURL) {
      await blockLocalAndPrivateIpAddresses(discoveryURL);
    }
    if (jwksUri) {
      await blockLocalAndPrivateIpAddresses(jwksUri);
    }
    if (tokenEndpoint) {
      await blockLocalAndPrivateIpAddresses(tokenEndpoint);
    }
    if (userinfoEndpoint) {
      await blockLocalAndPrivateIpAddresses(userinfoEndpoint);
    }

    const normalizeDomains = (domains?: string | null) =>
      normalizeAllowedEmailDomains(domains ?? "")
        .split(", ")
        .sort()
        .join(", ");
    const decrypt = (cipherTextBlob?: Buffer | null) =>
      cipherTextBlob ? decryptor({ cipherTextBlob }).toString() : "";

    // Any change to OIDC config should not lock users out, if auth/scim is enforced prior to it
    const oidcConnectionConfigs: [unknown, unknown][] = [
      [configurationType, existingCfg.configurationType],
      [discoveryURL, existingCfg.discoveryURL],
      [issuer, existingCfg.issuer],
      [authorizationEndpoint, existingCfg.authorizationEndpoint],
      [tokenEndpoint, existingCfg.tokenEndpoint],
      [userinfoEndpoint, existingCfg.userinfoEndpoint],
      [jwksUri, existingCfg.jwksUri],
      [jwtSignatureAlgorithm, existingCfg.jwtSignatureAlgorithm],
      [isActive, existingCfg.isActive],
      [executeIfDefined(normalizeDomains, allowedEmailDomains), normalizeDomains(existingCfg.allowedEmailDomains)],
      [clientId, decrypt(existingCfg.encryptedOidcClientId)],
      [clientSecret, decrypt(existingCfg.encryptedOidcClientSecret)]
    ];
    const isConnectionChanged = oidcConnectionConfigs.some(([next, current]) => isPatchValueChanged(next, current));

    const shouldDisableEnforcement =
      isConnectionChanged && existingCfg.isActive && Boolean(org.authEnforced || org.scimEnabled);

    const updateQuery: TOidcConfigsUpdate = {
      allowedEmailDomains,
      configurationType,
      discoveryURL,
      issuer,
      authorizationEndpoint,
      tokenEndpoint,
      userinfoEndpoint,
      jwksUri,
      isActive,
      ...(isConnectionChanged && { lastUsed: null }),
      manageGroupMemberships,
      jwtSignatureAlgorithm,
      mfaClaimName,
      mfaAmrValues
    };

    if (clientId !== undefined) {
      updateQuery.encryptedOidcClientId = encryptor({ plainText: Buffer.from(clientId) }).cipherTextBlob;
    }

    if (clientSecret !== undefined) {
      updateQuery.encryptedOidcClientSecret = encryptor({ plainText: Buffer.from(clientSecret) }).cipherTextBlob;
    }

    const ssoConfig = await oidcConfigDAL.transaction(async (tx) => {
      const [cfg] = await oidcConfigDAL.update({ orgId: org.id }, updateQuery, tx);
      if (shouldDisableEnforcement) {
        await orgDAL.updateById(org.id, { authEnforced: false, scimEnabled: false }, tx);
      }
      return cfg;
    });
    recordSsoConfigChangeMetric({ provider: SsoProvider.Oidc, action: SsoConfigAction.Update, orgId: org.id });
    return { ...ssoConfig, organizationName: org.name, ssoEnforcementDisabled: shouldDisableEnforcement };
  };

  const createOidcCfg = async ({
    allowedEmailDomains,
    configurationType,
    discoveryURL,
    actor,
    issuer,
    isActive,
    authorizationEndpoint,
    jwksUri,
    tokenEndpoint,
    userinfoEndpoint,
    clientId,
    clientSecret,
    manageGroupMemberships,
    jwtSignatureAlgorithm,
    mfaClaimName,
    mfaAmrValues
  }: TCreateOidcCfgDTO) => {
    const organizationId = actor.org.id;
    const org = await orgDAL.findOne({ id: organizationId });
    if (!org) {
      throw new NotFoundError({
        message: `Organization with ID '${organizationId}' not found`
      });
    }

    const plan = await licenseService.getPlan(org.id);
    if (!plan.has(PlanFeature.OidcSso))
      throw new BadRequestError({
        message:
          "Failed to create OIDC SSO configuration due to plan restriction. Upgrade plan to update SSO configuration."
      });

    const permission = await orgPermissionService.getOrgPermission({
      actor,
      orgId: org.id,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Create, subject: OrgPermissionSubjects.Sso });

    await assertOrgHasVerifiedEmailDomain({ orgId: org.id, emailDomainDAL });

    if (org.googleSsoAuthEnforced && isActive) {
      throw new BadRequestError({
        message:
          "You cannot enable OIDC SSO while Google OAuth is enforced. Disable Google OAuth enforcement to enable OIDC SSO."
      });
    }

    if (isActive) {
      await assertNoOtherActiveSsoMethod({
        orgId: org.id,
        method: SsoProvider.Oidc,
        otherMethods: { [SsoProvider.Saml]: samlConfigDAL, [SsoProvider.Ldap]: ldapConfigDAL }
      });
    }

    if (discoveryURL) {
      await blockLocalAndPrivateIpAddresses(discoveryURL);
    }
    if (jwksUri) {
      await blockLocalAndPrivateIpAddresses(jwksUri);
    }
    if (tokenEndpoint) {
      await blockLocalAndPrivateIpAddresses(tokenEndpoint);
    }
    if (userinfoEndpoint) {
      await blockLocalAndPrivateIpAddresses(userinfoEndpoint);
    }

    const { encryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: org.id
    });

    const oidcCfg = await oidcConfigDAL
      .create({
        issuer,
        isActive,
        configurationType,
        discoveryURL,
        authorizationEndpoint,
        allowedEmailDomains,
        jwksUri,
        tokenEndpoint,
        userinfoEndpoint,
        orgId: org.id,
        manageGroupMemberships,
        jwtSignatureAlgorithm,
        mfaClaimName,
        mfaAmrValues,
        encryptedOidcClientId: encryptor({ plainText: Buffer.from(clientId) }).cipherTextBlob,
        encryptedOidcClientSecret: encryptor({ plainText: Buffer.from(clientSecret) }).cipherTextBlob
      })
      .catch((err: unknown) => {
        if (hasPostgresErrorCode(err, DatabaseErrorCode.UniqueViolation)) {
          throw new ConflictError({
            message: `An OIDC configuration already exists for organization with ID '${org.id}'.`
          });
        }
        throw err;
      });

    recordSsoConfigChangeMetric({ provider: SsoProvider.Oidc, action: SsoConfigAction.Create, orgId: org.id });

    return { ...oidcCfg, organizationName: org.name };
  };

  const deleteOidcCfg = async ({ actor }: TDeleteOidcCfgDTO) => {
    const organizationId = actor.org.id;
    const permission = await orgPermissionService.getOrgPermission({
      actor,
      orgId: organizationId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionSsoActions.Delete, subject: OrgPermissionSubjects.Sso });

    const oidcCfg = await oidcConfigDAL.findOne({ orgId: organizationId });
    if (!oidcCfg) {
      throw new NotFoundError({
        message: `OIDC configuration for organization with ID '${organizationId}' not found`
      });
    }

    const org = await orgDAL.findOne({ id: organizationId });

    const deletedCfg = await oidcConfigDAL.transaction(async (tx) => {
      const deleted = await oidcConfigDAL.deleteById(oidcCfg.id, tx);
      // SSO enforcement and SCIM both require an active SSO config; leaving them on would lock users out.
      // An inactive config may sit beside another method's active one, whose enforcement must stay.
      if (oidcCfg.isActive) {
        await orgDAL.updateById(organizationId, { authEnforced: false, scimEnabled: false }, tx);
      }
      return { ...deleted, organizationName: org.name };
    });

    recordSsoConfigChangeMetric({ provider: SsoProvider.Oidc, action: SsoConfigAction.Delete, orgId: organizationId });

    return deletedCfg;
  };

  const getOrgAuthStrategy = async (
    identifier: string,
    identifierType: "domain" | "orgSlug" = "domain",
    callbackPort?: string
  ) => {
    const appCfg = getConfig();

    let resolvedOrgId: string;

    if (identifierType === "domain") {
      const verifiedDomain = await findOrgIdByVerifiedDomain({ domain: identifier, emailDomainDAL });
      if (!verifiedDomain) {
        throw new ForbiddenRequestError({ message: "Failed to authenticate with OIDC SSO" });
      }
      resolvedOrgId = verifiedDomain.orgId;
    } else {
      const org = await orgDAL.findOne({ slug: identifier, rootOrgId: null });
      if (!org) {
        throw new ForbiddenRequestError({ message: "Failed to authenticate with OIDC SSO" });
      }
      resolvedOrgId = org.id;
    }

    const oidcCfg = await getOidc({
      type: "internal",
      organizationId: resolvedOrgId
    });

    if (!oidcCfg || !oidcCfg.isActive) {
      throw new ForbiddenRequestError({
        message: "Failed to authenticate with OIDC SSO"
      });
    }
    const org = await orgDAL.findOne({ id: resolvedOrgId });

    let issuer: Issuer;
    if (oidcCfg.configurationType === OIDCConfigurationType.DISCOVERY_URL) {
      if (!oidcCfg.discoveryURL) {
        throw new BadRequestError({
          message: "OIDC not configured correctly"
        });
      }
      issuer = await oidcClient.discoverIssuer(oidcCfg.discoveryURL);
    } else {
      if (
        !oidcCfg.issuer ||
        !oidcCfg.authorizationEndpoint ||
        !oidcCfg.jwksUri ||
        !oidcCfg.tokenEndpoint ||
        !oidcCfg.userinfoEndpoint
      ) {
        throw new BadRequestError({
          message: "OIDC not configured correctly"
        });
      }
      issuer = new OpenIdIssuer({
        issuer: oidcCfg.issuer,
        authorization_endpoint: oidcCfg.authorizationEndpoint,
        jwks_uri: oidcCfg.jwksUri,
        token_endpoint: oidcCfg.tokenEndpoint,
        userinfo_endpoint: oidcCfg.userinfoEndpoint
      });
    }

    await oidcClient.secureIssuer(issuer);

    const client = oidcClient.createClient(issuer, {
      client_id: oidcCfg.clientId,
      client_secret: oidcCfg.clientSecret,
      redirect_uris: [`${appCfg.SITE_URL}/api/v1/sso/oidc/callback`],
      id_token_signed_response_alg: oidcCfg.jwtSignatureAlgorithm
    });

    // Check if the OIDC provider supports PKCE
    const codeChallengeMethods = client.issuer.metadata.code_challenge_methods_supported;
    const supportsPKCE = Array.isArray(codeChallengeMethods) && codeChallengeMethods.includes("S256");

    const strategy = new OpenIdStrategy(
      {
        client,
        passReqToCallback: true,
        usePKCE: supportsPKCE,
        params: { prompt: "login", ...(supportsPKCE ? { code_challenge_method: "S256" } : {}) }
      },
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (_req: any, tokenSet: TokenSet, cb: any) => {
        const authMetricStartTime = performance.now();
        const claims = tokenSet.claims();
        if (!claims.email) {
          throw new BadRequestError({
            message: "Invalid request. Missing email claim."
          });
        }

        if (!matchesAllowedEmailDomain(claims.email, oidcCfg.allowedEmailDomains ?? "")) {
          throw new ForbiddenRequestError({
            message: "Email not allowed."
          });
        }

        const assertedName = resolveAssertedProfileName({
          givenName: claims?.given_name,
          familyName: claims?.family_name,
          displayName: claims?.name
        });
        if (!assertedName) {
          throw new BadRequestError({
            message: "Invalid request. Missing name claim."
          });
        }

        const groups = typeof claims.groups === "string" ? [claims.groups] : (claims.groups as string[] | undefined);

        oidcLogin({
          email: claims.email.toLowerCase(),
          externalId: claims.sub,
          firstName: assertedName.firstName,
          lastName: assertedName.lastName,
          orgId: org.id,
          ip: requestContext.get("ip") || "",
          userAgent: requestContext.get("userAgent") || "",
          groups,
          callbackPort,
          manageGroupMemberships: oidcCfg.manageGroupMemberships,
          idpMfa: matchIdpMfaSignal({ kind: "oidc", claims, config: oidcCfg })
        })
          .then((loginResult) => {
            cb(null, loginResult);

            if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
              authAttemptCounter.add(1, {
                "infisical.user.email": claims?.email?.toLowerCase(),
                "infisical.user.id": loginResult.userId,
                "infisical.organization.id": org.id,
                "infisical.organization.name": org.name,
                "infisical.auth.method": AuthAttemptAuthMethod.OIDC,
                "infisical.auth.result": AuthAttemptAuthResult.SUCCESS,
                "client.address": requestContext.get(RequestContextKey.Ip),
                "user_agent.original": requestContext.get(RequestContextKey.UserAgent)
              });
            }

            recordAuthAttemptMetric({
              startTime: authMetricStartTime,
              method: AuthAttemptAuthMethod.OIDC,
              result: AuthAttemptAuthResult.SUCCESS,
              orgId: org.id
            });
          })
          .catch(async (error: unknown) => {
            await signInAuditRecorder.record(signInAuditsOf(error));
            if (appCfg.OTEL_TELEMETRY_COLLECTION_ENABLED) {
              authAttemptCounter.add(1, {
                "infisical.user.email": claims?.email?.toLowerCase(),
                "infisical.organization.id": org.id,
                "infisical.organization.name": org.name,
                "infisical.auth.method": AuthAttemptAuthMethod.OIDC,
                "infisical.auth.result": AuthAttemptAuthResult.FAILURE,
                "client.address": requestContext.get(RequestContextKey.Ip),
                "user_agent.original": requestContext.get(RequestContextKey.UserAgent)
              });
            }

            recordAuthAttemptMetric({
              startTime: authMetricStartTime,
              method: AuthAttemptAuthMethod.OIDC,
              result: AuthAttemptAuthResult.FAILURE,
              orgId: org.id,
              error
            });

            cb(error);
          });
      }
    );

    return strategy;
  };

  const isOidcManageGroupMembershipsEnabled = async (orgId: string, actor: TActorContext) => {
    await orgPermissionService.getOrgPermission({ actor, orgId, scope: OrganizationActionScope.ParentOrganization });

    const oidcConfig = await oidcConfigDAL.findOne({
      orgId,
      isActive: true
    });

    return Boolean(oidcConfig?.manageGroupMemberships);
  };

  return {
    oidcLogin,
    getOrgAuthStrategy,
    getOidc,
    updateOidcCfg,
    createOidcCfg,
    deleteOidcCfg,
    isOidcManageGroupMembershipsEnabled
  };
};
