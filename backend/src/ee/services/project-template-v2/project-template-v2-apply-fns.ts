import { packRules } from "@casl/ability/extra";
import isEqual from "lodash.isequal";

import { ProjectMembershipRole } from "@app/db/schemas";

import {
  ProjectTemplateV2ResourceType,
  TProjectTemplateV2Definition,
  TProjectTemplateV2Environment,
  TProjectTemplateV2Role
} from "./project-template-v2-types";

export type TApplyMemberActorType = "user" | "group" | "identity";

export type TApplyTemporaryRole = {
  role: string;
  temporaryRange: string | null;
  temporaryAccessStartTime: Date | null;
};

export type TProjectApplyState = {
  // Soft-deleted environments included: they still hold their slug and position.
  environments: { id: string; name: string; slug: string; position: number; isDeleted: boolean }[];
  // The project's custom roles, with permissions as stored (packed).
  roles: { id: string; name: string; slug: string; permissions: unknown }[];
  // Direct memberships only. Role slugs, custom roles by their slug.
  memberships: {
    id: string;
    actorType: TApplyMemberActorType;
    actorId: string;
    permanentRoles: string[];
    temporaryRoles: TApplyTemporaryRole[];
  }[];
  // Identities owned by this project.
  identities: { id: string; name: string }[];
  links: { id: string; resourceType: string; resourceId: string; templateItemId: string }[];
};

// Who may join the project now: users and identities with active org access, groups in the org or linked into it.
export type TProjectApplyAccess = {
  userIds: ReadonlySet<string>;
  identityIds: ReadonlySet<string>;
  groupIds: ReadonlySet<string>;
};

export type TProjectApplyLimits = {
  exceedsEnvironmentLimit: (count: number) => boolean;
  environmentLimit: number | null;
};

type TLink = { resourceType: ProjectTemplateV2ResourceType; resourceId?: string; templateItemId: string };

export type TApplyOperation =
  | { type: "create-environment"; templateItemId: string; name: string; slug: string }
  | { type: "update-environment"; environmentId: string; name: string; adopt: boolean; templateItemId: string }
  | { type: "create-role"; templateItemId: string; name: string; slug: string; permissions: unknown }
  | {
      type: "update-role";
      roleId: string;
      name: string;
      slug: string;
      // Packed, as stored, for comparison; the rules as the template holds them, for the write.
      permissions: unknown;
      rules: unknown[];
      adopt: boolean;
      templateItemId: string;
    }
  | {
      type: "add-member";
      templateItemId: string;
      actorType: TApplyMemberActorType;
      actorId: string;
      roles: string[];
    }
  | {
      type: "change-member";
      membershipId: string;
      templateItemId: string;
      roles: string[];
      temporaryRoles: TApplyTemporaryRole[];
      adopt: boolean;
    }
  | { type: "create-identity"; templateItemId: string; name: string; roles: string[] }
  | {
      type: "update-identity";
      identityId: string;
      templateItemId: string;
      // Set when the identity is renamed.
      name: string | null;
      membershipId: string | null;
      roles: string[];
      temporaryRoles: TApplyTemporaryRole[];
      adopt: boolean;
    }
  | { type: "unlink"; linkId: string; resourceType: string; resourceId: string }
  | { type: "drop-link"; linkId: string };

export type TApplyPlan = {
  operations: TApplyOperation[];
  // Final positions of every environment, by id for existing ones and by template item for new ones.
  environmentPositions: { environmentId?: string; templateItemId?: string; position: number }[];
  problems: string[];
  warnings: string[];
};

export const isApplyPlanEmpty = (plan: TApplyPlan) => !plan.operations.length && !plan.problems.length;

const sameRoles = (a: string[], b: string[]) => isEqual([...new Set(a)].sort(), [...new Set(b)].sort());

const linksByItem = (state: TProjectApplyState) => new Map(state.links.map((link) => [link.templateItemId, link]));

