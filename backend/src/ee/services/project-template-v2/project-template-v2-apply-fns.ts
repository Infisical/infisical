import { packRules } from "@casl/ability/extra";
import isEqual from "lodash.isequal";

import {
  ProjectTemplateV2ResourceType,
  TProjectTemplateV2Definition,
  TProjectTemplateV2Environment,
  TProjectTemplateV2Role
} from "./project-template-v2-types";

export enum ProjectTemplateV2ApplyAction {
  Create = "create",
  Update = "update",
  // The project already had its own resource for the item: the template takes it over and it becomes read-only.
  Manage = "manage",
  // The item was removed from the template: the project keeps the resource, which becomes editable again.
  Unlink = "unlink"
}

export type TProjectTemplateV2ApplySection = "environments" | "roles" | "users" | "groups" | "identities";

export type TProjectTemplateV2ApplyMember = {
  id: string;
  section: "users" | "groups" | "identities";
  actorId: string;
  name: string;
  roles: string[];
  // False once the user or identity has left the org or the group is no longer in it: the project is left as it is.
  reachable: boolean;
};

export type TProjectTemplateV2ApplyTemplate = {
  environments: TProjectTemplateV2Environment[];
  roles: TProjectTemplateV2Role[];
  members: TProjectTemplateV2ApplyMember[];
  // Machine identities the template creates in each project.
  createdIdentities: { id: string; name: string; roles: string[] }[];
};

type TAssignedRole = { slug: string; isTemporary: boolean };

export type TProjectTemplateV2ApplyState = {
  links: { id: string; resourceType: string; resourceId: string; templateItemId: string }[];
  environments: { id: string; name: string; slug: string; position: number; isPendingDeletion: boolean }[];
  roles: { id: string; name: string; slug: string; permissions: unknown }[];
  memberships: {
    id: string;
    section: TProjectTemplateV2ApplyMember["section"];
    actorId: string;
    name: string | null;
    roles: TAssignedRole[];
  }[];
  // The project's own machine identities, with their membership in the project.
  identities: { id: string; name: string; membershipId: string | null; roles: TAssignedRole[] }[];
};

export type TProjectTemplateV2ApplyOperation = {
  action: ProjectTemplateV2ApplyAction;
  section: TProjectTemplateV2ApplySection;
  resourceType: ProjectTemplateV2ResourceType;
  templateItemId: string;
  // The project's resource; null for one apply creates.
  resourceId: string | null;
  name: string;
  // Environments only: where the environment goes in the project's order.
  position?: number;
};

export type TProjectTemplateV2ApplyPlan =
  | { ok: true; operations: TProjectTemplateV2ApplyOperation[]; staleLinkIds: string[] }
  | { ok: false; reason: string };

export type TProjectTemplateV2MemberLookup = {
  reachable: (member: Pick<TProjectTemplateV2ApplyMember, "id" | "section" | "actorId">) => boolean;
  nameOf: (itemId: string) => string | null | undefined;
};

export const toProjectTemplateV2ApplyTemplate = (
  definition: TProjectTemplateV2Definition,
  { reachable, nameOf }: TProjectTemplateV2MemberLookup
): TProjectTemplateV2ApplyTemplate => {
  const member = (
    section: TProjectTemplateV2ApplyMember["section"],
    { id, roles }: { id: string; roles: string[] },
    actorId: string
  ): TProjectTemplateV2ApplyMember => ({
    id,
    section,
    actorId,
    name: nameOf(id) ?? actorId,
    roles,
    reachable: reachable({ id, section, actorId })
  });

  return {
    environments: definition.environments.items,
    roles: definition.roles.items,
    members: [
      ...definition.users.items.map((user) => member("users", user, user.userId)),
      ...definition.groups.items.map((group) => member("groups", group, group.groupId)),
      ...definition.identities.items.flatMap((identity) =>
        identity.identityId ? [member("identities", identity, identity.identityId)] : []
      )
    ],
    createdIdentities: definition.identities.items.flatMap((identity) =>
      !identity.identityId && identity.identityName
        ? [{ id: identity.id, name: identity.identityName, roles: identity.roles }]
        : []
    )
  };
};

// Temporary roles count as a difference: the template gives permanent ones.
const holdsExactly = (assigned: TAssignedRole[], roles: string[]) =>
  !assigned.some((role) => role.isTemporary) &&
  isEqual([...new Set(assigned.map((role) => role.slug))].sort(), [...new Set(roles)].sort());

const RESOURCE_NOUN = { environments: "environment", roles: "role" };

// The plan's caps on what one project holds, null for no cap.
export type TProjectTemplateV2ApplyLimits = {
  environments: number | null;
  customRoles: number | null;
  groups: number | null;
};

