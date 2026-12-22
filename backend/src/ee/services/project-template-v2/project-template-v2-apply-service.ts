import { Knex } from "knex";
import { z } from "zod";

import { AccessScope, ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { Actor, Role, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import {
  Meter,
  Plan,
  PlanFeature,
  PlanLimit,
  TLicenseService,
  TUsageMeteringService
} from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import {
  OrgPermissionProjectTemplateActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { AuditLogInfo, EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { BadRequestError, ConflictError, NotFoundError } from "@app/lib/errors";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { ResourceLimit, resourceLimitsForPlan } from "@app/lib/resource-limits";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectEnvDALFactory } from "@app/services/project-env/project-env-dal";
import { toProjectMembershipRoles } from "@app/services/project/project-fns";
import { TSecretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";

import {
  planProjectTemplateV2Apply,
  ProjectTemplateV2ApplyAction,
  toProjectTemplateV2ApplyTemplate,
  TProjectTemplateV2ApplyLimits,
  TProjectTemplateV2ApplyMember,
  TProjectTemplateV2ApplyOperation,
  TProjectTemplateV2ApplyState,
  TProjectTemplateV2ApplyTemplate
} from "./project-template-v2-apply-fns";
import { TProjectTemplateV2DALFactory } from "./project-template-v2-dal";
import {
  applyBatchEventId,
  applyProjectEventId,
  ProjectTemplateApplyBatchRequestedEventV1,
  ProjectTemplateApplyRequestedEventV1
} from "./project-template-v2-events";
import { TProjectTemplateV2ServiceFactory } from "./project-template-v2-service";
import {
  ProjectTemplateV2LinkStatus,
  ProjectTemplateV2ResourceType,
  TProjectTemplateV2Definition
} from "./project-template-v2-types";

// Linked projects are queued in batches, each in its own short transaction driven by an outbox event, so a template
// linked to many projects never holds one connection for the whole run, and a run that stops halfway resumes.
const PROJECTS_QUEUED_PER_BATCH = 500;
const QUEUE_BATCH_STATEMENT_TIMEOUT_MS = 30_000;

type TExecuteContext = {
  orgId: string;
  rootOrgId: string;
  projectId: string;
  template: TProjectTemplateV2ApplyTemplate;
  orgPlan: Plan;
  tx: Knex;
  memberships: ReturnType<TMembershipService["within"]>;
  // Read again once roles are written, so members and identities resolve the roles this apply created.
  state?: TProjectTemplateV2ApplyState;
  roleIdsBySlug: Map<string, string>;
};
// Each returns the id of the project resource it created or changed.
type TExecutor = (op: TProjectTemplateV2ApplyOperation, ctx: TExecuteContext) => Promise<string>;

const itemOf = <T extends { id: string }>(items: T[], op: TProjectTemplateV2ApplyOperation) =>
  items.find((item) => item.id === op.templateItemId) as T;
const actorOf = (section: TProjectTemplateV2ApplyMember["section"], actorId: string) => {
  if (section === "users") return Actor.user(actorId);
  if (section === "groups") return Actor.group(actorId);
  return Actor.identity(actorId);
};
const projectScope = ({ orgId, projectId }: TExecuteContext) => ({
  scope: AccessScope.Project as const,
  orgId,
  projectId
});

// Roles before members and identities, which are given them.
const EXECUTION_ORDER = [
  ProjectTemplateV2ResourceType.Environment,
  ProjectTemplateV2ResourceType.Role,
  ProjectTemplateV2ResourceType.Membership,
  ProjectTemplateV2ResourceType.Identity
];

type TProjectTemplateV2ApplyServiceFactoryDep = {
  projectTemplateV2DAL: TProjectTemplateV2DALFactory;
  projectTemplateV2Service: Pick<TProjectTemplateV2ServiceFactory, "getTemplateById">;
  licenseService: Pick<TLicenseService, "getPlan">;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  orgDAL: Pick<TOrgDALFactory, "findById">;
  membershipService: Pick<
    TMembershipService,
    "within" | "findUsersWithActiveOrgAccess" | "findIdentitiesWithActiveOrgAccess"
  >;
  machineIdentityService: Pick<TIdentityService, "within">;
  projectEnvDAL: Pick<TProjectEnvDALFactory, "create" | "updateById" | "findLastEnvPosition">;
  folderDAL: Pick<TSecretFolderDALFactory, "create">;
  secretsPermissionService: Pick<TSecretsPermissionService, "within">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  usageMeteringService: Pick<TUsageMeteringService, "emit" | "emitAll" | "syncSeats">;
  eventEmitter: TEventEmitter;
};

export type TProjectTemplateV2ApplyServiceFactory = ReturnType<typeof projectTemplateV2ApplyServiceFactory>;

// The per-project caps project creation enforces too. The resource caps apply on Infisical Cloud only.
const applyLimitsOf = (plan: Plan): TProjectTemplateV2ApplyLimits => {
  const resourceLimits = resourceLimitsForPlan(plan);
  return {
    environments: plan.limit(PlanLimit.Environments),
    customRoles: resourceLimits.max(ResourceLimit.ProjectRolesPerProject),
    groups: resourceLimits.max(ResourceLimit.GroupMembershipsPerProject)
  };
};

export const projectTemplateV2ApplyServiceFactory = ({
  projectTemplateV2DAL,
  projectTemplateV2Service,
  licenseService,
  orgPermissionService,
  orgDAL,
  membershipService,
  machineIdentityService,
  projectEnvDAL,
  folderDAL,
  secretsPermissionService,
  auditLogService,
  usageMeteringService,
  eventEmitter
}: TProjectTemplateV2ApplyServiceFactoryDep) => {
  // Reads the template the way the editor shows it, so the preview names members as the editor does.
  // Only applying needs the plan: a preview changes nothing, so it still works after a downgrade.
  const $getTemplateToApply = async ({
    actor,
    templateId,
    revision,
    isApplying
  }: {
    actor: TActorContext;
    templateId: string;
    revision: number;
    isApplying: boolean;
  }) => {
    const plan = await licenseService.getPlan(actor.org.id);
    if (isApplying && !plan.has(PlanFeature.ProjectTemplates))
      throw new BadRequestError({
        message: "Failed to apply project template due to plan restriction. Upgrade plan to access project templates."
      });

    const view = await projectTemplateV2Service.getTemplateById({ actor, templateId });
    if (view.isDefault)
      throw new BadRequestError({
        message: "Infisical's built-in default project template isn't linked to any project, so it can't be applied."
      });

    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionProjectTemplateActions.Apply,
      subject: OrgPermissionSubjects.ProjectTemplates
    });

    if (view.revision !== revision)
      throw new ConflictError({
        message: `Project template "${view.name}" was changed after you loaded it. Reload it and review the changes, then apply it again.`
      });

    // Skipped the way the apply skips them: a member without active org access isn't added. Read from the primary, as
    // the apply does, so a member added or re-enabled just now isn't left out of the preview.
    const [activeUserIds, activeIdentityIds] = await Promise.all([
      membershipService.findUsersWithActiveOrgAccess(
        view.orgId,
        view.accessControl.users.items.map((user) => user.userId),
        { readFrom: ReadFrom.Primary }
      ),
      membershipService.findIdentitiesWithActiveOrgAccess(
        view.orgId,
        view.accessControl.identities.items.flatMap((identity) => identity.identityId ?? []),
        { readFrom: ReadFrom.Primary }
      )
    ]);
    const names = new Map<string, string | null>([
      ...view.accessControl.users.items.map((user): [string, string | null] => [user.id, user.username]),
      ...view.accessControl.groups.items.map((group): [string, string | null] => [group.id, group.name]),
      ...view.accessControl.identities.items.map((identity): [string, string | null] => [
        identity.id,
        identity.identityName
      ])
    ]);
    const template = toProjectTemplateV2ApplyTemplate(
      {
        environments: view.environments,
        roles: view.accessControl.roles,
        users: view.accessControl.users,
        groups: view.accessControl.groups,
        identities: view.accessControl.identities
      },
      // The view names a user, group or identity that has left the org with null.
      {
        reachable: ({ id, section, actorId }) => {
          if (names.get(id) === null) return false;
          if (section === "users") return activeUserIds.has(actorId);
          if (section === "identities") return activeIdentityIds.has(actorId);
          return true;
        },
        nameOf: (itemId) => names.get(itemId)
      }
    );
    return { view, template, limits: applyLimitsOf(plan) };
  };

  const previewApply = async (dto: { actor: TActorContext; templateId: string; revision: number }) => {
    const { view, template, limits } = await $getTemplateToApply({ ...dto, isApplying: false });
    const projects = await projectTemplateV2DAL.findLinkedProjects(view.id);
    const states = await projectTemplateV2DAL.findApplyStates(projects.map((project) => project.projectId));

    return {
      templateId: view.id,
      revision: view.revision,
      projects: projects.map(({ projectId, projectName }) => {
        const plan = planProjectTemplateV2Apply({
          template,
          project: states.get(projectId) as NonNullable<ReturnType<typeof states.get>>,
          limits
        });
        return plan.ok
          ? { projectId, projectName, error: null, operations: plan.operations }
          : { projectId, projectName, error: plan.reason, operations: [] };
      })
    };
  };

  // Records the run and asks for each linked project to be applied. The projects apply one by one in the background,
  // each in its own transaction, and report back on their link.
  const startApply = async ({
    auditLogInfo,
    ...dto
  }: {
    actor: TActorContext;
    templateId: string;
    revision: number;
    auditLogInfo: AuditLogInfo;
  }) => {
    const { view } = await $getTemplateToApply({ ...dto, isApplying: true });
    const { actor } = dto;

    // The run's stamp and its first batch commit together, so a run that starts always gets queued.
    return projectTemplateV2DAL.transaction(async (tx) => {
      const [started] = await projectTemplateV2DAL.update(
        { id: view.id, revision: view.revision },
        {
          lastAppliedRevision: view.revision,
          lastAppliedAt: new Date(),
          lastAppliedByActorType: actor.principal.type,
          lastAppliedByActorId: actor.principal.id
        },
        tx
      );
      if (!started)
        throw new ConflictError({
          message: `Project template "${view.name}" was changed after you loaded it. Reload it and review the changes, then apply it again.`
        });
      const startedAt = started.lastAppliedAt as Date;
      const run = {
        orgId: view.orgId,
        templateId: view.id,
        revision: view.revision,
        startedAt: startedAt.toISOString(),
        auditLogInfo
      };
      await eventEmitter.emit(
        [
          {
            ...ProjectTemplateApplyBatchRequestedEventV1.build({ ...run, afterProjectId: null }),
            id: applyBatchEventId(run, null)
          }
        ],
        tx
      );
      const projectCount = await projectTemplateV2DAL.countLinkedProjects(view.id, tx);
      return { templateId: view.id, revision: view.revision, projectCount, startedAt };
    });
  };

  // Queues one page of a run's linked projects and the next page's event, in one short transaction. Locks only the
  // links it queues, never the template, so it can't deadlock with a project's apply, which locks its link and then the
  // template. Stops once the template is saved or applied again: the newer run covers what this one hasn't reached.
  const queueApplyBatch = async ({
    afterProjectId,
    ...run
  }: z.infer<typeof ProjectTemplateApplyBatchRequestedEventV1.data>) =>
    projectTemplateV2DAL.transaction(async (tx) => {
      await tx.raw(`SET LOCAL statement_timeout = ${QUEUE_BATCH_STATEMENT_TIMEOUT_MS}`);
      const current = await projectTemplateV2DAL.findById(run.templateId, tx);
      if (current?.revision !== run.revision || current.lastAppliedAt?.toISOString() !== run.startedAt) return;

      const projectIds = await projectTemplateV2DAL.findLinkedProjectIdsAfter(
        { templateId: run.templateId, afterProjectId, limit: PROJECTS_QUEUED_PER_BATCH },
        tx
      );
      await projectTemplateV2DAL.updateProjectLinks(
        { templateId: run.templateId, projectIds },
        {
          status: ProjectTemplateV2LinkStatus.Pending,
          lastError: null,
          queuedRunStartedAt: new Date(run.startedAt)
        },
        tx
      );
      const events = projectIds.map((projectId) => ({
        ...ProjectTemplateApplyRequestedEventV1.build({ ...run, projectId }),
        id: applyProjectEventId(run, projectId)
      }));
      if (projectIds.length === PROJECTS_QUEUED_PER_BATCH) {
        const nextAfter = projectIds[projectIds.length - 1];
        events.push({
          ...ProjectTemplateApplyBatchRequestedEventV1.build({ ...run, afterProjectId: nextAfter }),
          id: applyBatchEventId(run, nextAfter)
        });
      }
      if (events.length) await eventEmitter.emit(events, tx);
    });

  // A batch out of retries: the projects it would have queued are marked failed, so none stays without a result.
  const recordQueueFailure = async ({
    templateId,
    startedAt,
    afterProjectId,
    error
  }: {
    templateId: string;
    startedAt: string;
    afterProjectId: string | null;
    error: unknown;
  }) => {
    logger.error(error, `Failed to queue project template apply [templateId=${templateId}]`);
    await projectTemplateV2DAL.updateUnqueuedLinksForRun(
      { templateId, startedAt: new Date(startedAt), afterProjectId },
      {
        status: ProjectTemplateV2LinkStatus.Failed,
        lastError: "Infisical couldn't apply the template to this project. Apply the template again to retry."
      }
    );
  };

  // Manage runs the update: it changes a resource the project already has, then links it.
  const executors: Record<ProjectTemplateV2ResourceType, { create: TExecutor; update: TExecutor }> = {
    [ProjectTemplateV2ResourceType.Environment]: {
      create: async (op, { template, projectId, tx }) => {
        const { name, slug } = itemOf(template.environments, op);
        const env = await projectEnvDAL.create({ name, slug, projectId, position: op.position as number }, tx);
        await folderDAL.create({ name: "root", parentId: null, envId: env.id, version: 1 }, tx);
        return env.id;
      },
      update: async (op, { template, tx }) => {
        const { name, slug } = itemOf(template.environments, op);
        await projectEnvDAL.updateById(op.resourceId as string, { name, slug, position: op.position }, tx);
        return op.resourceId as string;
      }
    },
    [ProjectTemplateV2ResourceType.Role]: {
      create: async (op, { template, projectId, memberships }) => {
        const { name, slug, permissions } = itemOf(template.roles, op);
        const [role] = await memberships.createRoles([
          Role.create({ owner: { projectId }, name, slug, rules: permissions })
        ]);
        return role.id;
      },
      update: async (op, { template, projectId, memberships }) => {
        const { name, slug, permissions } = itemOf(template.roles, op);
        await memberships.updateRole({
          owner: { projectId },
          roleId: op.resourceId as string,
          changes: { name, slug, rules: permissions }
        });
        return op.resourceId as string;
      }
    },
    [ProjectTemplateV2ResourceType.Membership]: {
      create: async (op, ctx) => {
        const { section, actorId, roles } = itemOf(ctx.template.members, op);
        const {
          added: [membership]
        } = await ctx.memberships.addMembers({
          scope: projectScope(ctx),
          actors: [actorOf(section, actorId)],
          ...toProjectMembershipRoles(roles, ctx.roleIdsBySlug),
          parentAccess: { rootOrgId: ctx.rootOrgId }
        });
        return membership.id;
      },
      update: async (op, { template, memberships, roleIdsBySlug }) => {
        const { roles } = itemOf(template.members, op);
        await memberships.changeMembership({
          membershipId: op.resourceId as string,
          roles: toProjectMembershipRoles(roles, roleIdsBySlug)
        });
        return op.resourceId as string;
      }
    },
    [ProjectTemplateV2ResourceType.Identity]: {
      create: async (op, { template, orgPlan, orgId, projectId, roleIdsBySlug, tx }) => {
        const { name, roles } = itemOf(template.createdIdentities, op);
        const identity = await machineIdentityService.within(sealKnexTransaction(tx)).createProjectIdentity({
          orgId,
          projectId,
          // Templates v2 are for Secrets Management projects only.
          projectType: ProjectType.SecretManager,
          name,
          ...toProjectMembershipRoles(roles, roleIdsBySlug),
          plan: orgPlan
        });
        return identity.id;
      },
      update: async (op, ctx) => {
        const { name, roles } = itemOf(ctx.template.createdIdentities, op);
        const identityId = op.resourceId as string;
        const current = ctx.state?.identities.find((identity) => identity.id === identityId);
        if (current && current.name !== name)
          await machineIdentityService.within(sealKnexTransaction(ctx.tx)).renameIdentity({ identityId, name });
        if (current?.membershipId)
          await ctx.memberships.changeMembership({
            membershipId: current.membershipId,
            roles: toProjectMembershipRoles(roles, ctx.roleIdsBySlug)
          });
        else
          await ctx.memberships.addMembers({
            scope: projectScope(ctx),
            actors: [Actor.identity(identityId)],
            ...toProjectMembershipRoles(roles, ctx.roleIdsBySlug)
          });
        return identityId;
      }
    }
  };

  const loadProjectState = async (ctx: TExecuteContext) => {
    ctx.state ??= (await projectTemplateV2DAL.findApplyStates([ctx.projectId], ctx.tx)).get(ctx.projectId);
    ctx.roleIdsBySlug = new Map(ctx.state?.roles.map((role) => [role.slug, role.id]));
  };

  // Run before and after a resource type's operations, when it has any.
  const beforeExecuting: Partial<Record<ProjectTemplateV2ResourceType, (ctx: TExecuteContext) => Promise<void>>> = {
    [ProjectTemplateV2ResourceType.Membership]: loadProjectState,
    [ProjectTemplateV2ResourceType.Identity]: loadProjectState
  };
  const afterExecuting: Partial<Record<ProjectTemplateV2ResourceType, (ctx: TExecuteContext) => Promise<void>>> = {
    [ProjectTemplateV2ResourceType.Environment]: ({ projectId, tx }) =>
      secretsPermissionService.within(sealKnexTransaction(tx)).invalidateFolderGrants({ projectIds: [projectId] })
  };

  const $executePlan = async (
    {
      orgId,
      rootOrgId,
      templateId,
      projectId,
      template,
      orgPlan,
      operations
    }: {
      orgId: string;
      rootOrgId: string;
      templateId: string;
      projectId: string;
      template: TProjectTemplateV2ApplyTemplate;
      orgPlan: Plan;
      operations: TProjectTemplateV2ApplyOperation[];
    },
    tx: Knex
  ) => {
    const ctx: TExecuteContext = {
      orgId,
      rootOrgId,
      projectId,
      template,
      orgPlan,
      tx,
      memberships: membershipService.within(sealKnexTransaction(tx)),
      roleIdsBySlug: new Map()
    };
    const links: { resourceType: ProjectTemplateV2ResourceType; resourceId: string; templateItemId: string }[] = [];

    for (const resourceType of EXECUTION_ORDER) {
      const ops = operations.filter(
        (op) => op.resourceType === resourceType && op.action !== ProjectTemplateV2ApplyAction.Unlink
      );
      if (!ops.length) continue;
      // eslint-disable-next-line no-await-in-loop
      await beforeExecuting[resourceType]?.(ctx);
      for (const op of ops) {
        const { create, update } = executors[resourceType];
        // eslint-disable-next-line no-await-in-loop
        const resourceId = await (op.action === ProjectTemplateV2ApplyAction.Create ? create : update)(op, ctx);
        if (op.action !== ProjectTemplateV2ApplyAction.Update)
          links.push({ resourceType, resourceId, templateItemId: op.templateItemId });
      }
      // eslint-disable-next-line no-await-in-loop
      await afterExecuting[resourceType]?.(ctx);
    }

    await projectTemplateV2DAL.insertResourceLinks(
      links.map((row) => ({ ...row, templateId, projectId })),
      tx
    );
  };

  // Applies one revision of a template to one linked project, in one transaction. Locks in the order project creation
  // takes them (the template, then the members' org access, then the groups), so the two can't deadlock. The link and
  // the project row come first: deleting a project locks only its row.
  const applyToProject = async ({
    orgId,
    templateId,
    projectId,
    revision,
    startedAt,
    auditLogInfo
  }: {
    orgId: string;
    templateId: string;
    projectId: string;
    revision: number;
    startedAt: string;
    auditLogInfo: AuditLogInfo;
  }): Promise<{ status: ProjectTemplateV2LinkStatus; error?: string }> => {
    const org = await orgDAL.findById(orgId);
    if (!org) return { status: ProjectTemplateV2LinkStatus.Skipped };
    const orgPlan = await licenseService.getPlan(orgId);
    const limits = applyLimitsOf(orgPlan);

    const outcome = await projectTemplateV2DAL.transaction(async (tx) => {
      const link = await projectTemplateV2DAL.lockProjectLink(projectId, tx);
      if (!link || link.templateId !== templateId) return null;
      // Deleting a project keeps its link until the hard delete, so a project deleted after it was queued is skipped.
      if (!(await projectTemplateV2DAL.lockLiveProject(projectId, tx))) return null;
      if (!(await projectTemplateV2DAL.lockById(templateId, tx))) return null;
      const stored = await projectTemplateV2DAL.findById(templateId, tx);
      // Saved since the run started: the project waits for the next apply, which the user previews again.
      if (stored.revision !== revision) return { status: ProjectTemplateV2LinkStatus.Skipped };

      const definition = stored.definition as TProjectTemplateV2Definition;
      const reachable = await membershipService.within(sealKnexTransaction(tx)).lockAndFindActorsWithActiveOrgAccess({
        orgId,
        rootOrgId: org.rootOrgId ?? org.id,
        userIds: definition.users.items.map((user) => user.userId),
        identityIds: definition.identities.items.flatMap((identity) => identity.identityId ?? [])
      });
      const linkedGroupIds = await projectTemplateV2DAL.lockGroupsLinkedToOrg(
        orgId,
        definition.groups.items.map((group) => group.groupId),
        tx
      );
      const template = toProjectTemplateV2ApplyTemplate(definition, {
        reachable: ({ section, actorId }) => {
          if (section === "users") return reachable.userIds.has(actorId);
          if (section === "groups") return linkedGroupIds.has(actorId);
          return reachable.identityIds.has(actorId);
        },
        nameOf: () => null
      });

      // Locks the project's environments before reading their positions, so an environment created at the same time
      // waits for this apply instead of taking a position the plan is about to give out.
      await projectEnvDAL.findLastEnvPosition(projectId, tx);
      const state = (await projectTemplateV2DAL.findApplyStates([projectId], tx)).get(projectId);
      const plan = planProjectTemplateV2Apply({
        template,
        project: state as NonNullable<typeof state>,
        limits
      });
      if (!plan.ok) return { status: ProjectTemplateV2LinkStatus.Failed, error: plan.reason };

      await projectTemplateV2DAL.deleteResourceLinks(projectId, plan.staleLinkIds, tx);
      const unlinks = plan.operations.filter((op) => op.action === ProjectTemplateV2ApplyAction.Unlink);
      await projectTemplateV2DAL.deleteResourceLinks(
        projectId,
        (state?.links ?? [])
          .filter((row) => unlinks.some((op) => op.templateItemId === row.templateItemId))
          .map((row) => row.id),
        tx
      );
      await $executePlan(
        {
          orgId,
          rootOrgId: org.rootOrgId ?? org.id,
          templateId,
          projectId,
          template,
          orgPlan,
          operations: plan.operations
        },
        tx
      );
      await projectTemplateV2DAL.updateProjectLinks(
        { templateId, projectIds: [projectId] },
        {
          status: ProjectTemplateV2LinkStatus.Applied,
          appliedRevision: revision,
          appliedAt: new Date(),
          lastError: null
        },
        tx
      );
      const creates = (resourceType: ProjectTemplateV2ResourceType) =>
        plan.operations.some(
          (op) => op.resourceType === resourceType && op.action === ProjectTemplateV2ApplyAction.Create
        );
      return {
        status: ProjectTemplateV2LinkStatus.Applied,
        templateName: stored.name,
        createdIdentities: creates(ProjectTemplateV2ResourceType.Identity),
        addedMembers: creates(ProjectTemplateV2ResourceType.Membership)
      };
    });

    // Unlinked, relinked, the project or the template deleted since the run started: nothing to report.
    if (!outcome) return { status: ProjectTemplateV2LinkStatus.Skipped };
    if (outcome.status === ProjectTemplateV2LinkStatus.Applied && outcome.templateName) {
      // Project memberships and identities are metered, the way creating them anywhere else reports them.
      if (outcome.createdIdentities) {
        await usageMeteringService.syncSeats(orgId);
        usageMeteringService.emitAll(orgId);
      } else if (outcome.addedMembers) usageMeteringService.emit(orgId, Meter.SecretIdentities);
      await auditLogService.createAuditLog({
        ...auditLogInfo,
        orgId,
        projectId,
        event: {
          type: EventType.APPLY_PROJECT_TEMPLATE,
          metadata: { templateId, templateName: outcome.templateName, revision }
        }
      });
      return { status: outcome.status };
    }
    await projectTemplateV2DAL.updateProjectLinkForRun(
      { templateId, projectId, startedAt: new Date(startedAt) },
      { status: outcome.status, lastError: outcome.error ?? null }
    );
    return outcome;
  };

  const listLinkedProjects = async ({
    actor,
    templateId,
    offset,
    limit
  }: {
    actor: TActorContext;
    templateId: string;
    offset: number;
    limit: number;
  }) => {
    const template = await projectTemplateV2DAL.findByIdInOrg(templateId, actor.org.id);
    if (!template) throw new NotFoundError({ message: `Could not find project template with ID "${templateId}"` });
    // Apply, not Read: the list names projects the actor may not belong to, and only who can apply needs to see them.
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionProjectTemplateActions.Apply,
      subject: OrgPermissionSubjects.ProjectTemplates
    });
    return projectTemplateV2DAL.findLinkedProjectsPage({ templateId: template.id, offset, limit });
  };

  // A refusal the project's own state explains, which retrying won't change: its message goes on the link.
  const isApplyRefusal = (error: unknown): error is Error =>
    error instanceof RuleViolationError ||
    error instanceof EntityNotFoundError ||
    error instanceof StateConflictError ||
    error instanceof BadRequestError ||
    error instanceof NotFoundError;

  const recordApplyFailure = async ({
    templateId,
    projectId,
    startedAt,
    error
  }: {
    templateId: string;
    projectId: string;
    startedAt: string;
    error: unknown;
  }) => {
    if (!isApplyRefusal(error))
      logger.error(error, `Failed to apply project template [templateId=${templateId}] [projectId=${projectId}]`);
    await projectTemplateV2DAL.updateProjectLinkForRun(
      { templateId, projectId, startedAt: new Date(startedAt) },
      {
        status: ProjectTemplateV2LinkStatus.Failed,
        lastError: isApplyRefusal(error)
          ? error.message
          : "Infisical couldn't apply the template to this project. Apply the template again to retry."
      }
    );
  };

  return {
    listLinkedProjects,
    previewApply,
    startApply,
    queueApplyBatch,
    recordQueueFailure,
    applyToProject,
    isApplyRefusal,
    recordApplyFailure
  };
};
