import { randomUUID } from "node:crypto";

import { ProjectMembershipRole } from "@app/db/schemas";
import { isValidHandleBarTemplate } from "@app/lib/template/validate-handlebars";

import {
  TProjectTemplateV2Definition,
  TProjectTemplateV2DocumentInput,
  TProjectTemplateV2Section
} from "./project-template-v2-types";

const MAX_DEFINITION_SIZE_IN_BYTES = 512 * 1024;

const RESERVED_ROLE_NAMES = ["custom", "admin", "viewer", "member", "no access"];

export const EMPTY_PROJECT_TEMPLATE_V2_DOCUMENT: TProjectTemplateV2DocumentInput = {
  environments: { strict: false, items: [] },
  accessControl: {
    roles: { strict: false, items: [] },
    users: { strict: false, items: [] },
    groups: { strict: false, items: [] },
    identities: { strict: false, items: [] }
  }
};

export const DEFAULT_PROJECT_TEMPLATE_V2_ENVIRONMENTS: TProjectTemplateV2DocumentInput["environments"] = {
  strict: false,
  items: [
    { name: "Development", slug: "dev", position: 1 },
    { name: "Staging", slug: "staging", position: 2 },
    { name: "Production", slug: "prod", position: 3 }
  ]
};

type TResolveProjectTemplateV2DocumentArgs = {
  document: TProjectTemplateV2DocumentInput;
  // The stored definition on update; undefined on create.
  previous?: TProjectTemplateV2Definition;
  allowsEnvironments: boolean;
  builtInRoleSlugs: string[];
  // Keyed by lower-cased username.
  // Org members whose username matches a sent one ignoring case. Two accounts can differ only in case.
  orgUsers: { userId: string; username: string }[];
  // Every group in the org with that slug: a native group and one linked in from the root can share a slug.
  orgGroupIdsBySlug: Map<string, string[]>;
  orgIdentityIds: Set<string>;
  generateId?: () => string;
};

const findDuplicates = (values: string[]) => {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  values.forEach((value) => {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  });
  return [...duplicates];
};

const isSafeRolePermissionTemplate = (permissions: unknown[]) => {
  try {
    return isValidHandleBarTemplate(JSON.stringify(permissions), {
      allowedExpressions: (val) => val.includes("identity."),
      allowedHelpers: ["stripPrefix", "trimSuffix"],
      rejectUnescaped: true
    });
  } catch {
    return false;
  }
};