// What applying the template changes in one project. Reads nothing: the caller loads the project's state, so the
// preview and the apply plan the same way. A template item is matched to the project's resource through its link,
// then by slug or member for one the project already has on its own.
export const planProjectTemplateV2Apply = ({
  template,
  project,
  limits
}: {
  template: TProjectTemplateV2ApplyTemplate;
  project: TProjectTemplateV2ApplyState;
  limits: TProjectTemplateV2ApplyLimits;
}): TProjectTemplateV2ApplyPlan => {
  const operations: TProjectTemplateV2ApplyOperation[] = [];
  const problems: string[] = [];

  const existing = new Set([
    ...project.environments.map((env) => `${ProjectTemplateV2ResourceType.Environment}:${env.id}`),
    ...project.roles.map((role) => `${ProjectTemplateV2ResourceType.Role}:${role.id}`),
    ...project.memberships.map((membership) => `${ProjectTemplateV2ResourceType.Membership}:${membership.id}`),
    ...project.identities.map((identity) => `${ProjectTemplateV2ResourceType.Identity}:${identity.id}`)
  ]);
  // A link whose resource is gone (a member removed with its org access) is dropped, and its item planned afresh.
  const staleLinkIds = project.links
    .filter((link) => !existing.has(`${link.resourceType}:${link.resourceId}`))
    .map((link) => link.id);
  const links = project.links.filter((link) => !staleLinkIds.includes(link.id));
  const linkByItemId = new Map(links.map((link) => [link.templateItemId, link]));
  const linkedResourceIds = new Set(links.map((link) => link.resourceId));

  const add = (
    action: ProjectTemplateV2ApplyAction,
    section: TProjectTemplateV2ApplySection,
    resourceType: ProjectTemplateV2ResourceType,
    templateItemId: string,
    resourceId: string | null,
    name: string,
    position?: number
  ) => operations.push({ action, section, resourceType, templateItemId, resourceId, name, position });

  // Environments and roles are matched by slug. A slug another resource of the project holds can't be taken.
  const planSlugged = <
    TItem extends { id: string; name: string; slug: string },
    TResource extends { id: string; name: string; slug: string; isPendingDeletion?: boolean }
  >(
    section: "environments" | "roles",
    resourceType: ProjectTemplateV2ResourceType,
    items: TItem[],
    resources: TResource[],
    differs: (item: TItem, resource: TResource) => boolean
  ) => {
    const noun = RESOURCE_NOUN[section];
    items.forEach((item) => {
      const link = linkByItemId.get(item.id);
      const linkedResource = link && resources.find((resource) => resource.id === link.resourceId);
      const sameSlugResource = resources.find(
        (resource) => resource.slug === item.slug && resource.id !== linkedResource?.id
      );

      if (sameSlugResource?.isPendingDeletion) {
        problems.push(
          `The ${noun} slug "${item.slug}" is held by an environment pending deletion. Permanently delete it, then apply the template again.`
        );
        return;
      }
      // A same-slug resource can only be adopted by an item that has no resource yet, and only if no other item
      // manages it.
      if (sameSlugResource && (linkedResource || linkedResourceIds.has(sameSlugResource.id))) {
        problems.push(`The project already has another ${noun} with the slug "${item.slug}".`);
        return;
      }

      if (linkedResource) {
        if (differs(item, linkedResource))
          add(ProjectTemplateV2ApplyAction.Update, section, resourceType, item.id, linkedResource.id, item.name);
      } else if (sameSlugResource) {
        add(ProjectTemplateV2ApplyAction.Manage, section, resourceType, item.id, sameSlugResource.id, item.name);
      } else {
        add(ProjectTemplateV2ApplyAction.Create, section, resourceType, item.id, null, item.name);
      }
    });
  };

  planSlugged(
    "environments",
    ProjectTemplateV2ResourceType.Environment,
    template.environments,
    project.environments,
    (item, env) => item.name !== env.name || item.slug !== env.slug
  );
  planSlugged(
    "roles",
    ProjectTemplateV2ResourceType.Role,
    template.roles,
    project.roles,
    (item, role) =>
      item.name !== role.name ||
      item.slug !== role.slug ||
      !isEqual(packRules(item.permissions as Parameters<typeof packRules>[0]), role.permissions)
  );

  // The template's environments are reordered among the positions they hold in the project, so the project's own
  // environments stay where they are. New ones first take the next positions at the end.
  if (!problems.length) {
    let lastPosition = Math.max(0, ...project.environments.map((env) => env.position));
    const placed = template.environments.map((item) => {
      const operation = operations.find((op) => op.section === "environments" && op.templateItemId === item.id);
      const resourceId = operation ? operation.resourceId : linkByItemId.get(item.id)?.resourceId;
      const resource = project.environments.find((env) => env.id === resourceId);
      if (resource) return { item, operation, resource, position: resource.position };
      lastPosition += 1;
      return { item, operation, resource, position: lastPosition };
    });
    const positions = placed.map((entry) => entry.position).sort((a, b) => a - b);
    const inTemplateOrder = [...placed].sort((a, b) => a.item.position - b.item.position);
    for (const [index, entry] of inTemplateOrder.entries()) {
      const position = positions[index];
      if (entry.operation) entry.operation.position = position;
      else if (entry.resource && entry.resource.position !== position)
        add(
          ProjectTemplateV2ApplyAction.Update,
          "environments",
          ProjectTemplateV2ResourceType.Environment,
          entry.item.id,
          entry.resource.id,
          entry.item.name,
          position
        );
    }
  }

  // Only what the apply adds counts against a cap, so a project already over one after a downgrade still takes an
  // apply that adds nothing.
  const assertWithinLimit = (noun: string, current: number, created: number, max: number | null) => {
    if (max !== null && created && current + created > max)
      problems.push(`The project would have ${current + created} ${noun}, more than the ${max} your plan allows.`);
  };
  const createdIn = (section: TProjectTemplateV2ApplySection) =>
    operations.filter((op) => op.section === section && op.action === ProjectTemplateV2ApplyAction.Create).length;
  assertWithinLimit(
    "environments",
    project.environments.filter((env) => !env.isPendingDeletion).length,
    createdIn("environments"),
    limits.environments
  );
  assertWithinLimit("custom roles", project.roles.length, createdIn("roles"), limits.customRoles);

  template.members.forEach((member) => {
    if (!member.reachable) return;
    const link = linkByItemId.get(member.id);
    const linked = link && project.memberships.find((membership) => membership.id === link.resourceId);
    if (linked) {
      if (!holdsExactly(linked.roles, member.roles))
        add(
          ProjectTemplateV2ApplyAction.Update,
          member.section,
          ProjectTemplateV2ResourceType.Membership,
          member.id,
          linked.id,
          member.name
        );
      return;
    }
    const own = project.memberships.find(
      (membership) => membership.section === member.section && membership.actorId === member.actorId
    );
    add(
      own ? ProjectTemplateV2ApplyAction.Manage : ProjectTemplateV2ApplyAction.Create,
      member.section,
      ProjectTemplateV2ResourceType.Membership,
      member.id,
      own?.id ?? null,
      member.name
    );
  });

  assertWithinLimit(
    "groups",
    project.memberships.filter((membership) => membership.section === "groups").length,
    createdIn("groups"),
    limits.groups
  );

  template.createdIdentities.forEach((item) => {
    const link = linkByItemId.get(item.id);
    const linked = link && project.identities.find((identity) => identity.id === link.resourceId);
    if (!linked) {
      add(
        ProjectTemplateV2ApplyAction.Create,
        "identities",
        ProjectTemplateV2ResourceType.Identity,
        item.id,
        null,
        item.name
      );
    } else if (linked.name !== item.name || !linked.membershipId || !holdsExactly(linked.roles, item.roles)) {
      add(
        ProjectTemplateV2ApplyAction.Update,
        "identities",
        ProjectTemplateV2ResourceType.Identity,
        item.id,
        linked.id,
        item.name
      );
    }
  });

  const itemIds = new Set([
    ...template.environments.map((item) => item.id),
    ...template.roles.map((item) => item.id),
    ...template.members.map((item) => item.id),
    ...template.createdIdentities.map((item) => item.id)
  ]);
  const sectionOf = (link: (typeof links)[number]): TProjectTemplateV2ApplySection => {
    if (link.resourceType === ProjectTemplateV2ResourceType.Environment) return "environments";
    if (link.resourceType === ProjectTemplateV2ResourceType.Role) return "roles";
    if (link.resourceType === ProjectTemplateV2ResourceType.Identity) return "identities";
    return project.memberships.find((membership) => membership.id === link.resourceId)?.section ?? "users";
  };
  const nameOf = (link: (typeof links)[number]) =>
    [...project.environments, ...project.roles, ...project.identities].find(
      (resource) => resource.id === link.resourceId
    )?.name ??
    project.memberships.find((membership) => membership.id === link.resourceId)?.name ??
    link.resourceId;
  links
    .filter((link) => !itemIds.has(link.templateItemId))
    .forEach((link) =>
      add(
        ProjectTemplateV2ApplyAction.Unlink,
        sectionOf(link),
        link.resourceType as ProjectTemplateV2ResourceType,
        link.templateItemId,
        link.resourceId,
        nameOf(link)
      )
    );

  if (problems.length) return { ok: false, reason: problems.join(" ") };
  return { ok: true, operations, staleLinkIds };
};
