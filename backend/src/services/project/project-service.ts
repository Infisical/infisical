import { Knex } from "knex";

import {
  AccessScope,
  OrgMembershipRole,
  ProjectMembershipRole,
  ProjectType,
  ResourceType,
  TableName,
  TProjectEnvironments,
  TProjects
} from "@app/db/schemas";
import {
  ApplicationCertificatePermissionActions,
  ApplicationPermissionSub,
  TApplicationPermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import { InfisicalProjectTemplate, TProjectTemplateForProject, TProjectTemplateService } from "@app/domains/domains";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { Actor, TActorGrantsService, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import type { TAppConnectionsService } from "@app/domains/platform/app-connections/ce/module";
import { TInAppNotificationService, NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  Meter,
  PlanFeature,
  PlanLimit,
  TLicenseService,
  TUsageMeteringService
} from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionProjectActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import type { TInitialProjectMember } from "@app/domains/platform/project-management/ce/module";
import {
  ProjectProductPolicy,
  TProjectManagementService,
  TProjectRoleService
} from "@app/domains/platform/project-management/ce/module";
import {
  Project,
  TProjectsService,
  ProjectPermissionActions,
  ProjectPermissionAuditLogsActions,
  ProjectPermissionCertificateActions,
  ProjectPermissionCertificateAuthorityActions,
  ProjectPermissionMemberActions,
  ProjectPermissionPkiSubscriberActions,
  ProjectPermissionPkiTemplateActions,
  ProjectPermissionSecretActions,
  ProjectPermission,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { WorkflowIntegrationProvider } from "@app/domains/platform/workflow-integrations/ce/module";
import {
  SecretReadAccess,
  TProjectChatConfigService,
  TSecretsPermissionService
} from "@app/domains/secrets-manager/secrets/ce/module";
import { isWithinPlanAuditLogRetention } from "@app/ee/services/audit-log/audit-log-retention-fns";
import { TDynamicSecretLeaseDALFactory } from "@app/ee/services/dynamic-secret-lease/dynamic-secret-lease-dal";
import {
  getRestoredLeaseRevocationJobId,
  TDynamicSecretLeaseQueueServiceFactory
} from "@app/ee/services/dynamic-secret-lease/dynamic-secret-lease-queue";
import { THoneyTokenCleanupServiceFactory } from "@app/ee/services/honey-token/honey-token-cleanup-service";
import { THoneyTokenDALFactory } from "@app/ee/services/honey-token/honey-token-dal";
import { TProjectTemplateV2ServiceFactory } from "@app/ee/services/project-template-v2/project-template-v2-service";
import { ProjectTemplateV2ResourceType } from "@app/ee/services/project-template-v2/project-template-v2-types";
import { KeyStorePrefixes, KeyStoreTtls, PgSqlLock, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { withCache } from "@app/lib/cache/with-cache";
import { getProcessedPermissionRules } from "@app/lib/casl/permission-filter-utils";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto/cryptography";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, DatabaseError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { toIdSet } from "@app/lib/fn";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import { getResourceLimits, ResourceLimit, resourceLimitsForPlan } from "@app/lib/resource-limits";
import { recordLegacyRootKeyUsageMetric } from "@app/lib/telemetry/metrics";
import { OrgServiceActor, TActorInput } from "@app/lib/types";
import { TPkiSubscriberDALFactory } from "@app/services/pki-subscriber/pki-subscriber-dal";
import { TSecretSyncDALFactory } from "@app/services/secret-sync/secret-sync-dal";
import { TSecretV2BridgeDALFactory } from "@app/services/secret-v2-bridge/secret-v2-bridge-dal";

import { TGroupDALFactory } from "../../ee/services/group/group-dal";
import { TCertificateAuthorityDALFactory } from "../certificate-authority/certificate-authority-dal";
import { expandInternalCa } from "../certificate-authority/certificate-authority-fns";
import { TCertificateTemplateDALFactory } from "../certificate-template/certificate-template-dal";
import { TCertificateDALFactory } from "../certificate/certificate-dal";
import { resolveCurrentCertificateStatus } from "../certificate/certificate-fns";
import { TMembershipUserDALFactory } from "../membership-user/membership-user-dal";
import { TOrgDALFactory } from "../org/org-dal";
import { TPkiAlertDALFactory } from "../pki-alert/pki-alert-dal";
import { TPkiCollectionDALFactory } from "../pki-collection/pki-collection-dal";
import { TProjectEnvDALFactory } from "../project-env/project-env-dal";
import { TProjectMembershipDALFactory } from "../project-membership/project-membership-dal";
import { TRoleDALFactory } from "../role/role-dal";
import { ROOT_FOLDER_NAME, TSecretFolderDALFactory } from "../secret-folder/secret-folder-dal";
import { TSecretValueTrackingServiceFactory } from "../secret-value-tracking/secret-value-tracking-service";
import { SmtpTemplates, TSmtpService } from "../smtp/smtp-service";
import { TUserDALFactory } from "../user/user-dal";
import { TProjectAccessRequestDALFactory } from "./project-access-request-dal";
import { TProjectDALFactory } from "./project-dal";
import { TProjectQueueFactory } from "./project-queue";
import {
  TCreateProjectDTO,
  TDeleteProjectDTO,
  TDeleteProjectWorkflowIntegration,
  TEnableSecretBlindIndexDTO,
  TGetActivityTrendDTO,
  TGetDashboardStatsDTO,
  TGetProjectWorkflowIntegrationConfig,
  TListProjectAlertsDTO,
  TListProjectCasDTO,
  TListProjectCertificateTemplatesDTO,
  TListProjectCertsDTO,
  TListProjectPkiSubscribersDTO,
  TProjectAccessRequestDTO,
  TUpdateAuditLogsRetentionDTO,
  TUpdateProjectDTO,
  TUpdateProjectWorkflowIntegration,
  TUpgradeProjectDTO
} from "./project-types";

export const DEFAULT_PROJECT_ENVS = [
  { name: "Development", slug: "dev" },
  { name: "Staging", slug: "staging" },
  { name: "Production", slug: "prod" }
];

type TProjectServiceFactoryDep = {
  projectDAL: TProjectDALFactory;
  projectsService: TProjectsService;
  projectManagementService: TProjectManagementService;
  projectRoleService: Pick<TProjectRoleService, "resolveDefaultRole">;
  projectQueue: TProjectQueueFactory;
  secretValueTrackingService: Pick<TSecretValueTrackingServiceFactory, "enableForProject" | "getProjectStatus">;
  userDAL: TUserDALFactory;
  folderDAL: Pick<TSecretFolderDALFactory, "insertMany" | "findByProjectId">;
  projectEnvDAL: Pick<TProjectEnvDALFactory, "insertMany" | "find">;
  projectMembershipDAL: Pick<TProjectMembershipDALFactory, "findProjectGhostUser" | "findAllProjectMembers">;
  membershipUserDAL: Pick<TMembershipUserDALFactory, "findOne" | "delete" | "find">;
  groupDAL: Pick<TGroupDALFactory, "find">;
  machineIdentityService: Pick<TIdentityService, "within" | "findByIds">;
  membershipService: Pick<TMembershipService, "within">;
  actorGrantsService: Pick<TActorGrantsService, "listResourceMemberships">;
  projectChatConfigService: TProjectChatConfigService;
  pkiSubscriberDAL: Pick<TPkiSubscriberDALFactory, "find">;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "find" | "findWithAssociatedCa">;
  certificateDAL: Pick<
    TCertificateDALFactory,
    | "find"
    | "countCertificatesInProject"
    | "findWithPrivateKeyInfo"
    | "findActiveCertificatesForSync"
    | "countActiveCertificatesForSync"
    | "getDashboardStats"
    | "getActivityTrend"
    | "getPqcTrend"
  >;
  certificateTemplateDAL: Pick<TCertificateTemplateDALFactory, "getCertTemplatesByProjectId">;
  pkiAlertDAL: Pick<TPkiAlertDALFactory, "find">;
  pkiCollectionDAL: Pick<TPkiCollectionDALFactory, "find">;
  orgPermissionService: TOrgPermissionService;
  projectPermissionService: TProjectPermissionService;
  secretsPermissionService: TSecretsPermissionService;
  applicationPermissionService: TApplicationPermissionService;
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  smtpService: Pick<TSmtpService, "sendMail">;
  orgDAL: Pick<TOrgDALFactory, "findOne" | "findEffectiveOrgMembership">;
  keyStore: Pick<TKeyStoreFactory, "acquireLock" | "getItem" | "setItemWithExpiry" | "ttl">;
  roleDAL: Pick<TRoleDALFactory, "find" | "delete">;
  kmsKeyService: TKmsKeyService;
  projectTemplateService: Pick<TProjectTemplateService, "getTemplateByName">;
  projectTemplateV2Service: Pick<
    TProjectTemplateV2ServiceFactory,
    "getTemplateForProject" | "linkProjectToTemplate" | "lockTemplateForProject" | "lockGroupsLinkedToOrg"
  >;
  inAppNotificationService: Pick<TInAppNotificationService, "createUserNotifications">;
  projectAccessRequestDAL: Pick<
    TProjectAccessRequestDALFactory,
    "upsertPendingRequest" | "findPendingForRequesterInOrg"
  >;
  honeyTokenCleanupService: Pick<THoneyTokenCleanupServiceFactory, "revokeProjectHoneyTokens">;
  dynamicSecretLeaseDAL: Pick<TDynamicSecretLeaseDALFactory, "findExpiredByProjectId">;
  dynamicSecretQueueService: Pick<
    TDynamicSecretLeaseQueueServiceFactory,
    "setLeaseRevocation" | "unsetRestoredLeaseRevocation"
  >;
  secretV2BridgeDAL: Pick<TSecretV2BridgeDALFactory, "invalidateSecretCacheByProjectId">;
  honeyTokenDAL: Pick<THoneyTokenDALFactory, "countByOrgId" | "countByProjectIdIncludingDeletedEnvironments">;
  secretSyncDAL: Pick<TSecretSyncDALFactory, "countByOrgId" | "countByProjectId">;
  appConnectionsService: Pick<TAppConnectionsService, "within">;
};

export type TProjectServiceFactory = ReturnType<typeof projectServiceFactory>;

// Cosmetic overrides for requestProjectAccess; unlisted types fall back to the raw type/name.
const PROJECT_ACCESS_REQUEST_URL_SLUGS: Partial<Record<ProjectType, string>> = {
  [ProjectType.SecretManager]: "secret-management"
};

const PROJECT_ACCESS_REQUEST_PRODUCT_LABELS: Partial<Record<ProjectType, string>> = {
  [ProjectType.CertificateManager]: "Certificate Manager",
  [ProjectType.SecretScanning]: "Secret Scanning",
  [ProjectType.PAM]: "Privileged Access Manager"
};

export const projectServiceFactory = ({
  projectDAL,
  projectsService,
  projectManagementService,
  projectRoleService,
  projectQueue,
  secretValueTrackingService,
  orgPermissionService,
  projectPermissionService,
  secretsPermissionService,
  applicationPermissionService,
  orgDAL,
  userDAL,
  folderDAL,
  projectMembershipDAL,
  projectEnvDAL,
  licenseService,
  usageMeteringService,
  certificateAuthorityDAL,
  certificateDAL,
  certificateTemplateDAL,
  pkiCollectionDAL,
  pkiAlertDAL,
  pkiSubscriberDAL,
  keyStore,
  kmsKeyService,
  projectChatConfigService,
  projectTemplateService,
  projectTemplateV2Service,
  smtpService,
  inAppNotificationService,
  machineIdentityService,
  membershipService,
  membershipUserDAL,
  actorGrantsService,
  roleDAL,
  groupDAL,
  projectAccessRequestDAL,
  honeyTokenCleanupService,
  dynamicSecretLeaseDAL,
  dynamicSecretQueueService,
  secretV2BridgeDAL,
  honeyTokenDAL,
  secretSyncDAL,
  appConnectionsService
}: TProjectServiceFactoryDep) => {
  // The (orgId, slug) unique index already refuses a taken slug; this only names the cause when the holder is
  // a project pending deletion.
  const $throwIfSlugHeldByDeletedProject = async (orgId: string, slug: string, tx?: Knex) => {
    const [slugHolder] = await projectDAL.findIncludingExpired({ orgId, slug }, { tx });
    if (slugHolder?.deleteAfter) {
      throw new BadRequestError({
        message:
          new Date(slugHolder.deleteAfter).getTime() > Date.now()
            ? `Project slug '${slug}' is held by a pending-deletion project. Permanently delete that project first, then retry.`
            : `Project slug '${slug}' is held by a project that is being permanently deleted. Try again in a few minutes.`
      });
    }
  };

  /*
   * Create workspace. Make user the admin
   * */
  const createProject = async ({
    actor,
    projectName: workspaceName,
    projectDescription: workspaceDescription,
    slug: projectSlug,
    kmsKeyId,
    tx: trx,
    plan: callerPlan,
    createDefaultEnvs = true,
    template = InfisicalProjectTemplate.Default,
    templateV2Id,
    type = ProjectType.SecretManager,
    hasDeleteProtection
  }: TCreateProjectDTO) => {
    if (type === ProjectType.IacManagement && !getConfig().INTERNAL_INFRA_MANAGEMENT_ENABLED) {
      throw new BadRequestError({ message: "Infrastructure Management is not available on this instance." });
    }
    const productPolicy = ProjectProductPolicy.forType(type);
    if (templateV2Id && template !== InfisicalProjectTemplate.Default)
      throw new BadRequestError({ message: 'Send either "template" or "templateV2Id", not both.' });
    productPolicy.assertCanCreate({
      usesTemplate: template !== InfisicalProjectTemplate.Default || Boolean(templateV2Id)
    });

    const organization = await orgDAL.findOne({ id: actor.org.id });
    const permission = await orgPermissionService.getOrgPermission({ actor, orgId: organization.id });

    if (
      permission.cannot({ action: OrgPermissionActions.Create, subject: OrgPermissionSubjects.Workspace }) &&
      permission.cannot({ action: OrgPermissionProjectActions.Create, subject: OrgPermissionSubjects.Project })
    ) {
      throw new ForbiddenRequestError({ message: "You don't have permission to create a project" });
    }

    // Before the transaction: a plan cache miss calls the License Server.
    const plan = callerPlan ?? (await licenseService.getPlan(organization.id));
    const resourceLimits = resourceLimitsForPlan(plan);

    // Resolved before the transaction: its reads use their own connections, which a create waiting on the org lock
    // below would otherwise hold while the pool runs dry.
    const templateV2 = templateV2Id
      ? await projectTemplateV2Service.getTemplateForProject({ actor, templateId: templateV2Id, type })
      : null;

    const results = await (trx || projectDAL).transaction(async (tx) => {
      await tx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.CreateProject(organization.id)]);

      // Counted under the lock on this transaction, so concurrent creates and restores can't pass the limit
      // together, and an import creating many projects in one transaction counts the ones it already made.
      if (plan.isLimited(PlanLimit.Projects) && productPolicy.countsTowardPlanLimit) {
        const currentProjectCount = await projectsService
          .within(sealKnexTransaction(tx))
          .lockAndCountWorkspaces(organization.id);
        if (plan.exceeds(PlanLimit.Projects, currentProjectCount)) {
          throw new BadRequestError({
            message: "Failed to create workspace due to plan limit reached. Upgrade plan to add more workspaces."
          });
        }
      }

      if (productPolicy.countsTowardProjectsPerOrgCap && resourceLimits.max(ResourceLimit.ProjectsPerOrg) !== null) {
        // The limit spans the root org and its sub-orgs, so sub-orgs cannot multiply it.
        resourceLimits.assertWithin({
          limit: ResourceLimit.ProjectsPerOrg,
          used: await projectDAL.countActiveByTypeInOrgTree(actor.org.rootOrgId, ProjectType.SecretManager, tx),
          describe: (max) =>
            `Your organization and its sub-organizations already have the maximum of ${max} Secrets Management projects. Delete projects you no longer use before creating another.`
        });
      }

      if (productPolicy.isLimitedToOnePerOrg) {
        const [existingProject] = await projectDAL.find({ orgId: organization.id, type }, { limit: 1, tx });
        productPolicy.assertFirstInOrg({ orgHasProject: Boolean(existingProject) });
      }

      if (kmsKeyId) {
        if (permission.cannot({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.Kms })) {
          throw new ForbiddenRequestError({ message: "You don't have permission to use this KMS key" });
        }

        const kms = await kmsKeyService.within(sealKnexTransaction(tx)).getKmsById(kmsKeyId);

        if (kms.orgId !== organization.id) {
          throw new ForbiddenRequestError({
            message: "KMS does not belong in the organization"
          });
        }

        // an internal key here belongs to another project or to the org
        if (!kms.isExternal) {
          throw new BadRequestError({
            message: "Only an external KMS key can be assigned to a project"
          });
        }
      }

      let projectTemplate: TProjectTemplateForProject | null = null;

      switch (template) {
        case InfisicalProjectTemplate.Default:
          projectTemplate = null;
          break;
        default:
          projectTemplate = await projectTemplateService.getTemplateByName({ name: template, actor });
      }

      // A template saved under a higher environment limit (before a plan change) can list more than the plan allows.
      const templateEnvironments = projectTemplate?.environments ?? templateV2?.environments;
      const templateName = projectTemplate?.name ?? templateV2?.name;
      if (templateEnvironments && plan.exceeds(PlanLimit.Environments, 0, templateEnvironments.length)) {
        throw new BadRequestError({
          message: `Project template '${templateName}' has ${templateEnvironments.length} environments, more than the ${plan.limit(PlanLimit.Environments)} your plan allows in a project. Remove environments from the template or upgrade your plan.`
        });
      }

      // Users match by username among the org's members (any status), groups by slug and identities by id in the org.
      const templateMembers: TInitialProjectMember[] = [];
      let creatorAddedViaTemplate = false;
      if (projectTemplate) {
        const templateHasAdmin = projectTemplate.users?.some((u) => u.roles.includes(ProjectMembershipRole.Admin));

        if (projectTemplate.users?.length) {
          const users = await userDAL.find({
            $in: { username: projectTemplate.users.map((u) => u.username.toLowerCase()) }
          });
          // If template has an admin, include the creator in template users, otherwise exclude them
          const usersToProcess = templateHasAdmin ? users : users.filter((u) => u.id !== actor.principal.id);
          if (usersToProcess.length) {
            const orgMemberships = await membershipUserDAL.find(
              {
                scopeOrgId: organization.id,
                scope: AccessScope.Organization,
                $in: { actorUserId: usersToProcess.map((u) => u.id) }
              },
              { tx }
            );
            const orgMemberIds = new Set(orgMemberships.map((m) => m.actorUserId));
            const usernameToRoles = new Map(projectTemplate.users.map((u) => [u.username.toLowerCase(), u.roles]));
            for (const user of usersToProcess.filter((u) => orgMemberIds.has(u.id))) {
              if (templateHasAdmin && user.id === actor.principal.id) creatorAddedViaTemplate = true;
              templateMembers.push({
                actor: Actor.user(user.id),
                roles: usernameToRoles.get(user.username.toLowerCase()) ?? []
              });
            }
          }
        }

        if (projectTemplate.groups?.length) {
          const groups = await groupDAL.find({
            orgId: organization.id,
            $in: { slug: projectTemplate.groups.map((g) => g.groupSlug.toLowerCase()) }
          });
          const groupSlugToRoles = new Map(projectTemplate.groups.map((g) => [g.groupSlug.toLowerCase(), g.roles]));
          for (const group of groups) {
            templateMembers.push({
              actor: Actor.group(group.id),
              roles: groupSlugToRoles.get(group.slug.toLowerCase()) ?? []
            });
          }
        }

        if (projectTemplate.identities?.length) {
          const orgIdentities = (
            await machineIdentityService.findByIds(projectTemplate.identities.map((i) => i.identityId))
          ).filter((identity) => identity.orgId === organization.id);
          const identityIdToRoles = new Map(projectTemplate.identities.map((i) => [i.identityId, i.roles]));
          for (const identity of orgIdentities) {
            templateMembers.push({
              actor: Actor.identity(identity.id),
              roles: identityIdToRoles.get(identity.id) ?? []
            });
          }
        }
      }

      // v2 templates store members by id, already narrowed to the ones with active org access.
      const templateV2Members: { templateItemId: string; userId?: string; groupId?: string; identityId?: string }[] =
        [];
      if (templateV2) {
        await projectTemplateV2Service.lockTemplateForProject({ templateId: templateV2.id, name: templateV2.name }, tx);
        // Rechecked under the org-access locks: a member removed after the template was read must not get project
        // roles back.
        const reachable = await membershipService.within(sealKnexTransaction(tx)).lockAndFindActorsWithOrgAccess({
          orgId: organization.id,
          rootOrgId: actor.org.rootOrgId,
          userIds: templateV2.users.map((user) => user.userId),
          identityIds: templateV2.identities.map((identity) => identity.identityId)
        });
        const linkedGroupIds = await projectTemplateV2Service.lockGroupsLinkedToOrg(
          { orgId: organization.id, groupIds: templateV2.groups.map((group) => group.groupId) },
          tx
        );
        const users = templateV2.users.filter((user) => reachable.userIds.has(user.userId));
        const identities = templateV2.identities.filter((identity) => reachable.identityIds.has(identity.identityId));
        const templateHasAdmin = users.some((user) => user.roles.includes(ProjectMembershipRole.Admin));
        users.forEach((user) => {
          if (user.userId === actor.principal.id) {
            if (!templateHasAdmin) return;
            creatorAddedViaTemplate = true;
          }
          templateMembers.push({ actor: Actor.user(user.userId), roles: user.roles });
          templateV2Members.push({ templateItemId: user.id, userId: user.userId });
        });
        templateV2.groups.forEach((group) => {
          if (!linkedGroupIds.has(group.groupId)) return;
          templateMembers.push({ actor: Actor.group(group.groupId), roles: group.roles });
          templateV2Members.push({ templateItemId: group.id, groupId: group.groupId });
        });
        identities.forEach((identity) => {
          templateMembers.push({ actor: Actor.identity(identity.identityId), roles: identity.roles });
          templateV2Members.push({ templateItemId: identity.id, identityId: identity.identityId });
        });
      }

      // Checked here rather than on save, so a template saved before a plan change is held to today's caps too.
      const roleSlugs = (projectTemplate?.packedRoles ?? templateV2?.roles)?.map((role) => role.slug);
      if (roleSlugs) {
        resourceLimits.assertWithin({
          limit: ResourceLimit.ProjectRolesPerProject,
          used: 0,
          adding: roleSlugs.length,
          describe: (max) =>
            `Project template '${templateName}' has ${roleSlugs.length} custom roles, more than the ${max} your plan allows in a project. Remove roles from the template or upgrade your plan.`
        });
        // Mirrors project create, which skips members left with no role it knows.
        const knownRoles = new Set<string>([...Object.values(ProjectMembershipRole), ...roleSlugs]);
        const templateGroupCount = templateMembers.filter(
          (member) => member.actor.type === "group" && member.roles.some((role) => knownRoles.has(role))
        ).length;
        resourceLimits.assertWithin({
          limit: ResourceLimit.GroupMembershipsPerProject,
          used: 0,
          adding: templateGroupCount,
          describe: (max) =>
            `Project template '${templateName}' adds ${templateGroupCount} groups, more than the ${max} your plan allows in a project. Remove groups from the template or upgrade your plan.`
        });
      }

      // The creator becomes the project's admin, unless the template already added it with the roles it gives.
      let creator: Actor | null = null;
      if (actor.principal.type === ActorType.USER && !creatorAddedViaTemplate) {
        const user = await userDAL.findUserEncKeyByUserId(actor.principal.id, tx);
        if (!user) {
          throw new Error("User not found");
        }
        creator = Actor.user(user.id);
      } else if (actor.principal.type === ActorType.IDENTITY) {
        const identityOrgMembership = await orgDAL.findEffectiveOrgMembership({
          actorType: ActorType.IDENTITY,
          actorId: actor.principal.id,
          orgId: organization.id,
          tx
        });
        if (!identityOrgMembership) {
          throw new NotFoundError({
            message: `Failed to find identity with id '${actor.principal.id}'`
          });
        }
        creator = Actor.identity(actor.principal.id);
      }

      const project = await projectManagementService.within(sealKnexTransaction(tx)).createProject({
        project: {
          orgId: organization.id,
          name: workspaceName,
          description: workspaceDescription,
          slug: projectSlug,
          type,
          kmsSecretManagerKeyId: kmsKeyId,
          hasDeleteProtection
        },
        template: projectTemplate
          ? { roles: projectTemplate.packedRoles, members: templateMembers }
          : templateV2 && {
              roles: templateV2.roles.map(({ name, slug, permissions }) => ({ name, slug, permissions })),
              members: templateMembers
            },
        creator
      });

      // set default environments and root folder for provided environments
      let envs: TProjectEnvironments[] = [];

      const createdIdentityIdsByItemId = new Map<string, string>();
      if (projectTemplate || templateV2) {
        if (templateEnvironments?.length) {
          envs = await projectEnvDAL.insertMany(
            templateEnvironments.map(({ name, slug, position }) => ({ name, slug, position, projectId: project.id })),
            tx
          );
          await folderDAL.insertMany(
            envs.map(({ id }) => ({ name: ROOT_FOLDER_NAME, envId: id, version: 1 })),
            tx
          );
        }

        // Add template (project owned) identities to the project
        const projectManagedIdentities: { id?: string; name: string; roles: string[] }[] =
          projectTemplate?.projectManagedIdentities ?? templateV2?.projectManagedIdentities ?? [];
        if (projectManagedIdentities.length) {
          const projectRoles = await roleDAL.find({ projectId: project.id }, { tx });
          const roleSlugToId = new Map(projectRoles.map((r) => [r.slug, r.id]));

          for await (const templateIdentity of projectManagedIdentities) {
            const newIdentity = await machineIdentityService.within(sealKnexTransaction(tx)).createIdentity({
              name: templateIdentity.name,
              orgId: project.orgId,
              projectId: project.id
            });
            if (templateIdentity.id) createdIdentityIdsByItemId.set(templateIdentity.id, newIdentity.id);

            const memberships = membershipService.within(sealKnexTransaction(tx));
            const identityActor = Actor.identity(newIdentity.id);
            await memberships.addMembers({
              scope: { scope: AccessScope.Organization, orgId: project.orgId },
              actors: [identityActor],
              roles: [{ role: OrgMembershipRole.NoAccess, isTemporary: false }],
              customRoleIds: new Map()
            });

            const isBuiltIn = (slug: string) =>
              Object.values(ProjectMembershipRole).includes(slug as ProjectMembershipRole);
            // A custom slug the project no longer has is skipped, as it always has been. With nothing left the
            // identity joins with no-access: a membership needs a role, and that grants what a roleless one did.
            const assignableRoles = templateIdentity.roles.filter((slug) => isBuiltIn(slug) || roleSlugToId.has(slug));
            await memberships.addMembers({
              scope: { scope: AccessScope.Project, orgId: project.orgId, projectId: project.id },
              actors: [identityActor],
              roles: (assignableRoles.length ? assignableRoles : [ProjectMembershipRole.NoAccess]).map((role) => ({
                role,
                isTemporary: false
              })),
              customRoleIds: new Map(
                assignableRoles
                  .filter((slug) => !isBuiltIn(slug))
                  .map((slug) => [slug, roleSlugToId.get(slug) as string])
              )
            });
          }
        }
        if (templateV2) {
          const envIdsBySlug = new Map(envs.map((env) => [env.slug, env.id]));
          const roleIdsBySlug = new Map(
            (await roleDAL.find({ projectId: project.id }, { tx })).map((role) => [role.slug, role.id])
          );
          const resource = (
            resourceType: ProjectTemplateV2ResourceType,
            templateItemId: string,
            resourceId?: string
          ) => (resourceId ? [{ resourceType, resourceId, templateItemId }] : []);
          await projectTemplateV2Service.linkProjectToTemplate(
            {
              templateId: templateV2.id,
              revision: templateV2.revision,
              projectId: project.id,
              resources: [
                ...templateV2.environments.flatMap((env) =>
                  resource(ProjectTemplateV2ResourceType.Environment, env.id, envIdsBySlug.get(env.slug))
                ),
                ...templateV2.roles.flatMap((role) =>
                  resource(ProjectTemplateV2ResourceType.Role, role.id, roleIdsBySlug.get(role.slug))
                ),
                ...[...createdIdentityIdsByItemId].flatMap(([itemId, identityId]) =>
                  resource(ProjectTemplateV2ResourceType.Identity, itemId, identityId)
                )
              ],
              members: templateV2Members
            },
            tx
          );
        }
      } else if (createDefaultEnvs && productPolicy.createsDefaultEnvironments) {
        envs = await projectEnvDAL.insertMany(
          DEFAULT_PROJECT_ENVS.map((el, i) => ({ ...el, projectId: project.id, position: i + 1 })),
          tx
        );
        await folderDAL.insertMany(
          envs.map(({ id }) => ({ name: ROOT_FOLDER_NAME, envId: id, version: 1 })),
          tx
        );
      }

      return {
        ...project,
        template: projectTemplate
          ? { id: projectTemplate.id, name: projectTemplate.name, version: 1 as const }
          : templateV2 && { id: templateV2.id, name: templateV2.name, version: 2 as const },
        environments: envs,
        deletedEnvironments: [] as {
          id: string;
          name: string;
          slug: string;
          deleteAfter: Date;
          softDeletedAt: Date;
          deletedBy:
            | {
                type: "user";
                id: string;
                email: string | null;
                username: string | null;
                firstName: string | null;
                lastName: string | null;
              }
            | { type: "identity"; id: string; name: string }
            | null;
        }[],
        _id: project.id
      };
    });

    // New projects seed members, so re-meter seats. The counters filter by project type.
    usageMeteringService.emit(results.orgId, Meter.SecretIdentities);
    usageMeteringService.emit(results.orgId, Meter.PamIdentities);
    return results;
  };

  const deleteProject = async ({ actor, filter, hardDelete = false }: TDeleteProjectDTO) => {
    const project = await projectDAL.findProjectByFilter(filter);

    await projectManagementService.authorizeDelete({ actor, project });

    if (project.type === ProjectType.CertificateManager) {
      const certManagerProjects = await projectDAL.find({
        orgId: project.orgId,
        type: ProjectType.CertificateManager
      });
      if (certManagerProjects.length <= 1) {
        throw new BadRequestError({
          message:
            "Cannot delete the last Certificate Manager project in this organization. Create another Certificate Manager project first."
        });
      }
      const org = await orgDAL.findOne({ id: project.orgId });
      if (org?.defaultCertManagerProjectId === project.id) {
        throw new BadRequestError({
          message:
            "Cannot delete the active Certificate Manager project. Set another project as active in Organization Settings → Certificate Manager first."
        });
      }
    }

    const { allowCrossProjectSecretSharing } = (await orgDAL.findOne({ id: project.orgId })) ?? {};

    let lock: Awaited<ReturnType<typeof keyStore.acquireLock>> | undefined;
    try {
      lock = await keyStore.acquireLock([KeyStorePrefixes.ProjectDeleteLock(project.id)], 30_000, {
        retryCount: 0
      });
    } catch {
      throw new BadRequestError({
        message: "Project is already being deleted."
      });
    }

    try {
      // Deleting a project that shares folders with other projects would silently drop those secrets from
      // their imports, references and syncs, so that access must be revoked first. With sharing off, grants
      // are ignored.
      const sharedWith = allowCrossProjectSecretSharing ? await projectDAL.findProjectsSharedWith(project.id) : [];
      if (sharedWith.length) {
        const preview = sharedWith
          .slice(0, 5)
          .map(({ name }) => `'${name}'`)
          .join(", ");
        const remaining = sharedWith.length - 5;
        throw new BadRequestError({
          message: `Project '${project.name}' can't be deleted while it shares secrets with other projects: ${remaining > 0 ? `${preview}, and ${remaining} more` : preview}. Revoke their access in Project Settings → Policies → Cross-Project Secret Sharing first, then retry.`
        });
      }

      // Once soft-deleted the project's KMS key no longer resolves, so the honey token credentials can only
      // be decrypted, and their provider users revoked, before this point.
      await honeyTokenCleanupService.revokeProjectHoneyTokens(project.id);

      // One UPDATE hides the project from every read. The hard-delete worker runs the cascade once deleteAfter passes.
      const { project: softDeletedProject, hasGracePeriod } = await projectManagementService.softDelete({
        actor,
        project,
        hardDelete
      });

      // Cached reads of this project and of the projects it shares with would keep serving its secrets.
      await secretV2BridgeDAL.invalidateSecretCacheByProjectId(project.id);
      // The soft-deleted project drops out of the meters' counts, so its members no longer count.
      usageMeteringService.emit(project.orgId, Meter.SecretIdentities);
      usageMeteringService.emit(project.orgId, Meter.PamIdentities);
      return { ...softDeletedProject, slug: project.slug, hardDelete: !hasGracePeriod };
    } finally {
      await lock.release();
    }
  };

  const restoreProject = async ({ projectId, ...dto }: { projectId: string } & TActorInput) => {
    const project = await projectManagementService.findDeletedProject({ actor: dto.actor, projectId });
    Project.restore(project).assertRestorable();

    // The hard-delete worker holds this lock while it purges, so a restore can't land mid-purge.
    let lock: Awaited<ReturnType<typeof keyStore.acquireLock>> | undefined;
    try {
      lock = await keyStore.acquireLock([KeyStorePrefixes.ProjectDeleteLock(project.id)], 30_000, {
        retryCount: 0
      });
    } catch {
      throw new BadRequestError({
        message: "Cannot restore project: it is being permanently deleted."
      });
    }

    try {
      // Re-read under the lock: an overlapping restore may have just finished, and this one failing later
      // would cancel the revocations it queued.
      await projectManagementService.findDeletedProject({ actor: dto.actor, projectId });

      // Revoking a lease that expired while the project was deleted fails because the project can't be
      // resolved, and its retries may have run out, so queue those revocations again. They're queued
      // before the restore so a queue failure leaves the project deleted and the restore retryable, and
      // delayed so they run after it commits.
      const expiredLeases = await dynamicSecretLeaseDAL.findExpiredByProjectId(project.id);
      const revokeAt = new Date(Date.now() + 60_000);
      await Promise.all(
        expiredLeases.map((lease) =>
          dynamicSecretQueueService.setLeaseRevocation(
            lease.id,
            lease.dynamicSecretId,
            revokeAt,
            getRestoredLeaseRevocationJobId(lease.id)
          )
        )
      );

      let restoredProject: TProjects;
      try {
        const plan = await licenseService.getPlan(project.orgId);

        // A deleted project's honey tokens and syncs don't count toward their limits, so restoring it can
        // exceed them.
        if (plan.isLimited(PlanLimit.HoneyTokens)) {
          const projectHoneyTokenCount = await honeyTokenDAL.countByProjectIdIncludingDeletedEnvironments(project.id);
          if (
            projectHoneyTokenCount &&
            plan.exceeds(PlanLimit.HoneyTokens, await honeyTokenDAL.countByOrgId(project.orgId), projectHoneyTokenCount)
          ) {
            throw new BadRequestError({
              message:
                "Failed to restore project due to honey token limit reached. Upgrade plan or revoke an existing honey token."
            });
          }
        }

        if (plan.isLimited(PlanLimit.SecretSyncs)) {
          const projectSecretSyncCount = await secretSyncDAL.countByProjectId(project.id);
          if (
            projectSecretSyncCount &&
            plan.exceeds(PlanLimit.SecretSyncs, await secretSyncDAL.countByOrgId(project.orgId), projectSecretSyncCount)
          ) {
            throw new BadRequestError({
              message:
                "Failed to restore project due to secret sync limit reached. Upgrade plan or remove an existing secret sync."
            });
          }
        }

        const resourceLimits = await getResourceLimits(licenseService, project.orgId);
        const isProjectCapped =
          ProjectProductPolicy.forType(project.type).countsTowardProjectsPerOrgCap &&
          resourceLimits.max(ResourceLimit.ProjectsPerOrg) !== null;
        const restored = await projectDAL.transaction(async (tx) => {
          if (isProjectCapped) {
            await tx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.CreateProject(project.orgId)]);
          }
          if (plan.isLimited(PlanLimit.Projects) && ProjectProductPolicy.forType(project.type).countsTowardPlanLimit) {
            const currentProjectCount = await projectsService
              .within(sealKnexTransaction(tx))
              .lockAndCountWorkspaces(project.orgId);
            if (plan.exceeds(PlanLimit.Projects, currentProjectCount)) {
              throw new BadRequestError({
                message:
                  "Failed to restore project due to project limit reached. Upgrade plan or remove an existing project."
              });
            }
          }

          // A deleted project's app connections don't count toward the cap, so restoring it can exceed it.
          if (resourceLimits.max(ResourceLimit.AppConnectionsPerOrg) !== null) {
            const appConnections = appConnectionsService.within(sealKnexTransaction(tx));
            const projectConnectionCount = await appConnections.countByProject(project.id);
            if (projectConnectionCount) {
              resourceLimits.assertWithin({
                limit: ResourceLimit.AppConnectionsPerOrg,
                used: await appConnections.countInOrgTree(dto.actor.org.rootOrgId),
                adding: projectConnectionCount,
                describe: (max) =>
                  `Restoring this project would bring your organization and its sub-organizations past the maximum of ${max} app connections. Delete app connections you no longer use before restoring it.`
              });
            }
          }

          if (isProjectCapped) {
            resourceLimits.assertWithin({
              limit: ResourceLimit.ProjectsPerOrg,
              used: await projectDAL.countActiveByTypeInOrgTree(dto.actor.org.rootOrgId, ProjectType.SecretManager, tx),
              describe: (max) =>
                `Your organization and its sub-organizations already have the maximum of ${max} Secrets Management projects. Delete a project before restoring this one.`
            });
          }

          return projectManagementService.within(sealKnexTransaction(tx)).restoreProject(project.id);
        });
        restoredProject = restored;
      } catch (error) {
        // The project is still deleted, so the revocations queued above would only fail against it again.
        await Promise.allSettled(
          expiredLeases.map((lease) => dynamicSecretQueueService.unsetRestoredLeaseRevocation(lease.id))
        );
        throw error;
      }

      // Cached reads from before the deletion can hold imports from projects deleted since.
      await secretV2BridgeDAL.invalidateSecretCacheByProjectId(project.id);
      usageMeteringService.emit(project.orgId, Meter.SecretIdentities);
      usageMeteringService.emit(project.orgId, Meter.PamIdentities);
      return restoredProject;
    } finally {
      await lock.release();
    }
  };

  const permanentlyDeleteProject = async ({ projectId, ...dto }: { projectId: string } & TActorInput) => {
    const project = await projectManagementService.findDeletedProject({ actor: dto.actor, projectId });

    let lock: Awaited<ReturnType<typeof keyStore.acquireLock>> | undefined;
    try {
      lock = await keyStore.acquireLock([KeyStorePrefixes.ProjectDeleteLock(project.id)], 30_000, {
        retryCount: 0
      });
    } catch {
      throw new BadRequestError({
        message: "Project is already being deleted."
      });
    }

    try {
      // Ends the grace period so the hard-delete worker picks it up, and frees the slug right away.
      const expiredProject = await projectManagementService.expireDeletedProject(project.id);

      return { ...expiredProject, slug: project.slug };
    } finally {
      await lock.release();
    }
  };

  const updateProject = async ({ actor, update, filter }: TUpdateProjectDTO) => {
    const project = await projectDAL.findProjectByFilter(filter);
    const appCfg = getConfig();

    const permission = await projectPermissionService.getProjectPermission({ actor, projectId: project.id });
    permission.assert({ action: ProjectPermissionActions.Edit, subject: ProjectPermissionSub.Settings });

    const productPolicy = ProjectProductPolicy.forType(project.type);
    productPolicy.assertCanUpdate();

    if (update.secretDetectionIgnoreValues && !permission.hasRole({ slug: ProjectMembershipRole.Admin })) {
      throw new ForbiddenRequestError({
        message: "Only admins can update secret detection ignore values"
      });
    }

    productPolicy.assertUpdatableBy({ isAdmin: permission.hasRole({ slug: ProjectMembershipRole.Admin }) });

    if (update.auditLogsRetentionDays !== undefined) {
      permission.assert({ action: ProjectPermissionAuditLogsActions.Edit, subject: ProjectPermissionSub.AuditLogs });

      if (appCfg.isCloud) {
        throw new BadRequestError({
          message: "The audit logs retention period can not be updated on Infisical Cloud instances."
        });
      }

      const plan = await licenseService.getPlan(project.orgId);

      if (!plan.has(PlanFeature.AuditLogs)) {
        throw new BadRequestError({
          message:
            "Failed to update the audit logs retention period because audit logs are not included in your current plan. Upgrade your plan to configure retention."
        });
      }

      if (!isWithinPlanAuditLogRetention(update.auditLogsRetentionDays, plan)) {
        throw new BadRequestError({
          message: `Failed to update the audit logs retention period because your current plan allows a maximum of ${plan.auditLogsRetentionDays} days. Upgrade your plan to increase this limit.`
        });
      }
    }

    let defaultMembershipRole: string | undefined;
    if (update.defaultMembershipRoleSlug !== undefined) {
      if (!permission.hasBuiltInRole({ slug: ProjectMembershipRole.Admin })) {
        throw new ForbiddenRequestError({ message: "Only project admins can change the default role" });
      }
      defaultMembershipRole = await projectRoleService.resolveDefaultRole({
        projectId: project.id,
        slug: update.defaultMembershipRoleSlug
      });
    }

    try {
      const updatedProject = await projectDAL.updateById(project.id, {
        name: update.name,
        description: update.description,
        autoCapitalization: update.autoCapitalization,
        enforceCapitalization: update.autoCapitalization,
        hasDeleteProtection: update.hasDeleteProtection,
        slug: update.slug,
        secretSharing: update.secretSharing,
        defaultProduct: update.defaultProduct,
        showSnapshotsLegacy: update.showSnapshotsLegacy,
        secretDetectionIgnoreValues: update.secretDetectionIgnoreValues,
        pitVersionLimit: update.pitVersionLimit,
        enforceEncryptedSecretManagerSecretMetadata: update.enforceEncryptedSecretManagerSecretMetadata,
        auditLogsRetentionDays: update.auditLogsRetentionDays,
        defaultMembershipRole
      });

      return updatedProject;
    } catch (err) {
      if (err instanceof DatabaseError) {
        const code = (err.error as { code?: string })?.code;
        if (code === DatabaseErrorCode.UniqueViolation) {
          if (update.slug) await $throwIfSlugHeldByDeletedProject(project.orgId, update.slug);
          throw new BadRequestError({
            message: `Failed to update project. A project with the slug "${update.slug}" already exists in your organization. Please choose a different slug.`
          });
        }
        if (code === DatabaseErrorCode.StringDataRightTruncation) {
          throw new BadRequestError({
            message: "One or more fields exceed the allowed length. Please shorten and try again."
          });
        }
      }
      throw err;
    }
  };

  const updateAuditLogsRetention = async ({ actor, auditLogsRetentionDays, filter }: TUpdateAuditLogsRetentionDTO) => {
    const project = await projectDAL.findProjectByFilter(filter);
    const projectId = project.id;

    if (!project) {
      throw new NotFoundError({
        message: `Project not found`
      });
    }

    const permission = await projectPermissionService.getProjectPermission({ actor, projectId });
    permission.assert({ action: ProjectPermissionAuditLogsActions.Edit, subject: ProjectPermissionSub.AuditLogs });

    const plan = await licenseService.getPlan(project.orgId);
    if (!plan.has(PlanFeature.AuditLogs) || !isWithinPlanAuditLogRetention(auditLogsRetentionDays, plan)) {
      throw new BadRequestError({
        message: "Failed to update audit logs retention due to plan limit reached. Upgrade plan to increase."
      });
    }

    return projectDAL.updateById(project.id, { auditLogsRetentionDays });
  };

  const upgradeProject = async ({ projectId, actor, userPrivateKey }: TUpgradeProjectDTO) => {
    const permission = await projectPermissionService.getProjectPermission({ actor, projectId });

    permission.assert({ action: ProjectPermissionActions.Delete, subject: ProjectPermissionSub.Project });

    if (!permission.hasRole({ slug: ProjectMembershipRole.Admin })) {
      throw new ForbiddenRequestError({
        message: "User must be admin"
      });
    }

    recordLegacyRootKeyUsageMetric({ operation: "encrypt", surface: "user_private_key" });
    const encryptedPrivateKey = crypto.encryption().symmetric().encryptWithRootEncryptionKey(userPrivateKey);

    await projectQueue.upgradeProject({
      projectId,
      startedByUserId: actor.principal.id,
      encryptedPrivateKey: {
        encryptedKey: encryptedPrivateKey.ciphertext,
        encryptedKeyIv: encryptedPrivateKey.iv,
        encryptedKeyTag: encryptedPrivateKey.tag,
        keyEncoding: encryptedPrivateKey.encoding
      }
    });
  };

  const extractProjectIdFromSlug = async ({
    projectSlug,
    projectId,
    actor
  }: {
    projectSlug?: string;
    projectId?: string;
  } & TActorInput) => {
    if (projectId) return projectId;
    if (!projectSlug) throw new BadRequestError({ message: "You must provide projectSlug or workspaceId" });
    const project = await projectManagementService.getProject({
      filter: { orgId: actor.org.id, slug: projectSlug },
      actor
    });

    if (!project) throw new NotFoundError({ message: `No project found with slug ${projectSlug}` });
    return project.id;
  };

  const getProjectUpgradeStatus = async ({ projectId, actor }: { projectId: string } & TActorInput) => {
    const permission = await secretsPermissionService.getProjectPermissionWithFolderGrants({ actor, projectId });
    SecretReadAccess.assert(permission, ProjectPermissionSecretActions.DescribeSecret);

    const project = await projectDAL.findProjectById(projectId);

    if (!project) {
      throw new NotFoundError({
        message: `Project with ID '${projectId}' not found`
      });
    }

    return project.upgradeStatus || null;
  };

  /**
   * Return list of CAs for project
   */
  const listProjectCas = async ({
    status,
    friendlyName,
    commonName,
    limit = 25,
    offset = 0,
    filter,
    actor
  }: TListProjectCasDTO) => {
    const project = await projectDAL.findProjectByFilter(filter);
    const projectId = project.id;

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionCertificateAuthorityActions.Read,
      subject: ProjectPermissionSub.CertificateAuthorities
    });

    const cas = await certificateAuthorityDAL.findWithAssociatedCa(
      {
        [`${TableName.CertificateAuthority}.projectId` as "projectId"]: projectId,
        $notNull: [`${TableName.InternalCertificateAuthority}.id` as "id"],
        ...(status && { [`${TableName.CertificateAuthority}.status` as "status"]: status }),
        ...(friendlyName && {
          [`${TableName.InternalCertificateAuthority}.friendlyName` as "friendlyName"]: friendlyName
        }),
        ...(commonName && { [`${TableName.InternalCertificateAuthority}.commonName` as "commonName"]: commonName })
      },
      { offset, limit, sort: [["updatedAt", "desc"]] }
    );

    return cas.map((ca) => expandInternalCa(ca));
  };

  const $canReadCertificatesInApplication = async ({
    actor,
    projectId,
    applicationId
  }: {
    actor: TActorContext;
    projectId: string;
    applicationId: string;
  }) => {
    const permission = await applicationPermissionService.getApplicationPermission({ actor, projectId, applicationId });
    return permission.can({
      action: ApplicationCertificatePermissionActions.Read,
      subject: ApplicationPermissionSub.Certificates
    });
  };

  // Membership is only a pre-filter: one bulk lookup of the caller's application memberships rejects a list naming an
  // application it doesn't belong to without a permission check per ID; each application's role still decides
  // whether it grants certificate Read.
  const $canReadCertificatesInEveryApplication = async ({
    actor,
    projectId,
    applicationIds
  }: {
    actor: TActorContext;
    projectId: string;
    applicationIds: string[];
  }) => {
    const { type: actorType, id: actorId } = actor.principal;
    if (actorType !== ActorType.USER && actorType !== ActorType.IDENTITY) return false;

    const memberships = await actorGrantsService.listResourceMemberships({
      actor: actorType === ActorType.USER ? Actor.user(actorId) : Actor.identity(actorId),
      projectId,
      resourceTypes: [ResourceType.CertificateApplication]
    });
    const memberOf = new Set(memberships.filter((m) => m.isActive).map((m) => m.resourceId));
    // Stored IDs are lowercase, and the route accepts any case of a UUID.
    const uniqueIds = [...toIdSet(applicationIds)];
    if (!uniqueIds.every((id) => memberOf.has(id))) return false;

    for (const applicationId of uniqueIds) {
      try {
        // eslint-disable-next-line no-await-in-loop -- Up to 100 IDs; one at a time keeps their permission checks from all running at once.
        if (!(await $canReadCertificatesInApplication({ actor, projectId, applicationId }))) return false;
      } catch (err) {
        if (err instanceof PermissionDeniedError) return false;
        throw err;
      }
    }
    return true;
  };

  /**
   * Return list of certificates for project
   */
  const listProjectCertificates = async ({
    limit = 25,
    offset = 0,
    friendlyName,
    commonName,
    forPkiSync = false,
    search,
    status,
    includeDeleted,
    profileIds,
    fromDate,
    toDate,
    metadataFilter,
    extendedKeyUsage,
    keyAlgorithm,
    excludeKeyAlgorithm,
    signatureAlgorithm,
    keySizes,
    caIds,
    enrollmentTypes,
    source,
    notAfterFrom,
    notAfterTo,
    notBeforeFrom,
    notBeforeTo,
    applicationId,
    applicationIds,
    sortBy,
    sortOrder,
    sortByCurrentStatus,
    statusAt,
    excludeFriendlyNameFromSearch,
    filter,
    actor,
    authorizeByApplicationRoles = false
  }: TListProjectCertsDTO & {
    // Only the Certificate Manager search bounds applicationIds, so only it lets the caller's roles in the
    // applications listed there authorize the read. A single applicationId is checked either way.
    authorizeByApplicationRoles?: boolean;
  }) => {
    const project = await projectDAL.findProjectByFilter(filter);
    const projectId = project.id;

    let allowedByResource = false;
    let projectPermission: ProjectPermission | null = null;

    if (applicationId) {
      allowedByResource = await $canReadCertificatesInApplication({ actor, projectId, applicationId });
    }

    if (!allowedByResource && authorizeByApplicationRoles && applicationIds && applicationIds.length > 0) {
      allowedByResource = await $canReadCertificatesInEveryApplication({ actor, projectId, applicationIds });
    }

    if (!allowedByResource) {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId,
        type: ProjectType.CertificateManager
      });
      projectPermission = permission;
      permission.assert({
        action: ProjectPermissionCertificateActions.Read,
        subject: ProjectPermissionSub.Certificates
      });
    }

    const regularFilters = {
      projectId,
      ...(friendlyName && { friendlyName }),
      ...(commonName && { commonName }),
      ...(search && { search }),
      ...(search && excludeFriendlyNameFromSearch && { excludeFriendlyNameFromSearch }),
      ...(status && {
        status: Array.isArray(status) ? status : status.split(",").map((s) => s.trim())
      }),
      ...(includeDeleted && { includeDeleted }),
      ...(profileIds && { profileIds }),
      ...(fromDate && { fromDate }),
      ...(toDate && { toDate }),
      ...(metadataFilter && { metadataFilter }),
      ...(extendedKeyUsage && { extendedKeyUsage }),
      ...(keyAlgorithm && { keyAlgorithm }),
      ...(excludeKeyAlgorithm && excludeKeyAlgorithm.length > 0 && { excludeKeyAlgorithm }),
      ...(signatureAlgorithm && { signatureAlgorithm }),
      ...(keySizes && keySizes.length > 0 && { keySizes }),
      ...(caIds && { caIds }),
      ...(enrollmentTypes && { enrollmentTypes }),
      ...(source && { source }),
      ...(notAfterFrom && { notAfterFrom }),
      ...(notAfterTo && { notAfterTo }),
      ...(notBeforeFrom && { notBeforeFrom }),
      ...(notBeforeTo && { notBeforeTo }),
      ...(applicationId && { applicationId }),
      ...(applicationIds && applicationIds.length > 0 && { applicationIds })
    };
    const permissionFilters =
      allowedByResource || !projectPermission
        ? undefined
        : getProcessedPermissionRules(
            projectPermission.toAbility(),
            ProjectPermissionCertificateActions.Read,
            ProjectPermissionSub.Certificates
          );

    const ALLOWED_SORT_COLUMNS = new Set([
      "notAfter",
      "notBefore",
      "createdAt",
      "commonName",
      "serialNumber",
      "keyAlgorithm",
      "status"
    ]);
    const validatedSortBy = sortBy && ALLOWED_SORT_COLUMNS.has(sortBy) ? sortBy : "notAfter";
    const validatedSortOrder = sortOrder === "asc" ? "asc" : "desc";

    const { status: ignoredSyncStatus, ...syncEligibilityFilters } = regularFilters;

    const certificates = forPkiSync
      ? await certificateDAL.findActiveCertificatesForSync(syncEligibilityFilters, { offset, limit }, permissionFilters)
      : await certificateDAL.findWithPrivateKeyInfo(
          regularFilters,
          {
            offset,
            limit,
            sort: [[validatedSortBy, validatedSortOrder]],
            sortByCurrentStatus,
            statusAt
          },
          permissionFilters
        );

    const count = forPkiSync
      ? await certificateDAL.countActiveCertificatesForSync(syncEligibilityFilters, permissionFilters)
      : await certificateDAL.countCertificatesInProject(regularFilters, permissionFilters, statusAt);

    return {
      certificates,
      totalCount: count
    };
  };

  const searchCertificatesWithCurrentStatus = async (
    dto: Omit<TListProjectCertsDTO, "sortByCurrentStatus" | "statusAt"> & { authorizeByApplicationRoles: boolean }
  ) => {
    const statusAt = new Date();
    const { certificates, totalCount } = await listProjectCertificates({
      ...dto,
      sortByCurrentStatus: true,
      statusAt
    });
    return {
      certificates: certificates.map((certificate) => ({
        ...certificate,
        status: resolveCurrentCertificateStatus(certificate, statusAt)
      })),
      totalCount
    };
  };

  const getDashboardStats = async ({ filter, actor }: TGetDashboardStatsDTO) => {
    const project = await projectDAL.findProjectByFilter(filter);
    const projectId = project.id;

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({ action: ProjectPermissionCertificateActions.Read, subject: ProjectPermissionSub.Certificates });

    return withCache({
      keyStore,
      key: KeyStorePrefixes.CertDashboardStats(projectId),
      ttlSeconds: KeyStoreTtls.DashboardCacheInSeconds,
      fetcher: () => certificateDAL.getDashboardStats(projectId)
    });
  };

  const getActivityTrend = async ({ filter, range = "30d", actor }: TGetActivityTrendDTO) => {
    const project = await projectDAL.findProjectByFilter(filter);
    const projectId = project.id;

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({ action: ProjectPermissionCertificateActions.Read, subject: ProjectPermissionSub.Certificates });

    const rangeDaysMap: Record<string, number> = { "7d": 7, "30d": 30, "6m": 180 };
    const daysBack = rangeDaysMap[range];

    return withCache({
      keyStore,
      key: KeyStorePrefixes.CertActivityTrend(projectId, range),
      ttlSeconds: KeyStoreTtls.DashboardCacheInSeconds,
      fetcher: () => certificateDAL.getActivityTrend(projectId, daysBack)
    });
  };

  const getPqcTrend = async ({ filter, range = "30d", actor }: TGetActivityTrendDTO) => {
    const project = await projectDAL.findProjectByFilter(filter);
    const projectId = project.id;

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({ action: ProjectPermissionCertificateActions.Read, subject: ProjectPermissionSub.Certificates });

    const rangeDaysMap: Record<string, number> = { "7d": 7, "30d": 30, "6m": 180 };
    const daysBack = rangeDaysMap[range];

    return withCache({
      keyStore,
      key: KeyStorePrefixes.CertPqcTrend(projectId, range),
      ttlSeconds: KeyStoreTtls.DashboardCacheInSeconds,
      fetcher: () => certificateDAL.getPqcTrend(projectId, daysBack)
    });
  };

  /**
   * Return list of (PKI) alerts configured for project
   */
  const listProjectAlerts = async ({ projectId, actor }: TListProjectAlertsDTO) => {
    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.PkiAlerts });

    const alerts = await pkiAlertDAL.find({ projectId });

    return {
      alerts
    };
  };

  /**
   * Return list of PKI collections for project
   */
  const listProjectPkiCollections = async ({ projectId, actor }: TListProjectAlertsDTO) => {
    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({ action: ProjectPermissionActions.Read, subject: ProjectPermissionSub.PkiCollections });

    const pkiCollections = await pkiCollectionDAL.find({ projectId });

    return {
      pkiCollections
    };
  };

  /**
   * Return list of PKI subscribers for project
   */
  const listProjectPkiSubscribers = async ({ actor, projectId }: TListProjectPkiSubscribersDTO) => {
    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    const allowedSubscribers = [];

    // (dangtony98): room to optimize
    const subscribers = await pkiSubscriberDAL.find({ projectId });

    for (const subscriber of subscribers) {
      const canRead = permission.can({
        action: ProjectPermissionPkiSubscriberActions.Read,
        subject: ProjectPermissionSub.PkiSubscribers,
        fields: {
          name: subscriber.name
        }
      });
      if (canRead) {
        allowedSubscribers.push(subscriber);
      }
    }

    return allowedSubscribers;
  };

  /**
   * Return list of certificate templates for project
   */
  const listProjectCertificateTemplates = async ({ projectId, actor }: TListProjectCertificateTemplatesDTO) => {
    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    const certificateTemplates = await certificateTemplateDAL.getCertTemplatesByProjectId(projectId);

    return {
      certificateTemplates: certificateTemplates.filter((el) =>
        permission.can({
          action: ProjectPermissionPkiTemplateActions.Read,
          subject: ProjectPermissionSub.CertificateTemplates,
          fields: { name: el.name }
        })
      )
    };
  };

  const getProjectWorkflowIntegrationConfig = async ({
    actor,
    projectId,
    integration
  }: TGetProjectWorkflowIntegrationConfig) => {
    if (integration === WorkflowIntegrationProvider.Slack) {
      const { config } = await projectChatConfigService.get({
        actor,
        projectId,
        provider: WorkflowIntegrationProvider.Slack
      });
      const record = config.toJSON();

      return {
        id: record.id,
        projectId: record.projectId,
        slackIntegrationId: record.integrationId,
        isAccessRequestNotificationEnabled: record.isAccessRequestNotificationEnabled,
        accessRequestChannels: record.accessRequestChannels,
        isSecretRequestNotificationEnabled: record.isSecretRequestNotificationEnabled,
        secretRequestChannels: record.secretRequestChannels,
        isSecretSyncErrorNotificationEnabled: record.isSecretSyncErrorNotificationEnabled,
        secretSyncErrorChannels: record.secretSyncErrorChannels,
        integration,
        integrationId: record.integrationId
      };
    }

    if (integration === WorkflowIntegrationProvider.MicrosoftTeams) {
      const { config } = await projectChatConfigService.get({
        actor,
        projectId,
        provider: WorkflowIntegrationProvider.MicrosoftTeams
      });
      const record = config.toJSON();

      return {
        id: record.id,
        projectId: record.projectId,
        microsoftTeamsIntegrationId: record.integrationId,
        isAccessRequestNotificationEnabled: record.isAccessRequestNotificationEnabled,
        accessRequestChannels: record.accessRequestChannels ?? {},
        isSecretRequestNotificationEnabled: record.isSecretRequestNotificationEnabled,
        secretRequestChannels: record.secretRequestChannels ?? {},
        integration,
        integrationId: record.integrationId
      };
    }

    throw new BadRequestError({
      message: `Integration type '${integration as string}' not supported`
    });
  };

  const updateProjectWorkflowIntegration = async ({
    actor,
    projectId,
    integration,
    integrationId,
    isAccessRequestNotificationEnabled,
    accessRequestChannels,
    isSecretRequestNotificationEnabled,
    secretRequestChannels,
    secretSyncErrorChannels,
    isSecretSyncErrorNotificationEnabled
  }: TUpdateProjectWorkflowIntegration & {
    // workaround intersection type while we don't have the microsoft teams integration for failed secret syncs
    isSecretSyncErrorNotificationEnabled?: boolean;
    secretSyncErrorChannels?: string;
  }) => {
    if (integration === WorkflowIntegrationProvider.Slack) {
      const { config } = await projectChatConfigService.update({
        actor,
        projectId,
        provider: WorkflowIntegrationProvider.Slack,
        settings: {
          integrationId,
          isAccessRequestNotificationEnabled,
          accessRequestChannels,
          isSecretRequestNotificationEnabled,
          secretRequestChannels,
          isSecretSyncErrorNotificationEnabled,
          secretSyncErrorChannels
        }
      });
      const record = config.toJSON();

      return {
        id: record.id,
        projectId: record.projectId,
        slackIntegrationId: record.integrationId,
        isAccessRequestNotificationEnabled: record.isAccessRequestNotificationEnabled,
        isSecretRequestNotificationEnabled: record.isSecretRequestNotificationEnabled,
        isSecretSyncErrorNotificationEnabled: record.isSecretSyncErrorNotificationEnabled,
        accessRequestChannels: record.accessRequestChannels,
        secretRequestChannels: record.secretRequestChannels,
        secretSyncErrorChannels: record.secretSyncErrorChannels,
        integrationId: record.integrationId,
        integration: WorkflowIntegrationProvider.Slack
      } as const;
    }
    if (integration === WorkflowIntegrationProvider.MicrosoftTeams) {
      const { config } = await projectChatConfigService.update({
        actor,
        projectId,
        provider: WorkflowIntegrationProvider.MicrosoftTeams,
        settings: {
          integrationId,
          isAccessRequestNotificationEnabled,
          accessRequestChannels,
          isSecretRequestNotificationEnabled,
          secretRequestChannels
        }
      });
      const record = config.toJSON();

      return {
        id: record.id,
        projectId: record.projectId,
        microsoftTeamsIntegrationId: record.integrationId,
        isAccessRequestNotificationEnabled: record.isAccessRequestNotificationEnabled,
        isSecretRequestNotificationEnabled: record.isSecretRequestNotificationEnabled,
        accessRequestChannels: record.accessRequestChannels ?? undefined,
        secretRequestChannels: record.secretRequestChannels ?? undefined,
        integrationId: record.integrationId,
        integration: WorkflowIntegrationProvider.MicrosoftTeams
      } as const;
    }

    throw new BadRequestError({
      message: `Integration type '${integration as string}' not supported`
    });
  };

  const deleteProjectWorkflowIntegration = async ({
    actor,
    projectId,
    integrationId,
    integration
  }: TDeleteProjectWorkflowIntegration) => {
    if (
      integration !== WorkflowIntegrationProvider.Slack &&
      integration !== WorkflowIntegrationProvider.MicrosoftTeams
    ) {
      throw new BadRequestError({
        message: `Integration with ID '${integrationId}' not found`
      });
    }

    const deleted = await projectChatConfigService.delete({
      actor,
      projectId,
      integrationId,
      provider: integration
    });

    return { id: deleted.config.toJSON().id };
  };

  const requestProjectAccess = async ({ actor, comment, projectId }: TProjectAccessRequestDTO) => {
    const project = await requestMemoize(requestMemoKeys.projectFindById(projectId), () =>
      projectDAL.findById(projectId)
    );
    if (!project) {
      throw new NotFoundError({
        message: `Project with ID ${projectId} not found`
      });
    }
    // check user belong to org and has permission to request project access
    const orgPermission = await orgPermissionService.getOrgPermission({ actor, orgId: project.orgId });
    orgPermission.assert({ action: OrgPermissionProjectActions.RequestAccess, subject: OrgPermissionSubjects.Project });

    const projectMember = await projectPermissionService.getProjectPermission({ actor, projectId }).catch(() => {
      return null;
    });
    if (projectMember) throw new BadRequestError({ message: "User already has access to the project" });

    if (project.type === ProjectType.SecretManager && !comment?.trim()) {
      throw new BadRequestError({
        message: "A justification is required when requesting access to a Secrets Management project."
      });
    }

    const projectMembers = await projectMembershipDAL.findAllProjectMembers(projectId);

    let filteredProjectMembers = projectMembers
      .filter((member) => member.roles.some((role) => role.role === ProjectMembershipRole.Admin))
      .map((el) => el.user.email!);
    if (filteredProjectMembers.length === 0) {
      const customRoles = await roleDAL.find({ projectId });
      const customRolePermissions = await projectPermissionService
        .getProjectPermissionByRoles({
          projectId,
          roles: customRoles.map((role) => role.slug),
          ignoreUnresolvedRoles: true
        })
        .catch(() => []);
      const customRoleSlugsCanCreate = customRolePermissions
        .filter(({ permission }) =>
          permission.can({ action: ProjectPermissionMemberActions.Create, subject: ProjectPermissionSub.Member })
        )
        .map(({ role }) => role.slug);

      if (customRoleSlugsCanCreate.length > 0) {
        const usersWithCustomCreateMemberRole = projectMembers
          .filter((member) =>
            member.roles.some((role) => role.customRoleSlug && customRoleSlugsCanCreate.includes(role.customRoleSlug))
          )
          .map((el) => el.user.email!)
          .filter(Boolean);

        if (usersWithCustomCreateMemberRole.length > 0) {
          filteredProjectMembers = usersWithCustomCreateMemberRole;
        }
      }
    }

    if (filteredProjectMembers.length === 0) {
      throw new BadRequestError({
        message:
          "No users in this project have permission to grant you access. Please contact an organization administrator to assign the necessary permissions."
      });
    }

    const org = await orgDAL.findOne({ id: actor.org.id });
    const userDetails = await requestMemoize(requestMemoKeys.userFindById(actor.principal.id), () =>
      userDAL.findById(actor.principal.id)
    );
    const appCfg = getConfig();

    const projectTypeUrl = PROJECT_ACCESS_REQUEST_URL_SLUGS[project.type as ProjectType] ?? project.type;
    const encodedRequesterEmail = encodeURIComponent(userDetails.email ?? "");

    const orgScopedProductPath: Partial<Record<ProjectType, string>> = {
      [ProjectType.CertificateManager]: "cert-manager",
      [ProjectType.PAM]: "pam"
    };
    const orgScopedPath = orgScopedProductPath[project.type as ProjectType];

    const callbackPath = orgScopedPath
      ? `/organizations/${project.orgId}/${orgScopedPath}/access-management?selectedTab=members&requesterEmail=${encodedRequesterEmail}`
      : `/organizations/${project.orgId}/projects/${projectTypeUrl}/${project.id}/access-management?selectedTab=members&requesterEmail=${encodedRequesterEmail}`;

    const productLabel = PROJECT_ACCESS_REQUEST_PRODUCT_LABELS[project.type as ProjectType] ?? null;
    const notificationTitle = productLabel ? `${productLabel} Access Request` : "Project Access Request";
    const notificationBody = productLabel
      ? `**${userDetails.firstName} ${userDetails.lastName}** (${userDetails.email}) has requested access to **${productLabel}**.`
      : `**${userDetails.firstName} ${userDetails.lastName}** (${userDetails.email}) has requested access to the project **${project.name}**.`;

    await projectAccessRequestDAL.upsertPendingRequest({
      projectId,
      requesterUserId: actor.principal.id,
      comment: comment || null
    });

    await inAppNotificationService.createUserNotifications(
      projectMembers
        .filter((member) => member.roles.some((role) => role.role === ProjectMembershipRole.Admin))
        .map((member) => ({
          userId: member.userId,
          orgId: project.orgId,
          type: NotificationType.PROJECT_ACCESS_REQUEST,
          title: notificationTitle,
          body: notificationBody,
          link: callbackPath
        }))
    );

    await smtpService.sendMail({
      template: SmtpTemplates.ProjectAccessRequest,
      recipients: filteredProjectMembers,
      subjectLine: notificationTitle,
      substitutions: {
        requesterName: `${userDetails.firstName} ${userDetails.lastName}`,
        requesterEmail: userDetails.email,
        projectName: project?.name,
        orgName: org?.name,
        note: comment,
        callback_url: `${appCfg.SITE_URL}${callbackPath}`,
        ...(productLabel ? { productLabel } : {})
      }
    });
  };

  const getMyPendingProjectAccessRequests = async ({ permission }: { permission: OrgServiceActor }) => {
    if (permission.type !== ActorType.USER) {
      return { requests: [] as { projectId: string; createdAt: Date }[] };
    }
    const requests = await projectAccessRequestDAL.findPendingForRequesterInOrg(permission.id, permission.orgId);
    return { requests };
  };

  const enableSecretBlindIndex = async (dto: TEnableSecretBlindIndexDTO) =>
    secretValueTrackingService.enableForProject(dto);

  const getSecretBlindIndexMigrationStatus = async (dto: TEnableSecretBlindIndexDTO) =>
    secretValueTrackingService.getProjectStatus(dto);

  // Labels for audit metadata only, so no permission check. Scoped to the org, so an id from
  // another org resolves to nothing.
  const getProjectNamesByIds = async ({ orgId, projectIds }: { orgId: string; projectIds: string[] }) => {
    if (!projectIds.length) return [];
    const projects = await projectDAL.find({ orgId, $in: { id: projectIds } });
    return projects.map(({ id, name }) => ({ id, name }));
  };

  return {
    createProject,
    deleteProject,
    restoreProject,
    permanentlyDeleteProject,
    getProjectNamesByIds,
    updateProject,
    getProjectUpgradeStatus,
    upgradeProject,
    listProjectCas,
    listProjectCertificates,
    searchCertificatesWithCurrentStatus,
    getDashboardStats,
    getActivityTrend,
    getPqcTrend,
    listProjectAlerts,
    listProjectPkiCollections,
    listProjectCertificateTemplates,
    listProjectPkiSubscribers,
    updateAuditLogsRetention,
    getProjectWorkflowIntegrationConfig,
    updateProjectWorkflowIntegration,
    deleteProjectWorkflowIntegration,
    requestProjectAccess,
    getMyPendingProjectAccessRequests,
    extractProjectIdFromSlug,
    enableSecretBlindIndex,
    getSecretBlindIndexMigrationStatus
  };
};