// A removed template item leaves a link the project keeps as its own resource. A link whose resource is gone is dropped.
const resolveStaleLinks = (state: TProjectApplyState, templateItemIds: Set<string>, existingIds: Set<string>) =>
  state.links.flatMap<TApplyOperation>((link) => {
    if (!existingIds.has(link.resourceId)) return [{ type: "drop-link", linkId: link.id }];
    if (!templateItemIds.has(link.templateItemId))
      return [{ type: "unlink", linkId: link.id, resourceType: link.resourceType, resourceId: link.resourceId }];
    return [];
  });

const planEnvironments = (
  items: TProjectTemplateV2Environment[],
  state: TProjectApplyState,
  limits: TProjectApplyLimits
) => {
  const operations: TApplyOperation[] = [];
  const problems: string[] = [];
  const links = linksByItem(state);
  const envsById = new Map(state.environments.map((env) => [env.id, env]));
  const matched = new Map<string, string>();

  [...items]
    .sort((a, b) => a.position - b.position)
    .forEach((item) => {
      const link = links.get(item.id);
      const linked = link ? envsById.get(link.resourceId) : undefined;
      const own = state.environments.find((env) => env.slug === item.slug && env.id !== linked?.id);
      const env = linked ?? own;
      if (env?.isDeleted) {
        problems.push(
          `Environment "${item.slug}" was deleted in this project and is waiting to be removed. Restore it or delete it permanently, then apply again.`
        );
        return;
      }
      if (!env) {
        operations.push({ type: "create-environment", templateItemId: item.id, name: item.name, slug: item.slug });
        return;
      }
      matched.set(item.id, env.id);
      if (!linked || env.name !== item.name)
        operations.push({
          type: "update-environment",
          environmentId: env.id,
          name: item.name,
          adopt: !linked,
          templateItemId: item.id
        });
    });

  // Template environments come first, in template order. The project's own follow in their order, and soft-deleted
  // rows go last, since the unique position constraint covers them too.
  const matchedIds = new Set(matched.values());
  const ordered = [...items].sort((a, b) => a.position - b.position);
  const own = state.environments
    .filter((env) => !matchedIds.has(env.id) && !env.isDeleted)
    .sort((a, b) => a.position - b.position);
  const deleted = state.environments
    .filter((env) => !matchedIds.has(env.id) && env.isDeleted)
    .sort((a, b) => a.position - b.position);
  const environmentPositions = [
    ...ordered.map((item) =>
      matched.has(item.id) ? { environmentId: matched.get(item.id) } : { templateItemId: item.id }
    ),
    ...own.map((env) => ({ environmentId: env.id })),
    ...deleted.map((env) => ({ environmentId: env.id }))
  ].map((entry, index) => ({ ...entry, position: index + 1 }));

  // Only a plan that adds environments is held to the limit, so a project already past it still gets other changes.
  const activeCount = items.length + own.length;
  const currentCount = state.environments.filter((env) => !env.isDeleted).length;
  if (activeCount > currentCount && limits.exceedsEnvironmentLimit(activeCount))
    problems.push(
      `This project would have ${activeCount} environments, more than the ${limits.environmentLimit} your plan allows. Remove environments from the project or the template, or upgrade your plan.`
    );

  return { operations, problems, environmentPositions };
};

const planRoles = (items: TProjectTemplateV2Role[], state: TProjectApplyState) => {
  const links = linksByItem(state);
  const rolesById = new Map(state.roles.map((role) => [role.id, role]));
  return items.flatMap<TApplyOperation>((item) => {
    const permissions = packRules(item.permissions as Parameters<typeof packRules>[0]);
    const link = links.get(item.id);
    const linked = link ? rolesById.get(link.resourceId) : undefined;
    const role = linked ?? state.roles.find((existing) => existing.slug === item.slug);
    if (!role) return [{ type: "create-role", templateItemId: item.id, name: item.name, slug: item.slug, permissions }];
    const changed = role.name !== item.name || role.slug !== item.slug || !isEqual(role.permissions, permissions);
    if (linked && !changed) return [];
    return [
      {
        type: "update-role",
        roleId: role.id,
        name: item.name,
        slug: item.slug,
        permissions,
        rules: item.permissions,
        adopt: !linked,
        templateItemId: item.id
      }
    ];
  });
};

