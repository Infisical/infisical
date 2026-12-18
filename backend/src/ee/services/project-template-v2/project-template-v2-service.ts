import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";
import { Knex } from "knex";
import isEqual from "lodash.isequal";
import pLimit from "p-limit";

import { ProjectType, TProjectTemplatesV2 } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { PlanFeature, PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionProjectTemplateActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { getPredefinedProjectRoles, ProjectProductPolicy } from "@app/domains/platform/project-management/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, ConflictError, NotFoundError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { getResourceLimits, ResourceLimit } from "@app/lib/resource-limits";
import { TOrgDALFactory } from "@app/services/org/org-dal";

import { TGroupDALFactory } from "../group/group-dal";
import { summarizeApplyPlan } from "./project-template-v2-apply-fns";
import { TProjectTemplateV2ApplyServiceFactory } from "./project-template-v2-apply-service";
import { TProjectTemplateV2DALFactory } from "./project-template-v2-dal";
import { buildLinkedProjectApplyRequested, ProjectTemplateApplyRequestedEventV1 } from "./project-template-v2-events";
import { resolveProjectTemplateV2 } from "./project-template-v2-fns";
import {
  ProjectTemplateV2LinkStatus,
  TApplyProjectTemplateV2DTO,
  TCreateProjectTemplateV2DTO,
  TDeleteProjectTemplateV2DTO,
  TGetProjectTemplateV2DTO,
  TGetProjectTemplateV2ForProjectDTO,
  TLinkProjectToTemplateV2DTO,
  TListProjectTemplatesV2DTO,
  TListProjectTemplateV2LinkedProjectsDTO,
  TPreviewProjectTemplateV2ApplyDTO,
  TProjectTemplateV2Definition,
  TProjectTemplateV2Input,
  TProjectTemplateV2View,
  TUpdateProjectTemplateV2DTO
} from "./project-template-v2-types";

const PREVIEW_PAGE_SIZE = 100;
const PREVIEW_CONCURRENCY = 5;

type TProjectTemplateV2ServiceFactoryDep = {
  licenseService: Pick<TLicenseService, "getPlan">;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  projectTemplateV2DAL: TProjectTemplateV2DALFactory;
  groupDAL: Pick<TGroupDALFactory, "findByOrgId">;
  orgDAL: Pick<TOrgDALFactory, "findActorsWithActiveOrgAccess" | "primaryNode">;
  machineIdentityService: Pick<TIdentityService, "findByIds">;
  projectTemplateV2ApplyService: Pick<TProjectTemplateV2ApplyServiceFactory, "previewProject">;
  eventEmitter: TEventEmitter;
  projectPermissionService: Pick<TProjectPermissionService, "getProjectPermission">;
};

export type TProjectTemplateV2ServiceFactory = ReturnType<typeof projectTemplateV2ServiceFactory>;

export const projectTemplateV2ServiceFactory = ({
  licenseService,
  orgPermissionService,
  projectTemplateV2DAL,
  groupDAL,
  orgDAL,
  machineIdentityService,
  projectTemplateV2ApplyService,
  eventEmitter,
  projectPermissionService
}: TProjectTemplateV2ServiceFactoryDep) => {
  const $getPlanAllowingTemplates = async (actor: TActorContext, verb: "create" | "update" | "use" | "apply") => {
    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.ProjectTemplates))
      throw new BadRequestError({
        message: `Failed to ${verb} project template due to plan restriction. Upgrade plan to access project templates.`
      });
    return plan;
  };

  // A template in another org is reported as not found, so its id can't be confirmed to exist.
  const $getOrgTemplate = async (actor: TActorContext, templateId: string) => {
    const template = await projectTemplateV2DAL.findByIdInOrg(templateId, actor.org.id);
    if (!template) throw new NotFoundError({ message: `Could not find project template with ID "${templateId}"` });
    return template;
  };

  // Org members are read from the primary: a member the save accepted must not look gone when the view is built from a
  // replica that hasn't caught up, or the editor would drop it on the next save. Users and identities count when they
  // reach the org directly or through a group, and groups when they belong to it or are linked into it from the root.
  // Adding a member needs active access; one already in the template (`kept`) stays while it is still a member in any
  // status, so deactivating someone doesn't drop them from the template on the next save.
  const $findOrgMembers = async ({
    orgId,
    users,
    groupIds,
    groupSlugs,
    identityIds,
    kept
  }: {
    orgId: string;
    users: { usernames: string[] } | { userIds: string[] };
    groupIds?: string[];
    groupSlugs?: string[];
    identityIds: string[];
    kept: { userIds: Set<string>; identityIds: Set<string> };
  }) => {
    const primary = orgDAL.primaryNode();
    const [candidateUsers, orgGroups, candidateIdentities] = await Promise.all([
      "usernames" in users
        ? projectTemplateV2DAL.findUsersByUsernames(users.usernames, primary)
        : projectTemplateV2DAL.findUsersByIds(users.userIds, primary),
      groupIds?.length || groupSlugs?.length ? groupDAL.findByOrgId(orgId, primary) : Promise.resolve([]),
      identityIds.length
        ? machineIdentityService.findByIds(identityIds, { readFrom: ReadFrom.Primary })
        : Promise.resolve([])
    ]);
    const actors = {
      orgId,
      userIds: candidateUsers.map((user) => user.userId),
      identityIds: candidateIdentities.map((identity) => identity.id)
    };
    const [withAccess, members] = await Promise.all([
      orgDAL.findActorsWithActiveOrgAccess(actors, primary),
      projectTemplateV2DAL.findOrgMemberActorIds(actors, primary)
    ]);
    const belongs = (id: string, active: Set<string>, keptIds: Set<string>, memberIds: Set<string>) =>
      active.has(id) || (keptIds.has(id) && memberIds.has(id));

    const groupsById = new Map(orgGroups.map((group) => [group.id, group]));
    return {
      users: candidateUsers.filter((user) => belongs(user.userId, withAccess.userIds, kept.userIds, members.userIds)),
      groups: [...groupsById.values()].filter(
        (group) => groupIds?.includes(group.id) || groupSlugs?.includes(group.slug)
      ),
      // A project's own identity belongs to that project and can't be given to others, as in project memberships.
      identities: candidateIdentities.filter(
        (identity) =>
          !identity.projectId && belongs(identity.id, withAccess.identityIds, kept.identityIds, members.identityIds)
      )
    };
  };

  const $resolveTemplate = async ({
    orgId,
    type,
    template,
    previous
  }: {
    orgId: string;
    type: ProjectType;
    template: TProjectTemplateV2Input;
    previous?: TProjectTemplateV2Definition;
  }) => {
    const { users, groups, identities } = template.accessControl;
    const identityIds = identities.items.flatMap((identity) => (identity.identityId ? [identity.identityId] : []));

    const {
      users: orgUsers,
      groups: orgGroups,
      identities: orgIdentities
    } = await $findOrgMembers({
      orgId,
      users: { usernames: users.items.map((user) => user.username) },
      groupSlugs: groups.items.map((group) => group.slug),
      identityIds,
      kept: {
        userIds: new Set(previous?.users.items.map((user) => user.userId)),
        identityIds: new Set(previous?.identities.items.flatMap((identity) => identity.identityId ?? []))
      }
    });

    const policy = ProjectProductPolicy.forType(type);
    const { problems, definition } = resolveProjectTemplateV2({
      template,
      previous,
      allowsEnvironments: policy.templatesCarryEnvironments,
      builtInRoleSlugs: getPredefinedProjectRoles({ projectId: "project-template", projectType: type }).map(
        (role) => role.slug
      ),
      orgUsers,
      orgGroupIdsBySlug: orgGroups.reduce(
        (bySlug, group) => bySlug.set(group.slug, [...(bySlug.get(group.slug) ?? []), group.id]),
        new Map<string, string[]>()
      ),
      orgIdentityIds: new Set(orgIdentities.map((identity) => identity.id))
    });

    if (problems.length)
      throw new BadRequestError({
        message:
          problems.length === 1 ? problems[0] : `The template has ${problems.length} problems: ${problems.join(" ")}`,
        details: { problems }
      });

    return definition;
  };

  const EMPTY_SYNC_SUMMARY = { upToDate: 0, behind: 0, applying: 0, failed: 0 };
  const $syncSummary = async (templateId: string) => {
    const [summary] = await projectTemplateV2DAL.countSyncStatuses([templateId]);
    return summary ? { ...EMPTY_SYNC_SUMMARY, ...summary, templateId: undefined } : EMPTY_SYNC_SUMMARY;
  };

  const $toView = async (template: TProjectTemplatesV2): Promise<TProjectTemplateV2View> => {
    const definition = template.definition as TProjectTemplateV2Definition;
    const userIds = definition.users.items.map((user) => user.userId);
    const groupIds = definition.groups.items.map((group) => group.groupId);
    const identityIds = definition.identities.items.flatMap((identity) =>
      identity.identityId ? [identity.identityId] : []
    );

    const { users, groups, identities } = await $findOrgMembers({
      orgId: template.orgId,
      users: { userIds },
      groupIds,
      identityIds,
      kept: { userIds: new Set(userIds), identityIds: new Set(identityIds) }
    });
    const usernamesById = new Map(users.map((user) => [user.userId, user.username]));
    const groupsById = new Map(groups.map((group) => [group.id, group]));
    const identityNamesById = new Map(identities.map((identity) => [identity.id, identity.name]));

    return {
      id: template.id,
      orgId: template.orgId,
      name: template.name,
      description: template.description ?? null,
      type: template.type as ProjectType,
      revision: template.revision,
      lastAppliedRevision: template.lastAppliedRevision ?? null,
      lastAppliedAt: template.lastAppliedAt ?? null,
      createdAt: template.createdAt,
      updatedAt: template.updatedAt,
      environments: definition.environments,
      accessControl: {
        roles: definition.roles,
        users: {
          strict: definition.users.strict,
          items: definition.users.items.map((user) => ({
            ...user,
            username: usernamesById.get(user.userId) ?? null
          }))
        },
        groups: {
          strict: definition.groups.strict,
          items: definition.groups.items.map((group) => ({
            ...group,
            slug: groupsById.get(group.groupId)?.slug ?? null,
            name: groupsById.get(group.groupId)?.name ?? null
          }))
        },
        identities: {
          strict: definition.identities.strict,
          items: definition.identities.items.map((identity) => ({
            ...identity,
            identityName: identity.identityId
              ? (identityNamesById.get(identity.identityId) ?? null)
              : identity.identityName
          }))
        }
      },
      syncSummary: await $syncSummary(template.id)
    };
  };

  const $assertNameAvailable = async (orgId: string, name: string, templateId?: string) => {
    const existing = await projectTemplateV2DAL.findOne({ orgId, name });
    if (existing && existing.id !== templateId)
      throw new BadRequestError({ message: `A project template with the name "${name}" already exists.` });
  };

  const $rethrowNameConflict = (error: unknown, name: string): never => {
    if (hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation))
      throw new BadRequestError({ message: `A project template with the name "${name}" already exists.` });
    throw error;
  };

  const $assertEnvironmentLimit = (
    plan: Awaited<ReturnType<typeof $getPlanAllowingTemplates>>,
    verb: "create" | "update",
    definition: TProjectTemplateV2Definition,
    previous?: TProjectTemplateV2Definition
  ) => {
    // Only a change that adds environments is held to the limit, so a template already past it can still be edited.
    const count = definition.environments.items.length;
    if (count > (previous?.environments.items.length ?? 0) && plan.exceeds(PlanLimit.Environments, count, 0))
      throw new BadRequestError({
        message: `Failed to ${verb} project template due to environment count exceeding your current limit of ${plan.limit(PlanLimit.Environments)}. Contact Infisical to increase limit.`
      });
  };

  const listTemplates = async ({ actor, offset, limit, search, type }: TListProjectTemplatesV2DTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.ProjectTemplates });

    const { templates, totalCount } = await projectTemplateV2DAL.findByOrgPaginated({
      orgId: actor.org.id,
      offset,
      limit,
      search,
      type
    });
    const summaries = new Map(
      (await projectTemplateV2DAL.countSyncStatuses(templates.map((template) => template.id))).map(
        ({ templateId, ...summary }) => [templateId, summary]
      )
    );
    return {
      templates: templates.map((template) => ({
        ...template,
        syncSummary: summaries.get(template.id) ?? EMPTY_SYNC_SUMMARY
      })),
      totalCount
    };
  };

  const getTemplateById = async ({ actor, templateId }: TGetProjectTemplateV2DTO) => {
    const template = await $getOrgTemplate(actor, templateId);

    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.ProjectTemplates });

    return $toView(template);
  };

  const createTemplate = async ({ actor, name, description, type, template }: TCreateProjectTemplateV2DTO) => {
    const plan = await $getPlanAllowingTemplates(actor, "create");

    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Create, subject: OrgPermissionSubjects.ProjectTemplates });

    ProjectProductPolicy.forType(type).assertSupportsTemplates();

    const definition = await $resolveTemplate({ orgId: actor.org.id, type, template });
    $assertEnvironmentLimit(plan, "create", definition);
    await $assertNameAvailable(actor.org.id, name);

    const resourceLimits = await getResourceLimits(licenseService, actor.org.id);

    const created = await projectTemplateV2DAL
      .transaction(async (tx) => {
        if (type === ProjectType.SecretManager && resourceLimits.max(ResourceLimit.ProjectTemplatesPerOrg) !== null) {
          resourceLimits.assertWithin({
            limit: ResourceLimit.ProjectTemplatesPerOrg,
            used: await projectTemplateV2DAL.countByTypeInOrgTree(actor.org.rootOrgId, ProjectType.SecretManager, tx),
            describe: (max) =>
              `Your organization and its sub-organizations already have the maximum of ${max} Secrets Management project templates. Delete templates you no longer use before creating another.`
          });
        }

        return projectTemplateV2DAL.create(
          {
            orgId: actor.org.id,
            name,
            description: description || null,
            type,
            definition: JSON.stringify(definition)
          },
          tx
        );
      })
      .catch((error: unknown) => $rethrowNameConflict(error, name));

    return $toView(created);
  };

  const updateTemplate = async ({
    actor,
    templateId,
    revision,
    name,
    description,
    template
  }: TUpdateProjectTemplateV2DTO) => {
    const plan = await $getPlanAllowingTemplates(actor, "update");
    const existing = await $getOrgTemplate(actor, templateId);

    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.ProjectTemplates });

    const conflictError = new ConflictError({
      message: `Project template "${existing.name}" was changed by someone else after you loaded it. Reload it to get the latest version, then make your changes again.`
    });
    if (existing.revision !== revision) throw conflictError;

    const previous = existing.definition as TProjectTemplateV2Definition;
    const definition = await $resolveTemplate({
      orgId: existing.orgId,
      type: existing.type as ProjectType,
      template,
      previous
    });
    const normalizedDescription = description || null;

    if (
      name === existing.name &&
      normalizedDescription === (existing.description ?? null) &&
      isEqual(definition, previous)
    ) {
      return $toView(existing);
    }

    $assertEnvironmentLimit(plan, "update", definition, previous);
    if (name !== existing.name) await $assertNameAvailable(existing.orgId, name, existing.id);

    const updated = await projectTemplateV2DAL
      .updateIfRevision(
        { id: existing.id, orgId: existing.orgId, revision },
        { name, description: normalizedDescription, definition: JSON.stringify(definition) }
      )
      .catch((error: unknown) => $rethrowNameConflict(error, name));
    if (!updated) throw conflictError;

    return $toView(updated);
  };

  const deleteTemplate = async ({ actor, templateId }: TDeleteProjectTemplateV2DTO) => {
    const template = await $getOrgTemplate(actor, templateId);

    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Delete, subject: OrgPermissionSubjects.ProjectTemplates });

    const view = await $toView(template);
    await projectTemplateV2DAL.deleteById(template.id);
    return view;
  };

  // For project creation, which needs the plan and template read access, as v1 templates do. Members are the ones
  // that still have active org access now; anyone else is skipped, as v1 skips members that left.
  const getTemplateForProject = async ({ actor, templateId, type }: TGetProjectTemplateV2ForProjectDTO) => {
    await $getPlanAllowingTemplates(actor, "use");
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.ProjectTemplates });
    const template = await $getOrgTemplate(actor, templateId);
    if (template.type !== type)
      throw new BadRequestError({
        message: `Project template "${template.name}" is for ${template.type} projects, not ${type} projects.`
      });

    const definition = template.definition as TProjectTemplateV2Definition;
    const identityIds = definition.identities.items.flatMap((identity) => identity.identityId ?? []);
    const members = await $findOrgMembers({
      orgId: actor.org.id,
      users: { userIds: definition.users.items.map((user) => user.userId) },
      groupIds: definition.groups.items.map((group) => group.groupId),
      identityIds,
      kept: { userIds: new Set(), identityIds: new Set() }
    });
    const activeUserIds = new Set(members.users.map((user) => user.userId));
    const orgGroupIds = new Set(members.groups.map((group) => group.id));
    const activeIdentityIds = new Set(members.identities.map((identity) => identity.id));

    return {
      id: template.id,
      name: template.name,
      revision: template.revision,
      environments: definition.environments.items,
      roles: definition.roles.items.map(({ id, name, slug, permissions }) => ({
        id,
        name,
        slug,
        permissions: packRules(permissions as Parameters<typeof packRules>[0])
      })),
      users: definition.users.items.filter((user) => activeUserIds.has(user.userId)),
      groups: definition.groups.items.filter((group) => orgGroupIds.has(group.groupId)),
      identities: definition.identities.items.flatMap((identity) =>
        identity.identityId && activeIdentityIds.has(identity.identityId)
          ? [{ id: identity.id, identityId: identity.identityId, roles: identity.roles }]
          : []
      ),
      projectManagedIdentities: definition.identities.items.flatMap((identity) =>
        !identity.identityId && identity.identityName
          ? [{ id: identity.id, name: identity.identityName, roles: identity.roles }]
          : []
      )
    };
  };

  // Records what a project created from a template got from it, so a later apply can find each item's resource.
  const linkProjectToTemplate = async (
    { templateId, revision, projectId, resources }: TLinkProjectToTemplateV2DTO,
    tx: Knex
  ) =>
    projectTemplateV2DAL.createProjectLink(
      { templateId, projectId, status: ProjectTemplateV2LinkStatus.Applied, appliedRevision: revision, resources },
      tx
    );

  // Starts applying the revision the caller reviewed. A full run supersedes any earlier one; a retry queues one project
  // and leaves a running fan-out alone. Applying writes into every linked project without that project's own permission
  // checks, so it takes its own permission.
  const applyTemplate = async ({ actor, templateId, revision, projectId }: TApplyProjectTemplateV2DTO) => {
    await $getPlanAllowingTemplates(actor, "apply");
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionProjectTemplateActions.Apply,
      subject: OrgPermissionSubjects.ProjectTemplates
    });
    const template = await $getOrgTemplate(actor, templateId);
    const runId = randomUUID();

    return projectTemplateV2DAL.transaction(async (tx) => {
      const locked = await projectTemplateV2DAL.lockTemplate(template.id, "update", tx);
      if (!locked) throw new NotFoundError({ message: `Could not find project template with ID "${templateId}"` });
      if (locked.revision !== revision)
        throw new ConflictError({
          message: `Project template "${locked.name}" was changed after you reviewed it. Reload it, review the changes, then apply again.`
        });

      if (projectId) {
        const queued = await projectTemplateV2DAL.queueProjectForRetry({ templateId, projectId, runId, revision }, tx);
        if (!queued)
          throw new NotFoundError({
            message: `Project "${projectId}" is not linked to project template "${locked.name}".`
          });
        await eventEmitter.emit([buildLinkedProjectApplyRequested({ templateId, projectId, runId, revision })], tx);
        return { template: locked, runId, revision, retriedProject: queued };
      }

      await projectTemplateV2DAL.startApplyRun(
        { templateId: template.id, runId, revision, actorType: actor.principal.type, actorId: actor.principal.id },
        tx
      );
      await eventEmitter.emit([ProjectTemplateApplyRequestedEventV1.build({ templateId, runId, revision })], tx);
      return { template: locked, runId, revision, retriedProject: null };
    });
  };

  // What applying the reviewed revision would change in each linked project. Reads only, so it needs neither a lock nor
  // the plan; the apply itself checks the plan.
  const previewApply = async ({ actor, templateId, revision }: TPreviewProjectTemplateV2ApplyDTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionProjectTemplateActions.Apply,
      subject: OrgPermissionSubjects.ProjectTemplates
    });
    const template = await $getOrgTemplate(actor, templateId);
    if (template.revision !== revision)
      throw new ConflictError({
        message: `Project template "${template.name}" was changed after you loaded it. Reload it to preview the latest version.`
      });

    const projects: Awaited<ReturnType<typeof projectTemplateV2DAL.listLinkedProjects>>["projects"] = [];
    for (let offset = 0; ; offset += PREVIEW_PAGE_SIZE) {
      // eslint-disable-next-line no-await-in-loop
      const page = await projectTemplateV2DAL.listLinkedProjects({ templateId, offset, limit: PREVIEW_PAGE_SIZE });
      projects.push(...page.projects);
      if (page.projects.length < PREVIEW_PAGE_SIZE) break;
    }

    const limit = pLimit(PREVIEW_CONCURRENCY);
    const previews = await Promise.all(
      projects.map((project) =>
        limit(async () => {
          const plan = await projectTemplateV2ApplyService.previewProject({
            definition: template.definition as TProjectTemplateV2Definition,
            type: template.type as ProjectType,
            project: { id: project.projectId, orgId: template.orgId }
          });
          return {
            projectId: project.projectId,
            projectName: project.projectName,
            projectSlug: project.projectSlug,
            status: project.status,
            appliedRevision: project.appliedRevision,
            changes: summarizeApplyPlan(plan),
            hasChanges: plan.operations.length > 0 || plan.environmentPositions.length > 0,
            problems: plan.problems,
            warnings: plan.warnings
          };
        })
      )
    );
    return { template, revision, projects: previews };
  };

  const listLinkedProjects = async ({
    actor,
    templateId,
    offset,
    limit,
    search
  }: TListProjectTemplateV2LinkedProjectsDTO) => {
    const template = await $getOrgTemplate(actor, templateId);
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.ProjectTemplates });
    return {
      template,
      ...(await projectTemplateV2DAL.listLinkedProjects({ templateId: template.id, offset, limit, search }))
    };
  };

  // Which of a project's resources a template manages, so the project's pages can show them read-only. Any member of the
  // project can see this.
  const listProjectManagedResources = async ({ actor, projectId }: { actor: TActorContext; projectId: string }) => {
    await projectPermissionService.getProjectPermission({ actor, projectId });
    return projectTemplateV2DAL.listProjectManagedResources(projectId);
  };

  return {
    listProjectManagedResources,
    applyTemplate,
    previewApply,
    listLinkedProjects,
    getTemplateForProject,
    linkProjectToTemplate,
    listTemplates,
    getTemplateById,
    createTemplate,
    updateTemplate,
    deleteTemplate
  };
};