// Validates the whole document and returns every problem at once, so the editor can show them together. Items keep
// the id they were sent with and new items get one; an id that isn't in the same section of the stored definition is
// refused, because items are never matched by slug.
export const resolveProjectTemplateV2Document = ({
  document,
  previous,
  allowsEnvironments,
  builtInRoleSlugs,
  orgUsers,
  orgGroupIdsBySlug,
  orgIdentityIds,
  generateId = randomUUID
}: TResolveProjectTemplateV2DocumentArgs): { problems: string[]; definition: TProjectTemplateV2Definition } => {
  const problems: string[] = [];
  const { environments } = document;
  const { roles, users, groups, identities } = document.accessControl;

  const assignIds = <T extends { id?: string }>(
    label: string,
    section: TProjectTemplateV2Section<T>,
    previousSection?: TProjectTemplateV2Section<{ id: string }>
  ) => {
    const previousIds = new Set(previousSection?.items.map((item) => item.id) ?? []);
    const sentIds = section.items.flatMap((item) => (item.id ? [item.id] : []));

    findDuplicates(sentIds).forEach((id) => problems.push(`${label} ID "${id}" appears more than once.`));
    sentIds
      .filter((id) => !previousIds.has(id))
      .forEach((id) => problems.push(`${label} ID "${id}" does not belong to this template.`));

    return section.items.map((item) => ({ ...item, id: item.id ?? generateId() }));
  };

  const strictSections = [
    { label: "environments", section: environments },
    { label: "roles", section: roles },
    { label: "users", section: users },
    { label: "groups", section: groups },
    { label: "identities", section: identities }
  ].filter(({ section }) => section.strict);
  // Nothing enforces strict sections until applying templates to linked projects ships, so refuse it rather than store
  // a setting that does nothing.
  if (strictSections.length) {
    problems.push(
      `Strict mode isn't available yet. Set "strict" to false on ${strictSections.map(({ label }) => label).join(", ")}.`
    );
  }
  if (!allowsEnvironments && environments.items.length) {
    problems.push("Environments can only be set on Secrets Management project templates.");
  }
  findDuplicates(environments.items.map((env) => env.slug)).forEach((slug) =>
    problems.push(`Environment slug "${slug}" is used more than once.`)
  );
  findDuplicates(environments.items.map((env) => env.name)).forEach((name) =>
    problems.push(`Environment name "${name}" is used more than once.`)
  );
  const positions = environments.items.map((env) => env.position);
  if (
    positions.some((position) => position < 1 || position > positions.length) ||
    new Set(positions).size !== positions.length
  ) {
    problems.push("Environment positions must be sequential, starting from 1.");
  }

  const reservedRoleSlugs = new Set<string>([...builtInRoleSlugs, ...Object.values(ProjectMembershipRole)]);
  findDuplicates(roles.items.map((role) => role.slug)).forEach((slug) =>
    problems.push(`Role slug "${slug}" is used more than once.`)
  );
  findDuplicates(roles.items.map((role) => role.name)).forEach((name) =>
    problems.push(`Role name "${name}" is used more than once.`)
  );
  roles.items.forEach((role) => {
    if (reservedRoleSlugs.has(role.slug)) problems.push(`Role slug "${role.slug}" is reserved for a built-in role.`);
    if (RESERVED_ROLE_NAMES.includes(role.name.toLowerCase()))
      problems.push(`Role name "${role.name}" is reserved for a built-in role.`);
    if (!isSafeRolePermissionTemplate(role.permissions))
      problems.push(
        `Role "${role.slug}" has permission conditions with an unsupported template expression. Only escaped {{identity.*}} expressions are allowed.`
      );
  });

  const assignableRoleSlugs = new Set([...builtInRoleSlugs, ...roles.items.map((role) => role.slug)]);
  const heldRoleSlugs = new Set<string>();
  const checkMemberRoles = (memberLabel: string, memberRoles: string[]) => {
    memberRoles.forEach((slug) => {
      heldRoleSlugs.add(slug);
      if (!assignableRoleSlugs.has(slug))
        problems.push(
          `${memberLabel} has role "${slug}", which is neither a built-in role nor a role in this template.`
        );
    });
    findDuplicates(memberRoles).forEach((slug) => problems.push(`${memberLabel} has role "${slug}" more than once.`));
  };

  // An existing item keeps its saved user; otherwise an exact username wins, and a case-only match must be unique.
  const previousUserIdsByItemId = new Map(previous?.users.items.map((user) => [user.id, user.userId]) ?? []);
  const resolveUserId = ({ id, username }: { id?: string; username: string }) => {
    const candidates = orgUsers.filter((user) => user.username.toLowerCase() === username.toLowerCase());
    const savedUserId = id ? previousUserIdsByItemId.get(id) : undefined;
    if (savedUserId && candidates.some((user) => user.userId === savedUserId)) return savedUserId;
    const exact = candidates.find((user) => user.username === username);
    if (exact) return exact.userId;
    return candidates.length === 1 ? candidates[0].userId : undefined;
  };
  users.items.forEach((user) => {
    const hasCandidate = orgUsers.some((member) => member.username.toLowerCase() === user.username.toLowerCase());
    if (!hasCandidate) problems.push(`User "${user.username}" is not a member of this organization.`);
    else if (!resolveUserId(user))
      problems.push(
        `More than one member of this organization has the username "${user.username}" in different case. Send the exact username.`
      );
    checkMemberRoles(`User "${user.username}"`, user.roles);
  });
  findDuplicates(users.items.flatMap((user) => resolveUserId(user) ?? [])).forEach((userId) =>
    problems.push(
      `User "${users.items.find((user) => resolveUserId(user) === userId)?.username}" is listed more than once.`
    )
  );

  findDuplicates(groups.items.map((group) => group.slug)).forEach((slug) =>
    problems.push(`Group "${slug}" is listed more than once.`)
  );
  // An existing item keeps its saved group while that group still has the slug, so a shared slug never swaps it.
  const previousGroupIdsByItemId = new Map(previous?.groups.items.map((group) => [group.id, group.groupId]) ?? []);
  const resolveGroupId = ({ id, slug }: { id?: string; slug: string }) => {
    const candidates = orgGroupIdsBySlug.get(slug) ?? [];
    const savedGroupId = id ? previousGroupIdsByItemId.get(id) : undefined;
    if (savedGroupId && candidates.includes(savedGroupId)) return savedGroupId;
    return candidates.length === 1 ? candidates[0] : undefined;
  };
  groups.items.forEach((group) => {
    const candidates = orgGroupIdsBySlug.get(group.slug) ?? [];
    if (!candidates.length) problems.push(`Group "${group.slug}" does not exist in this organization.`);
    else if (!resolveGroupId(group))
      problems.push(
        `More than one group in this organization has the slug "${group.slug}", so it can't be added by slug. Rename one of them first.`
      );
    checkMemberRoles(`Group "${group.slug}"`, group.roles);
  });

  findDuplicates(identities.items.flatMap((identity) => (identity.identityId ? [identity.identityId] : []))).forEach(
    (identityId) => problems.push(`Machine identity "${identityId}" is listed more than once.`)
  );
  findDuplicates(
    identities.items.flatMap((identity) =>
      !identity.identityId && identity.identityName ? [identity.identityName.toLowerCase()] : []
    )
  ).forEach((name) => problems.push(`New machine identity name "${name}" is used more than once.`));
  identities.items.forEach((identity) => {
    if (identity.identityId) {
      if (!orgIdentityIds.has(identity.identityId))
        problems.push(`Machine identity "${identity.identityId}" does not exist in this organization.`);
      checkMemberRoles(`Machine identity "${identity.identityId}"`, identity.roles);
    } else if (identity.identityName) {
      checkMemberRoles(`Machine identity "${identity.identityName}"`, identity.roles);
    } else {
      problems.push("Each machine identity needs either an identityId or an identityName.");
    }
  });

  const environmentItems = assignIds("Environment", environments, previous?.environments);
  const roleItems = assignIds("Role", roles, previous?.roles);
  const userItems = assignIds("User", users, previous?.users);
  const groupItems = assignIds("Group", groups, previous?.groups);
  const identityItems = assignIds("Machine identity", identities, previous?.identities);

  const previousRoleSlugsById = new Map(previous?.roles.items.map((role) => [role.id, role.slug]) ?? []);
  // Members in the stored template count too, so moving them to the new slug in the same request doesn't get around it.
  const previouslyHeldRoleSlugs = new Set(
    [
      ...(previous?.users.items ?? []),
      ...(previous?.groups.items ?? []),
      ...(previous?.identities.items ?? [])
    ].flatMap((member) => member.roles)
  );
  roleItems.forEach((role) => {
    const previousSlug = previousRoleSlugsById.get(role.id);
    if (
      previousSlug &&
      previousSlug !== role.slug &&
      (heldRoleSlugs.has(previousSlug) || previouslyHeldRoleSlugs.has(previousSlug))
    )
      problems.push(
        `Role "${previousSlug}" can't change its slug to "${role.slug}" while users, groups or machine identities hold it.`
      );
  });

  const definition: TProjectTemplateV2Definition = {
    environments: {
      strict: environments.strict,
      items: environmentItems.map(({ id, name, slug, position }) => ({ id, name, slug, position }))
    },
    roles: {
      strict: roles.strict,
      items: roleItems.map(({ id, name, slug, permissions }) => ({ id, name, slug, permissions }))
    },
    users: {
      strict: users.strict,
      items: userItems.map(({ id, username, roles: userRoles }) => ({
        id,
        userId: resolveUserId({ id, username }) ?? "",
        roles: userRoles
      }))
    },
    groups: {
      strict: groups.strict,
      items: groupItems.map(({ id, slug, roles: groupRoles }) => ({
        id,
        groupId: resolveGroupId({ id, slug }) ?? "",
        roles: groupRoles
      }))
    },
    identities: {
      strict: identities.strict,
      items: identityItems.map(({ id, identityId, identityName, roles: identityRoles }) => ({
        id,
        identityId: identityId ?? null,
        identityName: identityId ? null : (identityName ?? null),
        roles: identityRoles
      }))
    }
  };

  if (Buffer.byteLength(JSON.stringify(definition)) > MAX_DEFINITION_SIZE_IN_BYTES) {
    problems.push("The template is too large. Split it into smaller templates.");
  }

  return { problems, definition };
};
