import slugify from "@sindresorhus/slugify";
import { Knex } from "knex";

import { OrganizationActionScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { Actor, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { Meter, PlanFeature, TLicenseService, TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import {
  FOREIGN_SSO_SESSION_ERROR_NAME,
  OrgPermissionActions,
  OrgPermissionGroupActions,
  OrgPermissionMemberActions,
  OrgPermissionSecretShareAction,
  OrgPermissionSubjects,
  TActorContextService,
  TOrganizationsService,
  TOrgMembershipService,
  TOrgPermissionService,
  TSsoSessionService
} from "@app/domains/platform/organizations/ce/module";
import type { TSignInService } from "@app/domains/platform/user-accounts/ce/module";
import { MfaPolicy, TOneTimeTokenService } from "@app/domains/platform/user-accounts/ce/module";
import { TOrgSsoSettingsService } from "@app/domains/platform/user-federation/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { TGroupDALFactory } from "@app/ee/services/group/group-dal";
import { TOidcConfigDALFactory } from "@app/ee/services/oidc/oidc-config-dal";
import { bootstrapPamProject } from "@app/ee/services/pam-project/pam-project-bootstrap";
import { terminatePamSessionsForUsers } from "@app/ee/services/pam-session/pam-session-access-fns";
import { TPamSessionDALFactory } from "@app/ee/services/pam-session/pam-session-dal";
import { TSamlConfigDALFactory } from "@app/ee/services/saml-config/saml-config-dal";
import { bootstrapSecretScanningProject } from "@app/ee/services/secret-scanning-v2/secret-scanning-v2-project-bootstrap";
import { ActorType, AuthMethod, MfaMethod } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto/cryptography";
import { generateUserSrpKeys } from "@app/lib/crypto/srp";
import { BadRequestError, ForbiddenRequestError, NotFoundError, UnauthorizedError } from "@app/lib/errors";
import { alphaNumericNanoId } from "@app/lib/nanoid";
import { TOrgMembershipDALFactory } from "@app/services/org-membership/org-membership-dal";
import { getDefaultOrgMembershipRoleForUpdateOrg } from "@app/services/org/org-role-fns";
import { TUserAliasDALFactory } from "@app/services/user-alias/user-alias-dal";

import { AuthModeJwtTokenPayload } from "../auth/auth-type";
import { bootstrapCertManagerProject } from "../cert-manager-instance/cert-manager-project-bootstrap";
import { TCertificatePolicyDALFactory } from "../certificate-policy/certificate-policy-dal";
import { TMembershipUserDALFactory } from "../membership-user/membership-user-dal";
import { TMembershipDALFactory } from "../membership/membership-dal";
import { TMembershipRoleDALFactory } from "../membership/membership-role-dal";
import { TProjectAccessRevokeServiceFactory } from "../membership/project-access-revoke-service";
import { TProjectMembershipDALFactory } from "../project-membership/project-membership-dal";
import { TProjectDALFactory } from "../project/project-dal";
import { TRoleDALFactory } from "../role/role-dal";
import { TSecretV2BridgeDALFactory } from "../secret-v2-bridge/secret-v2-bridge-dal";
import { TSmtpService } from "../smtp/smtp-service";
import { TUserDALFactory } from "../user/user-dal";
import { TOrgDALFactory } from "./org-dal";
import { TOrgDeletionServiceFactory } from "./org-deletion-service";
import { deleteOrgMembershipsFn } from "./org-fns";
import {
  TDeleteOrgMembershipDTO,
  TDeleteOrgMembershipsDTO,
  TFindAllOrgMembersDTO,
  TFindAllWorkspacesDTO,
  TGetOrgGroupsDTO,
  TGetOrgMembershipDTO,
  TListProjectMembershipsByOrgMembershipIdDTO,
  TUpdateOrgDTO,
  TUpdateOrgMembershipDTO
} from "./org-types";

type TOrgServiceFactoryDep = {
  orgMembershipService: TOrgMembershipService;
  organizationsService: Pick<TOrganizationsService, "within" | "getOrganization">;
  userAliasDAL: Pick<TUserAliasDALFactory, "delete">;
  secretV2BridgeDAL: Pick<TSecretV2BridgeDALFactory, "find" | "invalidateSecretCacheByProjectId">;
  orgDAL: TOrgDALFactory;
  orgDeletionService: Pick<TOrgDeletionServiceFactory, "deleteOrganization">;
  roleDAL: TRoleDALFactory;
  userDAL: TUserDALFactory;
  groupDAL: TGroupDALFactory;
  projectDAL: TProjectDALFactory;
  membershipDAL: TMembershipDALFactory;
  projectMembershipDAL: Pick<
    TProjectMembershipDALFactory,
    "findProjectMembershipsByUserId" | "findProjectMembershipsByUserIds"
  >;
  orgMembershipDAL: Pick<
    TOrgMembershipDALFactory,
    "findOrgMembershipById"
  >;
  membershipRoleDAL: TMembershipRoleDALFactory;
  orgSsoSettingsService: Pick<TOrgSsoSettingsService, "authorizeScimToggle">;
  orgPermissionService: TOrgPermissionService;
  actorContextService: TActorContextService;
  ssoSessionService: TSsoSessionService;
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  signInService: Pick<TSignInService, "issueUserTokens">;
  projectAccessRevokeService: Pick<TProjectAccessRevokeServiceFactory, "revokeActorsInOrgs">;
  membershipService: Pick<TMembershipService, "within">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  pamSessionDAL: Pick<TPamSessionDALFactory, "findLiveByOrgAndUserIds" | "update">;
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPAMConnectionDetails">;
  certificatePolicyDAL: Pick<TCertificatePolicyDALFactory, "create">;
};

export type TOrgServiceFactory = ReturnType<typeof orgServiceFactory>;

export const orgServiceFactory = ({
  orgMembershipService,
  organizationsService,
  userAliasDAL,
  orgDAL,
  orgDeletionService,
  secretV2BridgeDAL,
  userDAL,
  groupDAL,
  roleDAL,
  orgPermissionService,
  actorContextService,
  ssoSessionService,
  projectDAL,
  projectMembershipDAL,
  orgMembershipDAL,
  licenseService,
  usageMeteringService,
  orgSsoSettingsService,
  signInService,
  membershipRoleDAL,
  membershipDAL,
  projectAccessRevokeService,
  membershipService,
  auditLogService,
  certificatePolicyDAL,
  pamSessionDAL,
  gatewayV2Service
}: TOrgServiceFactoryDep) => {
  // For token refresh: the session has no request context in its org.
  const findOrganizationByIdForUser = async ({
    userId,
    authMethod,
    orgId
  }: {
    userId: string;
    authMethod: AuthMethod;
    orgId: string;
  }) => {
    const user = await userDAL.findById(userId);
    const actor = await actorContextService.forPrincipal({
      principal: {
        type: ActorType.USER,
        id: userId,
        username: user?.username ?? "",
        email: user?.email ?? null,
        authMethod,
        isSuperAdmin: false
      },
      orgId
    });
    const organization = await organizationsService.getOrganization({ actor, orgId });
    const ssoRefusal = await ssoSessionService.findSsoSessionRefusal(actor);
    if (ssoRefusal) {
      throw new ForbiddenRequestError({
        message: ssoRefusal.message,
        ...(ssoRefusal.name === FOREIGN_SSO_SESSION_ERROR_NAME ? { name: FOREIGN_SSO_SESSION_ERROR_NAME } : {})
      });
    }
    return organization;
  };

  /*
   * Get all organization an identity is part of
   * */
  const findIdentityOrganization = async (identityId: string) => {
    const org = await orgDAL.findIdentityOrganization(identityId);

    return org;
  };
  /*
   * Get all organization members
   * */
  const findAllOrgMembers = async ({ actor, orgId }: TFindAllOrgMembersDTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor, orgId });

    permission.assert({ action: OrgPermissionMemberActions.Read, subject: OrgPermissionSubjects.Member });

    const members = await orgDAL.findAllOrgMembers(orgId);
    return members;
  };

  // Group names and roles only go to callers who can read groups; the list itself just needs member read.
  const listOrgUserAccess = async ({ actor, orgId }: TFindAllOrgMembersDTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor, orgId });

    permission.assert({ action: OrgPermissionMemberActions.Read, subject: OrgPermissionSubjects.Member });
    const canReadGroups = permission.can({
      action: OrgPermissionGroupActions.Read,
      subject: OrgPermissionSubjects.Groups
    });

    const [members, groupAccess] = await Promise.all([
      orgDAL.findAllOrgMembers(orgId),
      orgDAL.findAllOrgGroupUserAccess(orgId)
    ]);

    const groupsByUserId = new Map(groupAccess.map(({ user, groups }) => [user.id, groups]));
    const groupsFor = (userId: string) => (canReadGroups ? (groupsByUserId.get(userId) ?? []) : []);
    const directUserIds = new Set(members.map((member) => member.user.id));

    return [
      ...members.map(({ user, ...membership }) => ({
        user,
        membership: { ...membership, status: membership.status || OrgMembershipStatus.Accepted },
        groups: groupsFor(user.id)
      })),
      ...groupAccess
        .filter(({ user }) => !directUserIds.has(user.id))
        .map(({ user }) => ({ user, membership: null, groups: groupsFor(user.id) }))
    ];
  };

  const getOrgGroups = async ({ actor, orgId }: TGetOrgGroupsDTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor, orgId });
    permission.assert({ action: OrgPermissionGroupActions.Read, subject: OrgPermissionSubjects.Groups });
    const groups = await groupDAL.findByOrgId(orgId);
    return groups;
  };

  const findOrgBySlug = async (slug: string) => {
    const org = await orgDAL.findOrgBySlug(slug);
    if (!org) {
      throw new NotFoundError({ message: `Organization with slug '${slug}' not found` });
    }

    return org;
  };

  const findAllWorkspaces = async ({ actor, orgId }: TFindAllWorkspacesDTO) => {
    await orgPermissionService.getOrgPermission({ actor, orgId, scope: OrganizationActionScope.Any });

    if (actor.principal.type === ActorType.USER) {
      const workspaces = await projectDAL.findUserProjects(actor.principal.id, orgId);
      return workspaces;
    }

    if (actor.principal.type === ActorType.IDENTITY) {
      const workspaces = await projectDAL.findIdentityProjects(actor.principal.id, orgId);
      return workspaces;
    }

    throw new BadRequestError({ message: "Invalid actor type" });
  };

  const addGhostUser = async (orgId: string, tx: Knex) => {
    const email = `sudo-${alphaNumericNanoId(16)}-${orgId}@infisical.com`; // We add a nanoid because the email is unique. And we have to create a new ghost user each time, so we can have access to the private key.

    const password = crypto.randomBytes(128).toString("hex");

    const user = await userDAL.create(
      {
        isGhost: true,
        authMethods: [AuthMethod.EMAIL],
        username: email,
        email,
        isAccepted: true
      },
      tx
    );

    const encKeys = await generateUserSrpKeys(email, password);

    await userDAL.upsertUserEncryptionKey(
      user.id,
      {
        encryptionVersion: 2,
        publicKey: encKeys.publicKey
      },
      tx
    );

    await orgMembershipService.within(sealKnexTransaction(tx)).addMember({
      orgId,
      actor: Actor.user(user.id),
      roles: [{ role: OrgMembershipRole.Admin, isTemporary: false }],
      customRoleIds: new Map(),
      status: OrgMembershipStatus.Accepted
    });

    return {
      user,
      keys: encKeys
    };
  };

  /*
   * Update organization details
   * */
  const updateOrg = async ({
    actor,
    orgId,
    data: {
      name,
      slug,
      scimEnabled,
      defaultMembershipRoleSlug,
      enforceMfa,
      allowedMfaMethods,
      allowSecretSharingOutsideOrganization,
      userTokenExpiration,
      secretsProductEnabled,
      pkiProductEnabled,
      kmsProductEnabled,
      scannerProductEnabled,
      shareSecretsProductEnabled,
      maxSharedSecretLifetime,
      maxSharedSecretViewLimit,
      blockDuplicateSecretSyncDestinations,
      allowCrossProjectSecretSharing,
      requireGatewayPools,
      mcpEnabled,
      secretShareBrandConfig
    }
  }: TUpdateOrgDTO) => {
    const appCfg = getConfig();
    const permission = await orgPermissionService.getOrgPermission({
      actor,
      orgId,
      scope: OrganizationActionScope.ParentOrganization
    });
    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.Settings });

    if (allowSecretSharingOutsideOrganization !== undefined) {
      permission.assert({
        action: OrgPermissionSecretShareAction.ManageSettings,
        subject: OrgPermissionSubjects.SecretShare
      });
    }

    if (secretShareBrandConfig !== undefined) {
      permission.assert({
        action: OrgPermissionSecretShareAction.ManageSettings,
        subject: OrgPermissionSubjects.SecretShare
      });
    }

    const plan = await licenseService.getPlan(orgId);

    if (secretShareBrandConfig !== undefined) {
      if (!plan.has(PlanFeature.SecretShareExternalBranding)) {
        throw new BadRequestError({
          message:
            "Failed to update secret share branding due to plan restriction. Upgrade plan to configure custom branding."
        });
      }
    }

    if (requireGatewayPools) {
      if (!plan.has(PlanFeature.GatewayPool)) {
        throw new BadRequestError({
          message:
            "Failed to require gateway pools due to plan restriction. Upgrade to Infisical Enterprise to use gateway pools."
        });
      }
    }

    if (enforceMfa !== undefined || allowedMfaMethods) {
      if (!plan.has(PlanFeature.EnforceMfa)) {
        throw new BadRequestError({
          message: "Failed to enforce user MFA due to plan restriction. Upgrade plan to enforce/un-enforce MFA."
        });
      }

      // Email codes need SMTP; passkeys and authenticator apps don't, so only an allowlist with email does.
      const orgBeforeUpdate = await orgDAL.findById(orgId);
      const willEnforceMfa = enforceMfa ?? orgBeforeUpdate?.enforceMfa;
      const willAllowEmail = (allowedMfaMethods ?? MfaPolicy.forOrg(orgBeforeUpdate).allowedMethods).includes(
        MfaMethod.EMAIL
      );
      if (willEnforceMfa && willAllowEmail && !appCfg.isSmtpConfigured) {
        throw new BadRequestError({
          message:
            "Email MFA codes need SMTP, which is not configured for this instance. Remove Email from the allowed MFA methods or configure SMTP."
        });
      }
    }

    if (scimEnabled !== undefined) {
      await orgSsoSettingsService.authorizeScimToggle({ actor, orgId, enabled: scimEnabled });
    }

    if (mcpEnabled !== undefined) {
      const org = await orgDAL.findById(orgId);
      if (org?.rootOrgId && org.rootOrgId !== org.id) {
        throw new BadRequestError({
          message:
            "MCP access can only be turned on or off in the parent organization. Switch to the parent organization and try again."
        });
      }
    }

    if (slug) {
      const existingOrg = await orgDAL.findOne({ slug, rootOrgId: null });
      if (existingOrg && existingOrg?.id !== orgId)
        throw new BadRequestError({ message: `Organization with slug ${slug} already exists` });
    }

    let defaultMembershipRole: string | undefined;
    if (defaultMembershipRoleSlug) {
      defaultMembershipRole = await getDefaultOrgMembershipRoleForUpdateOrg({
        membershipRoleSlug: defaultMembershipRoleSlug,
        orgId,
        roleDAL,
        plan
      });
    }

    const org = await orgDAL.updateById(orgId, {
      name,
      slug: slug ? slugify(slug) : undefined,
      scimEnabled,
      defaultMembershipRole,
      enforceMfa,
      allowedMfaMethods,
      allowSecretSharingOutsideOrganization,
      userTokenExpiration,
      secretsProductEnabled,
      pkiProductEnabled,
      kmsProductEnabled,
      scannerProductEnabled,
      shareSecretsProductEnabled,
      maxSharedSecretLifetime,
      maxSharedSecretViewLimit,
      blockDuplicateSecretSyncDestinations,
      allowCrossProjectSecretSharing,
      requireGatewayPools,
      mcpEnabled,
      secretShareBrandConfig
    });
    if (!org) throw new NotFoundError({ message: `Organization with ID '${orgId}' not found` });

    if (allowCrossProjectSecretSharing !== undefined) {
      const projectIds = await projectDAL.findOrgProjectIds(orgId);
      await Promise.all(projectIds.map((id) => secretV2BridgeDAL.invalidateSecretCacheByProjectId(id)));
    }

    return org;
  };

  /*
   * Create organization
   * */
  const createOrganization = async (
    {
      userId,
      orgName,
      blockIfUserHasCreatedOrg
    }: {
      userId?: string;
      orgName: string;
      // Set by the user-facing create-org endpoint, and only on cloud.
      blockIfUserHasCreatedOrg?: boolean;
    },
    trx?: Knex
  ) => {
    const createOrg = async (tx: Knex) => {
      const org = await organizationsService.within(sealKnexTransaction(tx)).createOrganization({
        name: orgName,
        creatorUserId: userId,
        limitToOneOrgPerCreator: blockIfUserHasCreatedOrg
      });

      await bootstrapCertManagerProject(
        {
          orgId: org.id,
          adminUserIds: userId ? [userId] : []
        },
        { projectDAL, membershipDAL, membershipRoleDAL, certificatePolicyDAL },
        tx
      );

      await bootstrapPamProject(
        {
          orgId: org.id,
          adminUserIds: userId ? [userId] : []
        },
        { projectDAL, membershipDAL, membershipRoleDAL },
        tx
      );

      // Orgs created from the admin console have no creator; their admins are invited afterwards, so the
      // project is left to the lazy resolver, which makes every org admin a project admin.
      if (userId) {
        await bootstrapSecretScanningProject(
          {
            orgId: org.id,
            adminUserIds: [userId]
          },
          { projectDAL, membershipDAL, membershipRoleDAL },
          tx
        );
      }

      return org;
    };

    const organization = await (trx ? createOrg(trx) : orgDAL.transaction(createOrg));

    // Seat sync calls the License Server and the usage event enqueues a job, so both wait for commit. A caller that
    // passed a tx runs them after its own commit.
    if (!trx) {
      await usageMeteringService.syncSeats(organization.id);
      usageMeteringService.emit(organization.id, Meter.PamIdentities);
    }

    return organization;
  };

  /*
   * Delete organization by id
   * */
  const deleteOrganizationById = async ({
    actor,
    authorizationHeader,
    userAgentHeader,
    ipAddress,
    orgId
  }: {
    actor: TActorContext;
    authorizationHeader?: string;
    userAgentHeader?: string;
    ipAddress: string;
    orgId: string;
  }) => {
    const permission = await orgPermissionService.getOrgPermission({ actor, orgId });
    const userId = actor.principal.id;
    if (!permission.hasRole({ slug: OrgMembershipRole.Admin })) {
      throw new ForbiddenRequestError({
        name: "DeleteOrganizationById",
        message: "Insufficient privileges"
      });
    }

    if (!authorizationHeader) {
      throw new UnauthorizedError({ name: "Authorization header not set on request." });
    }

    if (!userAgentHeader) {
      throw new BadRequestError({ name: "User agent not set on request." });
    }

    const cfg = getConfig();
    const authToken = authorizationHeader.replace("Bearer ", "");

    const decodedToken = crypto.jwt().verify(authToken, cfg.AUTH_SECRET) as AuthModeJwtTokenPayload;
    if (!decodedToken.authMethod) throw new UnauthorizedError({ name: "Auth method not found on existing token" });

    const organization = await orgDeletionService.deleteOrganization(orgId);

    // After commit: a new session needs nothing from the deleted org, and minting it inside the delete would hold the
    // delete's connection while the session is written.
    const user = await userDAL.findById(userId);
    const { access: accessToken, refresh: refreshToken } = await signInService.issueUserTokens({
      userId: user.id,
      authMethod: decodedToken.authMethod,
      issuingRootOrgId: decodedToken.issuingRootOrgId,
      ip: ipAddress,
      userAgent: userAgentHeader,
      isMfaVerified: decodedToken.isMfaVerified,
      mfaMethod: decodedToken.mfaMethod,
      idpMfaOrgId: decodedToken.idpMfaOrgId
    });

    return { organization, tokens: { accessToken, refreshToken } };
  };
  /*
   * Org membership management
   * Not another service because it has close ties with how an org works doesn't make sense to seperate them
   * */
  const updateOrgMembership = async ({
    role,
    isActive,
    orgId,
    actor,
    membershipId,
    metadata
  }: TUpdateOrgMembershipDTO) => {
    const change = await orgMembershipService.authorizeUserUpdate({
      actor,
      orgId,
      membershipId,
      role,
      isActive,
      metadata,
      assertTarget: ({ userId }) => {
        if (actor.principal.type === ActorType.USER && userId === actor.principal.id)
          throw new UnauthorizedError({ message: "Cannot update own organization membership" });
      }
    });

    let sendPamCancellations = () => {};

    const membership = await orgDAL.transaction(async (tx) => {
      const { membership: updated } = await orgMembershipService.within(sealKnexTransaction(tx)).applyChange(change);
      const { roles: _roles, ...updatedOrgMembership } = updated;

      if (isActive === false && updatedOrgMembership.actorUserId) {
        const childOrgs = await orgDAL.find({ rootOrgId: orgId }, { tx });
        sendPamCancellations = await terminatePamSessionsForUsers({
          orgIds: [orgId, ...childOrgs.map((el) => el.id)],
          userIds: [updatedOrgMembership.actorUserId],
          pamSessionDAL,
          gatewayV2Service,
          tx
        });
      }

      return updatedOrgMembership;
    });

    sendPamCancellations();

    return membership;
  };

  const getOrgMembership = async ({ membershipId, orgId, actor }: TGetOrgMembershipDTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor, orgId });
    permission.assert({ action: OrgPermissionMemberActions.Read, subject: OrgPermissionSubjects.Member });

    const membership = await orgMembershipDAL.findOrgMembershipById(membershipId);
    if (!membership) {
      throw new NotFoundError({ message: `Organization membership with ID '${membershipId}' not found` });
    }
    // Answered like an unknown id, so another org's membership ids cannot be probed.
    if (membership.orgId !== orgId) {
      throw new NotFoundError({ message: `Organization membership with ID '${membershipId}' not found` });
    }

    return membership;
  };

  const deleteOrgMembership = async ({ orgId, actor, membershipId }: TDeleteOrgMembershipDTO) => {
    await orgMembershipService.authorizeUserRemoval({ actor, orgId, membershipIds: [membershipId] });

    const [deletedMembership] = await deleteOrgMembershipsFn({
      orgMembershipIds: [membershipId],
      orgId,
      orgDAL,
      membershipService,
      userAliasDAL,
      usageMeteringService,
      userId: actor.principal.type === ActorType.USER ? actor.principal.id : undefined,
      projectAccessRevokeService,
      auditLogService
    });

    // Removing an org member cascades their project + group memberships, changing the identity meters.
    usageMeteringService.emit(orgId, Meter.SecretIdentities);
    usageMeteringService.emit(orgId, Meter.PamIdentities);
    return deletedMembership;
  };

  const bulkDeleteOrgMemberships = async ({ orgId, actor, membershipIds }: TDeleteOrgMembershipsDTO) => {
    await orgMembershipService.authorizeUserRemoval({ actor, orgId, membershipIds });

    const deletedMemberships = await deleteOrgMembershipsFn({
      orgMembershipIds: membershipIds,
      orgId,
      orgDAL,
      membershipService,
      userAliasDAL,
      usageMeteringService,
      userId: actor.principal.type === ActorType.USER ? actor.principal.id : undefined,
      projectAccessRevokeService,
      auditLogService
    });

    // Removing org members cascades their project + group memberships, changing the identity meters.
    usageMeteringService.emit(orgId, Meter.SecretIdentities);
    usageMeteringService.emit(orgId, Meter.PamIdentities);
    return deletedMemberships;
  };

  const listProjectMembershipsByOrgMembershipId = async ({
    orgMembershipId,
    orgId,
    actor,
    limit,
    offset,
    search,
    orderDirection,
    excludeProjectType
  }: TListProjectMembershipsByOrgMembershipIdDTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor, orgId });
    permission.assert({ action: OrgPermissionMemberActions.Read, subject: OrgPermissionSubjects.Member });

    const membership = await orgMembershipDAL.findOrgMembershipById(orgMembershipId);
    if (!membership) {
      throw new NotFoundError({ message: `Organization membership with ID '${orgMembershipId}' not found` });
    }
    if (membership.orgId !== orgId) throw new NotFoundError({ message: "Failed to find organization membership" });

    return projectMembershipDAL.findProjectMembershipsByUserId(orgId, membership.user.id, {
      limit,
      offset,
      search,
      orderDirection,
      excludeProjectType
    });
  };

  return {
    findOrganizationByIdForUser,
    findAllOrgMembers,
    listOrgUserAccess,
    findIdentityOrganization,
    updateOrg,
    createOrganization,
    deleteOrganizationById,
    getOrgMembership,
    deleteOrgMembership,
    findAllWorkspaces,
    addGhostUser,
    updateOrgMembership,
    // incident contacts
    getOrgGroups,
    listProjectMembershipsByOrgMembershipId,
    findOrgBySlug,
    bulkDeleteOrgMemberships
  };
};
