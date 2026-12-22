import { packRules } from "@casl/ability/extra";
import { Knex } from "knex";
import isEqual from "lodash.isequal";
import { v5 as uuidv5 } from "uuid";

import { ProjectType, TProjectTemplatesV2 } from "@app/db/schemas";
import { InfisicalProjectTemplate } from "@app/domains/domains";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { PlanFeature, PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import {
  OrgPermissionProjectTemplateActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { getPredefinedProjectRoles } from "@app/domains/platform/project-management/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, ConflictError, NotFoundError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { getResourceLimits, ResourceLimit } from "@app/lib/resource-limits";
import { TOrgDALFactory } from "@app/services/org/org-dal";

import { TGroupDALFactory } from "../group/group-dal";
import { PROJECT_TEMPLATE_V2_VERSION, TProjectTemplateV2DALFactory } from "./project-template-v2-dal";
import {
  DEFAULT_PROJECT_TEMPLATE_V2_ENVIRONMENTS,
  normalizeProjectTemplateV2Request,
  resolveProjectTemplateV2
} from "./project-template-v2-fns";
import {
  ProjectTemplateV2LinkStatus,
  ProjectTemplateV2ResourceType,
  TCreateProjectTemplateV2DTO,
  TDeleteProjectTemplateV2DTO,
  TGetProjectTemplateV2DTO,
  TGetProjectTemplateV2ForProjectDTO,
  TGetProjectTemplateV2LinkDTO,
  TLinkProjectToTemplateV2DTO,
  TListProjectTemplatesV2DTO,
  TProjectTemplateV2Definition,
  TProjectTemplateV2Request,
  TProjectTemplateV2Link,
  TProjectTemplateV2Summary,
  TProjectTemplateV2View,
  TUpdateProjectTemplateV2DTO
} from "./project-template-v2-types";

// Project templates v2 are for Secrets Management projects only.
const TEMPLATE_PROJECT_TYPE = ProjectType.SecretManager;

// Gives the built-in template and its environments stable ids, so the template can be opened by id.
const DEFAULT_TEMPLATE_ID_NAMESPACE = "0b8f3c4e-5d1a-4e7b-9c2f-6a8d1e3b5f70";
const DEFAULT_TEMPLATE_ID = uuidv5(TEMPLATE_PROJECT_TYPE, DEFAULT_TEMPLATE_ID_NAMESPACE);

// Infisical's built-in template. Not stored, so it can be read but not changed or deleted, and a project created from
// it gets the default environments and links to nothing.
const defaultTemplateView = (orgId: string): TProjectTemplateV2View => {
  const now = new Date();
  return {
    id: DEFAULT_TEMPLATE_ID,
    orgId,
    name: InfisicalProjectTemplate.Default,
    description: "Infisical's default Secrets Management project template",
    isDefault: true,
    revision: 1,
    lastAppliedRevision: null,
    lastAppliedAt: null,
    createdAt: now,
    updatedAt: now,
    environments: {
      strict: false,
      items: DEFAULT_PROJECT_TEMPLATE_V2_ENVIRONMENTS.items.map((environment, index) => ({
        id: uuidv5(`${TEMPLATE_PROJECT_TYPE}:${environment.slug}`, DEFAULT_TEMPLATE_ID_NAMESPACE),
        ...environment,
        position: index + 1
      }))
    },
    accessControl: {
      roles: { strict: false, items: [] },
      users: { strict: false, items: [] },
      groups: { strict: false, items: [] },
      identities: { strict: false, items: [] }
    }
  };
};

const defaultTemplateSummary = (orgId: string): TProjectTemplateV2Summary => {
  const { environments: _environments, accessControl: _accessControl, ...summary } = defaultTemplateView(orgId);
  return { ...summary, version: PROJECT_TEMPLATE_V2_VERSION, linkedProjectCount: 0 };
};

const assertNotDefaultTemplate = (templateId: string, verb: string) => {
  if (templateId === DEFAULT_TEMPLATE_ID)
    throw new BadRequestError({ message: `Infisical's built-in default project template can't be ${verb}.` });
};

type TProjectTemplateV2ServiceFactoryDep = {
  licenseService: Pick<TLicenseService, "getPlan">;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  projectTemplateV2DAL: TProjectTemplateV2DALFactory;
  groupDAL: Pick<TGroupDALFactory, "findByOrgId">;
  orgDAL: Pick<TOrgDALFactory, "findActorsWithActiveOrgAccess" | "findActorsWithOrgAccess" | "primaryNode">;
  machineIdentityService: Pick<TIdentityService, "findByIds">;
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
  projectPermissionService
}: TProjectTemplateV2ServiceFactoryDep) => {
  const $getPlanAllowingTemplates = async (actor: TActorContext, verb: "create" | "update" | "use") => {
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
      orgDAL.findActorsWithOrgAccess(actors, primary)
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
    template: request,
    previous
  }: {
    orgId: string;
    template: TProjectTemplateV2Request;
    previous?: TProjectTemplateV2Definition;
  }) => {
    const template = normalizeProjectTemplateV2Request(request);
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

    const { problems, definition } = resolveProjectTemplateV2({
      template,
      previous,
      builtInRoleSlugs: getPredefinedProjectRoles({
        projectId: "project-template",
        projectType: TEMPLATE_PROJECT_TYPE
      }).map((role) => role.slug),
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
      isDefault: false,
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
      }
    };
  };

  const $assertNameAvailable = async (orgId: string, name: string, templateId?: string) => {
    if (await projectTemplateV2DAL.isNameTaken(orgId, name, templateId))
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
    definition: TProjectTemplateV2Definition
  ) => {
    const count = definition.environments.items.length;
    if (count && plan.exceeds(PlanLimit.Environments, count, 0))
      throw new BadRequestError({
        message: `Failed to ${verb} project template due to environment count exceeding your current limit of ${plan.limit(PlanLimit.Environments)}. Contact Infisical to increase limit.`
      });
  };

  const listTemplates = async ({ actor, offset, limit, search }: TListProjectTemplatesV2DTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionProjectTemplateActions.Read,
      subject: OrgPermissionSubjects.ProjectTemplates
    });

    // The built-in default goes first, when the search matches its name.
    const isDefaultSearched = !search || InfisicalProjectTemplate.Default.includes(search.toLowerCase());
    const defaults = isDefaultSearched ? [defaultTemplateSummary(actor.org.id)] : [];
    const pageDefaults = defaults.slice(offset, offset + limit);

    const { templates, totalCount } = await projectTemplateV2DAL.findByOrgPaginated({
      orgId: actor.org.id,
      offset: Math.max(0, offset - defaults.length),
      limit: limit - pageDefaults.length,
      search
    });
    return {
      templates: [
        ...pageDefaults,
        ...templates.map((template): TProjectTemplateV2Summary => ({ ...template, isDefault: false }))
      ],
      totalCount: totalCount + defaults.length
    };
  };

  const getTemplateById = async ({ actor, templateId }: TGetProjectTemplateV2DTO) => {
    if (templateId === DEFAULT_TEMPLATE_ID) {
      const permission = await orgPermissionService.getOrgPermission({ actor });
      permission.assert({
        action: OrgPermissionProjectTemplateActions.Read,
        subject: OrgPermissionSubjects.ProjectTemplates
      });
      return defaultTemplateView(actor.org.id);
    }

    const template = await $getOrgTemplate(actor, templateId);

    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionProjectTemplateActions.Read,
      subject: OrgPermissionSubjects.ProjectTemplates
    });

    return $toView(template);
  };

  const createTemplate = async ({ actor, name, description, template }: TCreateProjectTemplateV2DTO) => {
    const plan = await $getPlanAllowingTemplates(actor, "create");

    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionProjectTemplateActions.Create,
      subject: OrgPermissionSubjects.ProjectTemplates
    });

    const definition = await $resolveTemplate({ orgId: actor.org.id, template });
    $assertEnvironmentLimit(plan, "create", definition);
    await $assertNameAvailable(actor.org.id, name);

    const resourceLimits = await getResourceLimits(licenseService, actor.org.id);

    const created = await projectTemplateV2DAL
      .transaction(async (tx) => {
        if (resourceLimits.max(ResourceLimit.ProjectTemplatesPerOrg) !== null) {
          resourceLimits.assertWithin({
            limit: ResourceLimit.ProjectTemplatesPerOrg,
            used: await projectTemplateV2DAL.countInOrgTree(actor.org.rootOrgId, tx),
            describe: (max) =>
              `Your organization and its sub-organizations already have the maximum of ${max} Secrets Management project templates. Delete templates you no longer use before creating another.`
          });
        }

        return projectTemplateV2DAL.create(
          {
            orgId: actor.org.id,
            name,
            description: description || null,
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
    assertNotDefaultTemplate(templateId, "changed");
    const plan = await $getPlanAllowingTemplates(actor, "update");
    const existing = await $getOrgTemplate(actor, templateId);

    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionProjectTemplateActions.Edit,
      subject: OrgPermissionSubjects.ProjectTemplates
    });

    const conflictError = new ConflictError({
      message: `Project template "${existing.name}" was changed by someone else after you loaded it. Reload it to get the latest version, then make your changes again.`
    });
    if (existing.revision !== revision) throw conflictError;

    const previous = existing.definition as TProjectTemplateV2Definition;
    const definition = await $resolveTemplate({ orgId: existing.orgId, template, previous });
    const normalizedDescription = description || null;

    if (
      name === existing.name &&
      normalizedDescription === (existing.description ?? null) &&
      isEqual(definition, previous)
    ) {
      return $toView(existing);
    }

    $assertEnvironmentLimit(plan, "update", definition);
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
    assertNotDefaultTemplate(templateId, "deleted");
    const template = await $getOrgTemplate(actor, templateId);

    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionProjectTemplateActions.Delete,
      subject: OrgPermissionSubjects.ProjectTemplates
    });

    const view = await $toView(template);
    await projectTemplateV2DAL.deleteById(template.id);
    return view;
  };

  // For project creation, which needs the plan and template read access, as v1 templates do. Members are the ones
  // that still have active org access now; anyone else is skipped, as v1 skips members that left.
  const getTemplateForProject = async ({ actor, templateId, type }: TGetProjectTemplateV2ForProjectDTO) => {
    if (type !== TEMPLATE_PROJECT_TYPE)
      throw new BadRequestError({ message: "Project templates can only be used for Secrets Management projects." });
    if (templateId === DEFAULT_TEMPLATE_ID)
      throw new BadRequestError({
        message: "To use Infisical's built-in default project template, create the project without a template."
      });
    await $getPlanAllowingTemplates(actor, "use");
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionProjectTemplateActions.Read,
      subject: OrgPermissionSubjects.ProjectTemplates
    });
    const template = await $getOrgTemplate(actor, templateId);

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
  // Holds the template for a project being created from it, so it can't be deleted before the project links to it.
  const lockTemplateForProject = async ({ templateId, name }: { templateId: string; name: string }, tx: Knex) => {
    if (await projectTemplateV2DAL.lockById(templateId, tx)) return;
    throw new NotFoundError({
      message: `Project template "${name}" was deleted while the project was being created. Choose another template and try again.`
    });
  };

  const lockGroupsLinkedToOrg = ({ orgId, groupIds }: { orgId: string; groupIds: string[] }, tx: Knex) =>
    projectTemplateV2DAL.lockGroupsLinkedToOrg(orgId, groupIds, tx);

  const linkProjectToTemplate = async (
    { templateId, revision, projectId, resources, members }: TLinkProjectToTemplateV2DTO,
    tx: Knex
  ) => {
    const memberships = members.length ? await projectTemplateV2DAL.findProjectMemberships(projectId, tx) : [];
    const membershipIdOf = ({ userId, groupId, identityId }: TLinkProjectToTemplateV2DTO["members"][number]) =>
      memberships.find(
        (membership) =>
          (userId && membership.actorUserId === userId) ||
          (groupId && membership.actorGroupId === groupId) ||
          (identityId && membership.actorIdentityId === identityId)
      )?.id;
    const membershipResources = members.flatMap((member) => {
      const resourceId = membershipIdOf(member);
      return resourceId
        ? [
            {
              resourceType: ProjectTemplateV2ResourceType.Membership,
              resourceId,
              templateItemId: member.templateItemId
            }
          ]
        : [];
    });

    return projectTemplateV2DAL.createProjectLink(
      {
        templateId,
        projectId,
        status: ProjectTemplateV2LinkStatus.Applied,
        appliedRevision: revision,
        resources: [...resources, ...membershipResources]
      },
      tx
    );
  };

  // Any project member may read it: it only says which of the project's resources are read-only.
  const getProjectTemplateLink = async ({
    actor,
    projectId
  }: TGetProjectTemplateV2LinkDTO): Promise<TProjectTemplateV2Link | null> => {
    await projectPermissionService.getProjectPermission({ actor, projectId });

    const link = await projectTemplateV2DAL.findProjectLink(projectId);
    if (!link) return null;

    const [resources, identityMembershipIds, groupIds] = await Promise.all([
      projectTemplateV2DAL.findProjectResourceLinks(projectId),
      projectTemplateV2DAL.findIdentityLinkedMembershipIds(projectId),
      projectTemplateV2DAL.findManagedGroupIds(projectId)
    ]);
    const idsOf = (type: ProjectTemplateV2ResourceType) =>
      resources.filter((resource) => resource.resourceType === type).map((resource) => resource.resourceId);

    return {
      ...link,
      environmentIds: idsOf(ProjectTemplateV2ResourceType.Environment),
      roleIds: idsOf(ProjectTemplateV2ResourceType.Role),
      membershipIds: [...idsOf(ProjectTemplateV2ResourceType.Membership), ...identityMembershipIds],
      identityIds: idsOf(ProjectTemplateV2ResourceType.Identity),
      groupIds
    };
  };

  return {
    getTemplateForProject,
    lockTemplateForProject,
    lockGroupsLinkedToOrg,
    getProjectTemplateLink,
    linkProjectToTemplate,
    listTemplates,
    getTemplateById,
    createTemplate,
    updateTemplate,
    deleteTemplate
  };
};