const planMembers = (
  definition: TProjectTemplateV2Definition,
  state: TProjectApplyState,
  access: TProjectApplyAccess
) => {
  const operations: TApplyOperation[] = [];
  const warnings: string[] = [];
  const links = linksByItem(state);
  const membershipsById = new Map(state.memberships.map((membership) => [membership.id, membership]));
  const findMembership = (actorType: TApplyMemberActorType, actorId: string) =>
    state.memberships.find((membership) => membership.actorType === actorType && membership.actorId === actorId);

  const planMember = (
    templateItemId: string,
    actorType: TApplyMemberActorType,
    actorId: string,
    roles: string[],
    hasAccess: boolean,
    skipped: string
  ) => {
    const link = links.get(templateItemId);
    const linkedMembership = link ? membershipsById.get(link.resourceId) : undefined;
    // A link to someone else's membership is let go rather than reused, so their access never goes to this member.
    const linked =
      linkedMembership?.actorType === actorType && linkedMembership.actorId === actorId ? linkedMembership : undefined;
    if (link && linkedMembership && !linked)
      operations.push({
        type: "unlink",
        linkId: link.id,
        resourceType: link.resourceType,
        resourceId: link.resourceId
      });
    const membership = linked ?? findMembership(actorType, actorId);
    if (!hasAccess) {
      warnings.push(skipped);
      return;
    }
    if (!membership) {
      operations.push({ type: "add-member", templateItemId, actorType, actorId, roles });
      return;
    }
    if (linked && sameRoles(membership.permanentRoles, roles)) return;
    operations.push({
      type: "change-member",
      membershipId: membership.id,
      templateItemId,
      roles,
      temporaryRoles: membership.temporaryRoles,
      adopt: !linked
    });
  };

  definition.users.items.forEach((user) =>
    planMember(
      user.id,
      "user",
      user.userId,
      user.roles,
      access.userIds.has(user.userId),
      "A user in the template is no longer in the organization, so they weren't added."
    )
  );
  definition.groups.items.forEach((group) =>
    planMember(
      group.id,
      "group",
      group.groupId,
      group.roles,
      access.groupIds.has(group.groupId),
      "A group in the template is no longer in the organization, so it wasn't added."
    )
  );
  definition.identities.items.forEach((identity) => {
    if (identity.identityId) {
      planMember(
        identity.id,
        "identity",
        identity.identityId,
        identity.roles,
        access.identityIds.has(identity.identityId),
        "A machine identity in the template no longer exists or has lost access to the organization, so it wasn't added."
      );
      return;
    }
    const name = identity.identityName ?? "";
    const link = links.get(identity.id);
    const linked = link ? state.identities.find((existing) => existing.id === link.resourceId) : undefined;
    const owned = linked ?? state.identities.find((existing) => existing.name === name);
    if (!owned) {
      operations.push({ type: "create-identity", templateItemId: identity.id, name, roles: identity.roles });
      return;
    }
    const membership = findMembership("identity", owned.id);
    const renamed = owned.name !== name;
    if (linked && !renamed && membership && sameRoles(membership.permanentRoles, identity.roles)) return;
    operations.push({
      type: "update-identity",
      identityId: owned.id,
      templateItemId: identity.id,
      name: renamed ? name : null,
      membershipId: membership?.id ?? null,
      roles: identity.roles,
      temporaryRoles: membership?.temporaryRoles ?? [],
      adopt: !linked
    });
  });

  return { operations, warnings };
};

// Refuses a plan that takes the last admin away, since nothing in the project could add one back.
const checkAdminRetained = (state: TProjectApplyState, operations: TApplyOperation[]) => {
  const hadAdmin = state.memberships.some((membership) =>
    membership.permanentRoles.includes(ProjectMembershipRole.Admin)
  );
  if (!hadAdmin) return [];
  const changedRoles = new Map<string, string[]>();
  operations.forEach((operation) => {
    if (operation.type === "change-member") changedRoles.set(operation.membershipId, operation.roles);
    if (operation.type === "update-identity" && operation.membershipId)
      changedRoles.set(operation.membershipId, operation.roles);
  });
  const keepsAdmin =
    state.memberships.some((membership) =>
      (changedRoles.get(membership.id) ?? membership.permanentRoles).includes(ProjectMembershipRole.Admin)
    ) ||
    operations.some(
      (operation) =>
        (operation.type === "add-member" || operation.type === "create-identity") &&
        operation.roles.includes(ProjectMembershipRole.Admin)
    );
  return keepsAdmin ? [] : ["Applying would leave this project without an admin. Give someone admin in the template."];
};

