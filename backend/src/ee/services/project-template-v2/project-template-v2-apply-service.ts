import { Knex } from "knex";

import { AccessScope } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { Actor, Role, TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { AuditLogInfo, EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { BadRequestError, ConflictError, NotFoundError } from "@app/lib/errors";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectEnvDALFactory } from "@app/services/project-env/project-env-dal";
import { addProjectManagedIdentity, toProjectMembershipRoles } from "@app/services/project/project-fns";
import { TSecretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";

import {
  planProjectTemplateV2Apply,
  ProjectTemplateV2ApplyAction,
  toProjectTemplateV2ApplyTemplate,
  TProjectTemplateV2ApplyOperation,
  TProjectTemplateV2ApplyTemplate
} from "./project-template-v2-apply-fns";
import { TProjectTemplateV2DALFactory } from "./project-template-v2-dal";
import { ProjectTemplateApplyRequestedEventV1 } from "./project-template-v2-events";
import { TProjectTemplateV2ServiceFactory } from "./project-template-v2-service";
import {
  ProjectTemplateV2LinkStatus,
  ProjectTemplateV2ResourceType,
  TProjectTemplateV2Definition
} from "./project-template-v2-types";

// Applies are emitted in pages, so a template linked to many projects doesn't write one huge insert.
const EVENTS_PER_INSERT = 500;

type TProjectTemplateV2ApplyServiceFactoryDep = {
  projectTemplateV2DAL: TProjectTemplateV2DALFactory;
  projectTemplateV2Service: Pick<TProjectTemplateV2ServiceFactory, "getTemplateById">;
  licenseService: Pick<TLicenseService, "getPlan">;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  orgDAL: Pick<TOrgDALFactory, "findById">;
  membershipService: Pick<TMembershipService, "within">;
  machineIdentityService: Pick<TIdentityService, "within">;
  projectEnvDAL: Pick<TProjectEnvDALFactory, "create" | "updateById" | "findLastEnvPosition">;
  folderDAL: Pick<TSecretFolderDALFactory, "create">;
  secretsPermissionService: Pick<TSecretsPermissionService, "within">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  eventEmitter: TEventEmitter;
};

export type TProjectTemplateV2ApplyServiceFactory = ReturnType<typeof projectTemplateV2ApplyServiceFactory>;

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
    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.ProjectTemplates });

    if (view.revision !== revision)
      throw new ConflictError({
        message: `Project template "${view.name}" was changed after you loaded it. Reload it and review the changes, then apply it again.`
      });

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
      { reachable: ({ id }) => names.get(id) !== null, nameOf: (itemId) => names.get(itemId) }
    );
    return { view, template, maxEnvironments: plan.limit(PlanLimit.Environments) };
  };

  const previewApply = async (dto: { actor: TActorContext; templateId: string; revision: number }) => {
    const { view, template, maxEnvironments } = await $getTemplateToApply({ ...dto, isApplying: false });
    const projects = await projectTemplateV2DAL.findLinkedProjects(view.id);
    const states = await projectTemplateV2DAL.findApplyStates(projects.map((project) => project.projectId));

    return {
      templateId: view.id,
      revision: view.revision,
      projects: projects.map(({ projectId, projectName }) => {
        const plan = planProjectTemplateV2Apply({
          template,
          project: states.get(projectId) as NonNullable<ReturnType<typeof states.get>>,
          maxEnvironments
        });
        return plan.ok
          ? {
              projectId,
              projectName,
              error: null,
              operations: plan.operations.map(({ action, section, name }) => ({ action, section, name }))
            }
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

      const projectIds = (await projectTemplateV2DAL.findLinkedProjects(view.id, tx)).map(
        (project) => project.projectId
      );
      await projectTemplateV2DAL.updateProjectLinks(
        { templateId: view.id, projectIds },
        { status: ProjectTemplateV2LinkStatus.Pending, lastError: null },
        tx
      );
      for (let index = 0; index < projectIds.length; index += EVENTS_PER_INSERT) {
        // eslint-disable-next-line no-await-in-loop
        await eventEmitter.emit(
          projectIds.slice(index, index + EVENTS_PER_INSERT).map((projectId) =>
            ProjectTemplateApplyRequestedEventV1.build({
              orgId: view.orgId,
              templateId: view.id,
              projectId,
              revision: view.revision,
              auditLogInfo
            })
          ),
          tx
        );
      }

      return {
        templateId: view.id,
        revision: view.revision,
        projectCount: projectIds.length,
        startedAt: started.lastAppliedAt as Date
      };
    });
  };

  const $executePlan = async (
    {
      orgId,
      rootOrgId,
      templateId,
      projectId,
      template,
      operations
    }: {
      orgId: string;
      rootOrgId: string;
      templateId: string;
      projectId: string;
      template: TProjectTemplateV2ApplyTemplate;
      operations: TProjectTemplateV2ApplyOperation[];
    },
    tx: Knex
  ) => {
    const memberships = membershipService.within(sealKnexTransaction(tx));
    const owner = { projectId };
    const links: { resourceType: ProjectTemplateV2ResourceType; resourceId: string; templateItemId: string }[] = [];
    const link = (op: TProjectTemplateV2ApplyOperation, resourceId: string) =>
      links.push({ resourceType: op.resourceType, resourceId, templateItemId: op.templateItemId });
    const opsOf = (section: TProjectTemplateV2ApplyOperation["section"]) =>
      operations.filter((op) => op.section === section && op.action !== ProjectTemplateV2ApplyAction.Unlink);
    const itemOf = <T extends { id: string }>(items: T[], op: TProjectTemplateV2ApplyOperation) =>
      items.find((item) => item.id === op.templateItemId) as T;

    const environmentOps = opsOf("environments");
    for (const op of environmentOps) {
      const { name, slug } = itemOf(template.environments, op);
      if (op.action === ProjectTemplateV2ApplyAction.Create) {
        // eslint-disable-next-line no-await-in-loop
        const position = (await projectEnvDAL.findLastEnvPosition(projectId, tx)) + 1;
        // eslint-disable-next-line no-await-in-loop
        const env = await projectEnvDAL.create({ name, slug, projectId, position }, tx);
        // eslint-disable-next-line no-await-in-loop
        await folderDAL.create({ name: "root", parentId: null, envId: env.id, version: 1 }, tx);
        link(op, env.id);
      } else {
        // eslint-disable-next-line no-await-in-loop
        await projectEnvDAL.updateById(op.resourceId as string, { name, slug }, tx);
        if (op.action === ProjectTemplateV2ApplyAction.Manage) link(op, op.resourceId as string);
      }
    }
    if (environmentOps.length)
      await secretsPermissionService
        .within(sealKnexTransaction(tx))
        .invalidateFolderGrants({ projectIds: [projectId] });

    for (const op of opsOf("roles")) {
      const { name, slug, permissions } = itemOf(template.roles, op);
      if (op.action === ProjectTemplateV2ApplyAction.Create) {
        // eslint-disable-next-line no-await-in-loop
        const [role] = await memberships.createRoles([Role.create({ owner, name, slug, rules: permissions })]);
        link(op, role.id);
      } else {
        // eslint-disable-next-line no-await-in-loop
        await memberships.updateRole({
          owner,
          roleId: op.resourceId as string,
          changes: { name, slug, rules: permissions }
        });
        if (op.action === ProjectTemplateV2ApplyAction.Manage) link(op, op.resourceId as string);
      }
    }

    const memberOps = operations.filter(
      (op) =>
        op.resourceType === ProjectTemplateV2ResourceType.Membership &&
        op.action !== ProjectTemplateV2ApplyAction.Unlink
    );
    const identityOps = opsOf("identities").filter((op) => op.resourceType === ProjectTemplateV2ResourceType.Identity);
    const state =
      memberOps.length || identityOps.length
        ? (await projectTemplateV2DAL.findApplyStates([projectId], tx)).get(projectId)
        : undefined;
    const roleIdsBySlug = new Map(state?.roles.map((role) => [role.slug, role.id]));
    const scope = { scope: AccessScope.Project as const, orgId, projectId };

    for (const op of memberOps) {
      const { section, actorId, roles } = itemOf(template.members, op);
      if (op.action === ProjectTemplateV2ApplyAction.Create) {
        let actor: Actor = Actor.identity(actorId);
        if (section === "users") actor = Actor.user(actorId);
        if (section === "groups") actor = Actor.group(actorId);
        const {
          added: [membership]
          // eslint-disable-next-line no-await-in-loop
        } = await memberships.addMembers({
          scope,
          actors: [actor],
          ...toProjectMembershipRoles(roles, roleIdsBySlug),
          parentAccess: { rootOrgId }
        });
        link(op, membership.id);
      } else {
        // eslint-disable-next-line no-await-in-loop
        await memberships.changeMembership({
          membershipId: op.resourceId as string,
          roles: toProjectMembershipRoles(roles, roleIdsBySlug)
        });
        if (op.action === ProjectTemplateV2ApplyAction.Manage) link(op, op.resourceId as string);
      }
    }

    for (const op of identityOps) {
      const { name, roles } = itemOf(template.createdIdentities, op);
      if (op.action === ProjectTemplateV2ApplyAction.Create) {
        // eslint-disable-next-line no-await-in-loop
        const { identity } = await addProjectManagedIdentity(
          { machineIdentityService, membershipService },
          { orgId, projectId, name, roles, roleIdsBySlug },
          tx
        );
        link(op, identity.id);
      } else {
        const current = state?.identities.find((identity) => identity.id === op.resourceId);
        if (current && current.name !== name)
          // eslint-disable-next-line no-await-in-loop
          await machineIdentityService.within(sealKnexTransaction(tx)).renameIdentity({ identityId: current.id, name });
        if (current?.membershipId) {
          // eslint-disable-next-line no-await-in-loop
          await memberships.changeMembership({
            membershipId: current.membershipId,
            roles: toProjectMembershipRoles(roles, roleIdsBySlug)
          });
        } else {
          // eslint-disable-next-line no-await-in-loop
          await memberships.addMembers({
            scope,
            actors: [Actor.identity(op.resourceId as string)],
            ...toProjectMembershipRoles(roles, roleIdsBySlug)
          });
        }
      }
    }

    await projectTemplateV2DAL.insertResourceLinks(
      links.map((row) => ({ ...row, templateId, projectId })),
      tx
    );
  };

  // Applies one revision of a template to one linked project, in one transaction. Locks in the order project creation
  // takes them (the template, then the members' org access, then the groups), so the two can't deadlock.
  const applyToProject = async ({
    orgId,
    templateId,
    projectId,
    revision,
    auditLogInfo
  }: {
    orgId: string;
    templateId: string;
    projectId: string;
    revision: number;
    auditLogInfo: AuditLogInfo;
  }): Promise<{ status: ProjectTemplateV2LinkStatus; error?: string }> => {
    const org = await orgDAL.findById(orgId);
    if (!org) return { status: ProjectTemplateV2LinkStatus.Skipped };
    const maxEnvironments = (await licenseService.getPlan(orgId)).limit(PlanLimit.Environments);

    const outcome = await projectTemplateV2DAL.transaction(async (tx) => {
      const link = await projectTemplateV2DAL.lockProjectLink(projectId, tx);
      if (!link || link.templateId !== templateId) return null;
      if (!(await projectTemplateV2DAL.lockById(templateId, tx))) return null;
      const stored = await projectTemplateV2DAL.findById(templateId, tx);
      // Saved since the run started: the project waits for the next apply, which the user previews again.
      if (stored.revision !== revision) return { status: ProjectTemplateV2LinkStatus.Skipped };

      const definition = stored.definition as TProjectTemplateV2Definition;
      const reachable = await membershipService.within(sealKnexTransaction(tx)).lockAndFindActorsWithOrgAccess({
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

      const state = (await projectTemplateV2DAL.findApplyStates([projectId], tx)).get(projectId);
      const plan = planProjectTemplateV2Apply({
        template,
        project: state as NonNullable<typeof state>,
        maxEnvironments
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
        { orgId, rootOrgId: org.rootOrgId ?? org.id, templateId, projectId, template, operations: plan.operations },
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
      return { status: ProjectTemplateV2LinkStatus.Applied, templateName: stored.name };
    });

    // Unlinked, relinked or the template deleted since the run started: nothing to report.
    if (!outcome) return { status: ProjectTemplateV2LinkStatus.Skipped };
    if ("templateName" in outcome) {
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
    await projectTemplateV2DAL.updateProjectLinks(
      { templateId, projectIds: [projectId] },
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
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.ProjectTemplates });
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
    error
  }: {
    templateId: string;
    projectId: string;
    error: unknown;
  }) => {
    if (!isApplyRefusal(error))
      logger.error(error, `Failed to apply project template [templateId=${templateId}] [projectId=${projectId}]`);
    await projectTemplateV2DAL.updateProjectLinks(
      { templateId, projectIds: [projectId] },
      {
        status: ProjectTemplateV2LinkStatus.Failed,
        lastError: isApplyRefusal(error)
          ? error.message
          : "Infisical couldn't apply the template to this project. Apply the template again to retry."
      }
    );
  };

  return { listLinkedProjects, previewApply, startApply, applyToProject, isApplyRefusal, recordApplyFailure };
};
