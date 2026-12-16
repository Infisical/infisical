import isEqual from "lodash.isequal";

import { ProjectType, TProjectTemplatesV2 } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { PlanFeature, PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import {
  OrgPermissionActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import { getPredefinedProjectRoles, ProjectProductPolicy } from "@app/domains/platform/project-management/ce/module";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, ConflictError, NotFoundError } from "@app/lib/errors";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { getResourceLimits, ResourceLimit } from "@app/lib/resource-limits";
import { TOrgDALFactory } from "@app/services/org/org-dal";

import { TGroupDALFactory } from "../group/group-dal";
import { TProjectTemplateV2DALFactory } from "./project-template-v2-dal";
import { resolveProjectTemplateV2Document } from "./project-template-v2-fns";
import {
  TCreateProjectTemplateV2DTO,
  TDeleteProjectTemplateV2DTO,
  TGetProjectTemplateV2DTO,
  TListProjectTemplatesV2DTO,
  TProjectTemplateV2Definition,
  TProjectTemplateV2DocumentInput,
  TProjectTemplateV2View,
  TUpdateProjectTemplateV2DTO
} from "./project-template-v2-types";

type TProjectTemplateV2ServiceFactoryDep = {
  licenseService: Pick<TLicenseService, "getPlan">;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  projectTemplateV2DAL: TProjectTemplateV2DALFactory;
  groupDAL: Pick<TGroupDALFactory, "findByOrgId">;
  orgDAL: Pick<TOrgDALFactory, "findActorsWithActiveOrgAccess" | "primaryNode">;
  machineIdentityService: Pick<TIdentityService, "findByIds">;
};

export type TProjectTemplateV2ServiceFactory = ReturnType<typeof projectTemplateV2ServiceFactory>;

export const projectTemplateV2ServiceFactory = ({
  licenseService,
  orgPermissionService,
  projectTemplateV2DAL,
  groupDAL,
  orgDAL,
  machineIdentityService
}: TProjectTemplateV2ServiceFactoryDep) => {
  const $getPlanAllowingTemplates = async (actor: TActorContext, verb: "create" | "update") => {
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
      identities: candidateIdentities.filter((identity) =>
        belongs(identity.id, withAccess.identityIds, kept.identityIds, members.identityIds)
      )
    };
  };

  const $resolveDocument = async ({
    orgId,
    type,
    document,
    previous
  }: {
    orgId: string;
    type: ProjectType;
    document: TProjectTemplateV2DocumentInput;
    previous?: TProjectTemplateV2Definition;
  }) => {
    const { users, groups, identities } = document.accessControl;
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
    const { problems, definition } = resolveProjectTemplateV2Document({
      document,
      previous,
      allowsEnvironments: policy.templatesCarryEnvironments,
      builtInRoleSlugs: getPredefinedProjectRoles({ projectId: "project-template", projectType: type }).map(
        (role) => role.slug
      ),
      orgUserIdsByUsername: new Map(orgUsers.map((user) => [user.username.toLowerCase(), user.userId])),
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
      }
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
    definition: TProjectTemplateV2Definition
  ) => {
    const count = definition.environments.items.length;
    if (count && plan.exceeds(PlanLimit.Environments, count, 0))
      throw new BadRequestError({
        message: `Failed to ${verb} project template due to environment count exceeding your current limit of ${plan.limit(PlanLimit.Environments)}. Contact Infisical to increase limit.`
      });
  };

  const listTemplates = async ({ actor, offset, limit, search, type }: TListProjectTemplatesV2DTO) => {
    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.ProjectTemplates });

    return projectTemplateV2DAL.findByOrgPaginated({ orgId: actor.org.id, offset, limit, search, type });
  };

  const getTemplateById = async ({ actor, templateId }: TGetProjectTemplateV2DTO) => {
    const template = await $getOrgTemplate(actor, templateId);

    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Read, subject: OrgPermissionSubjects.ProjectTemplates });

    return $toView(template);
  };

  const createTemplate = async ({ actor, name, description, type, document }: TCreateProjectTemplateV2DTO) => {
    const plan = await $getPlanAllowingTemplates(actor, "create");

    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Create, subject: OrgPermissionSubjects.ProjectTemplates });

    ProjectProductPolicy.forType(type).assertSupportsTemplates();

    const definition = await $resolveDocument({ orgId: actor.org.id, type, document });
    $assertEnvironmentLimit(plan, "create", definition);
    await $assertNameAvailable(actor.org.id, name);

    const resourceLimits = await getResourceLimits(licenseService, actor.org.id);

    const template = await projectTemplateV2DAL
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

    return $toView(template);
  };

  const updateTemplate = async ({
    actor,
    templateId,
    revision,
    name,
    description,
    document
  }: TUpdateProjectTemplateV2DTO) => {
    const plan = await $getPlanAllowingTemplates(actor, "update");
    const template = await $getOrgTemplate(actor, templateId);

    const permission = await orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionActions.Edit, subject: OrgPermissionSubjects.ProjectTemplates });

    const conflictError = new ConflictError({
      message: `Project template "${template.name}" was changed by someone else after you loaded it. Reload it to get the latest version, then make your changes again.`
    });
    if (template.revision !== revision) throw conflictError;

    const previous = template.definition as TProjectTemplateV2Definition;
    const definition = await $resolveDocument({
      orgId: template.orgId,
      type: template.type as ProjectType,
      document,
      previous
    });
    const normalizedDescription = description || null;

    if (
      name === template.name &&
      normalizedDescription === (template.description ?? null) &&
      isEqual(definition, previous)
    ) {
      return $toView(template);
    }

    $assertEnvironmentLimit(plan, "update", definition);
    if (name !== template.name) await $assertNameAvailable(template.orgId, name, template.id);

    const updated = await projectTemplateV2DAL
      .updateIfRevision(
        { id: template.id, orgId: template.orgId, revision },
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

  return {
    listTemplates,
    getTemplateById,
    createTemplate,
    updateTemplate,
    deleteTemplate
  };
};