// Compares a template with one project and returns what applying it would change, without touching the database. The
// preview and the apply worker both use it, so the preview shows exactly what apply does.
export const planProjectTemplateApply = ({
  definition,
  withEnvironments,
  state,
  access,
  limits
}: {
  definition: TProjectTemplateV2Definition;
  withEnvironments: boolean;
  state: TProjectApplyState;
  access: TProjectApplyAccess;
  limits: TProjectApplyLimits;
}): TApplyPlan => {
  const environments = withEnvironments
    ? planEnvironments(definition.environments.items, state, limits)
    : { operations: [], problems: [], environmentPositions: [] };
  const roles = planRoles(definition.roles.items, state);
  const members = planMembers(definition, state, access);

  const templateItemIds = new Set(
    [
      ...definition.environments.items,
      ...definition.roles.items,
      ...definition.users.items,
      ...definition.groups.items,
      ...definition.identities.items
    ].map((item) => item.id)
  );
  const existingIds = new Set([
    ...state.environments.map((env) => env.id),
    ...state.roles.map((role) => role.id),
    ...state.memberships.map((membership) => membership.id),
    ...state.identities.map((identity) => identity.id)
  ]);

  const operations = [
    ...resolveStaleLinks(state, templateItemIds, existingIds),
    ...environments.operations,
    ...roles,
    ...members.operations
  ];

  // Only rewrite positions that change, so an otherwise unchanged project needs no write.
  const currentPositions = new Map(state.environments.map((env) => [env.id, env.position]));
  const positionsChange = environments.environmentPositions.some(
    (entry) => !entry.environmentId || currentPositions.get(entry.environmentId) !== entry.position
  );

  return {
    operations,
    environmentPositions: positionsChange ? environments.environmentPositions : [],
    problems: [...environments.problems, ...checkAdminRetained(state, operations)],
    warnings: members.warnings
  };
};

export const summarizeApplyPlan = (plan: TApplyPlan) => {
  const count = (types: TApplyOperation["type"][], adopt?: boolean) =>
    plan.operations.filter(
      (operation) =>
        types.includes(operation.type) && (adopt === undefined || ("adopt" in operation && operation.adopt === adopt))
    ).length;
  return {
    environments: {
      created: count(["create-environment"]),
      updated: count(["update-environment"], false),
      adopted: count(["update-environment"], true),
      reordered: plan.environmentPositions.length > 0
    },
    roles: {
      created: count(["create-role"]),
      updated: count(["update-role"], false),
      adopted: count(["update-role"], true)
    },
    members: {
      added: count(["add-member", "create-identity"]),
      updated: count(["change-member", "update-identity"], false),
      adopted: count(["change-member", "update-identity"], true)
    },
    unlinked: count(["unlink"])
  };
};

export type TApplyPlanSummary = ReturnType<typeof summarizeApplyPlan>;

export const linkOf = (operation: TApplyOperation): TLink | null => {
  switch (operation.type) {
    case "update-environment":
      return operation.adopt
        ? {
            resourceType: ProjectTemplateV2ResourceType.Environment,
            resourceId: operation.environmentId,
            templateItemId: operation.templateItemId
          }
        : null;
    case "update-role":
      return operation.adopt
        ? {
            resourceType: ProjectTemplateV2ResourceType.Role,
            resourceId: operation.roleId,
            templateItemId: operation.templateItemId
          }
        : null;
    case "change-member":
      return operation.adopt
        ? {
            resourceType: ProjectTemplateV2ResourceType.Membership,
            resourceId: operation.membershipId,
            templateItemId: operation.templateItemId
          }
        : null;
    case "update-identity":
      return operation.adopt
        ? {
            resourceType: ProjectTemplateV2ResourceType.Identity,
            resourceId: operation.identityId,
            templateItemId: operation.templateItemId
          }
        : null;
    default:
      return null;
  }
};
