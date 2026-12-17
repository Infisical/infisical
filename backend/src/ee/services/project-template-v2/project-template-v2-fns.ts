import { randomUUID } from "node:crypto";

import { ProjectMembershipRole } from "@app/db/schemas";
import { isValidHandleBarTemplate } from "@app/lib/template/validate-handlebars";

import {
  TProjectTemplateV2Definition,
  TProjectTemplateV2Input,
  TProjectTemplateV2Section
} from "./project-template-v2-types";

const MAX_DEFINITION_SIZE_IN_BYTES = 512 * 1024;

const RESERVED_ROLE_NAMES = ["custom", "admin", "viewer", "member", "no access"];

export const EMPTY_PROJECT_TEMPLATE_V2: TProjectTemplateV2Input = {
  environments: { strict: false, items: [] },
  accessControl: {
    roles: { strict: false, items: [] },
    users: { strict: false, items: [] },
    groups: { strict: false, items: [] },
    identities: { strict: false, items: [] }
  }
};

export const DEFAULT_PROJECT_TEMPLATE_V2_ENVIRONMENTS: TProjectTemplateV2Input["environments"] = {
  strict: false,
  items: [
    { name: "Development", slug: "dev", position: 1 },
    { name: "Staging", slug: "staging", position: 2 },
    { name: "Production", slug: "prod", position: 3 }
  ]
};

type TResolveProjectTemplateV2Args = {
  template: TProjectTemplateV2Input;
  // The stored definition on update; undefined on create.
  previous?: TProjectTemplateV2Definition;
  allowsEnvironments: boolean;
  builtInRoleSlugs: string[];
  // Org members whose username matches a sent one ignoring case. Two accounts can differ only in case.
  orgUsers: { userId: string; username: string }[];
  // Every group in the org with that slug: a native group and one linked in from the root can share a slug.
  orgGroupIdsBySlug: Map<string, string[]>;
  orgIdentityIds: Set<string>;
  generateId?: () => string;
};

type TTemplateAccessControl = TProjectTemplateV2Input["accessControl"];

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

// Items keep the id they were sent with and new items get one. An id that isn't in the same section of the stored
// definition is refused, because items are never matched by slug.
const assignItemIds = <T extends { id?: string }>(
  label: string,
  section: TProjectTemplateV2Section<T>,
  previousSection: TProjectTemplateV2Section<{ id: string }> | undefined,
  generateId: () => string
) => {
  const previousIds = new Set(previousSection?.items.map((item) => item.id) ?? []);
  const sentIds = section.items.flatMap((item) => (item.id ? [item.id] : []));
  const problems = [
    ...findDuplicates(sentIds).map((id) => `${label} ID "${id}" appears more than once.`),
    ...sentIds.filter((id) => !previousIds.has(id)).map((id) => `${label} ID "${id}" does not belong to this template.`)
  ];
  return { items: section.items.map((item) => ({ ...item, id: item.id ?? generateId() })), problems };
};

// An item ID stands for one member in linked projects. A saved item that now names someone else gets a new ID, so
// applying it doesn't move the previous member's project access to the new one.
const reissueIdsOnActorChange = <T extends { id: string }>(
  items: T[],
  previousItems: T[] | undefined,
  actorOf: (item: T) => string,
  generateId: () => string
) => {
  const previousActorsById = new Map(previousItems?.map((item) => [item.id, actorOf(item)]) ?? []);
  return items.map((item) => {
    const previousActor = previousActorsById.get(item.id);
    return previousActor !== undefined && previousActor !== actorOf(item) ? { ...item, id: generateId() } : item;
  });
};

// Nothing enforces strict sections until applying templates to linked projects ships, so refuse it rather than store a
// setting that does nothing.
const checkStrictSections = ({ environments, accessControl }: TProjectTemplateV2Input) => {
  const strict = Object.entries({ environments, ...accessControl })
    .filter(([, section]) => section.strict)
    .map(([label]) => label);
  return strict.length ? [`Strict mode isn't available yet. Set "strict" to false on ${strict.join(", ")}.`] : [];
};

const checkEnvironments = (environments: TProjectTemplateV2Input["environments"], allowsEnvironments: boolean) => {
  const problems: string[] = [];
  if (!allowsEnvironments && environments.items.length)
    problems.push("Environments can only be set on Secrets Management project templates.");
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
  )
    problems.push("Environment positions must be sequential, starting from 1.");
  return problems;
};

const checkRoles = (roles: TTemplateAccessControl["roles"], builtInRoleSlugs: string[]) => {
  const problems: string[] = [];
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
  return problems;
};

const checkMemberRoles = (memberLabel: string, memberRoles: string[], assignableRoleSlugs: Set<string>) => [
  ...memberRoles
    .filter((slug) => !assignableRoleSlugs.has(slug))
    .map((slug) => `${memberLabel} has role "${slug}", which is neither a built-in role nor a role in this template.`),
  ...findDuplicates(memberRoles).map((slug) => `${memberLabel} has role "${slug}" more than once.`)
];

// An existing item keeps its saved user; otherwise an exact username wins, and a case-only match must be unique.
const userIdResolver = (
  orgUsers: TResolveProjectTemplateV2Args["orgUsers"],
  previous?: TProjectTemplateV2Definition
) => {
  const previousUserIdsByItemId = new Map(previous?.users.items.map((user) => [user.id, user.userId]) ?? []);
  return ({ id, username }: { id?: string; username: string }) => {
    const candidates = orgUsers.filter((user) => user.username.toLowerCase() === username.toLowerCase());
    const savedUserId = id ? previousUserIdsByItemId.get(id) : undefined;
    if (savedUserId && candidates.some((user) => user.userId === savedUserId)) return savedUserId;
    const exact = candidates.find((user) => user.username === username);
    if (exact) return exact.userId;
    return candidates.length === 1 ? candidates[0].userId : undefined;
  };
};

const checkUsers = (
  users: TTemplateAccessControl["users"],
  orgUsers: TResolveProjectTemplateV2Args["orgUsers"],
  resolveUserId: ReturnType<typeof userIdResolver>,
  assignableRoleSlugs: Set<string>
) => {
  const problems: string[] = [];
  users.items.forEach((user) => {
    const hasCandidate = orgUsers.some((member) => member.username.toLowerCase() === user.username.toLowerCase());
    if (!hasCandidate) problems.push(`User "${user.username}" is not a member of this organization.`);
    else if (!resolveUserId(user))
      problems.push(
        `More than one member of this organization has the username "${user.username}" in different case. Send the exact username.`
      );
    problems.push(...checkMemberRoles(`User "${user.username}"`, user.roles, assignableRoleSlugs));
  });
  findDuplicates(users.items.flatMap((user) => resolveUserId(user) ?? [])).forEach((userId) =>
    problems.push(
      `User "${users.items.find((user) => resolveUserId(user) === userId)?.username}" is listed more than once.`
    )
  );
  return problems;
};

// An existing item keeps its saved group while that group still has the slug, so a shared slug never swaps it.
const groupIdResolver = (orgGroupIdsBySlug: Map<string, string[]>, previous?: TProjectTemplateV2Definition) => {
  const previousGroupIdsByItemId = new Map(previous?.groups.items.map((group) => [group.id, group.groupId]) ?? []);
  return ({ id, slug }: { id?: string; slug: string }) => {
    const candidates = orgGroupIdsBySlug.get(slug) ?? [];
    const savedGroupId = id ? previousGroupIdsByItemId.get(id) : undefined;
    if (savedGroupId && candidates.includes(savedGroupId)) return savedGroupId;
    return candidates.length === 1 ? candidates[0] : undefined;
  };
};

const checkGroups = (
  groups: TTemplateAccessControl["groups"],
  orgGroupIdsBySlug: Map<string, string[]>,
  resolveGroupId: ReturnType<typeof groupIdResolver>,
  assignableRoleSlugs: Set<string>
) => {
  const problems = findDuplicates(groups.items.map((group) => group.slug)).map(
    (slug) => `Group "${slug}" is listed more than once.`
  );
  groups.items.forEach((group) => {
    if (!orgGroupIdsBySlug.get(group.slug)?.length)
      problems.push(`Group "${group.slug}" does not exist in this organization.`);
    else if (!resolveGroupId(group))
      problems.push(
        `More than one group in this organization has the slug "${group.slug}", so it can't be added by slug. Rename one of them first.`
      );
    problems.push(...checkMemberRoles(`Group "${group.slug}"`, group.roles, assignableRoleSlugs));
  });
  return problems;
};

const checkIdentities = (
  identities: TTemplateAccessControl["identities"],
  orgIdentityIds: Set<string>,
  assignableRoleSlugs: Set<string>
) => {
  const problems = [
    ...findDuplicates(identities.items.flatMap((identity) => identity.identityId ?? [])).map(
      (identityId) => `Machine identity "${identityId}" is listed more than once.`
    ),
    ...findDuplicates(
      identities.items.flatMap((identity) =>
        !identity.identityId && identity.identityName ? [identity.identityName.toLowerCase()] : []
      )
    ).map((name) => `New machine identity name "${name}" is used more than once.`)
  ];
  identities.items.forEach((identity) => {
    if (identity.identityId) {
      if (!orgIdentityIds.has(identity.identityId))
        problems.push(`Machine identity "${identity.identityId}" does not exist in this organization.`);
      problems.push(
        ...checkMemberRoles(`Machine identity "${identity.identityId}"`, identity.roles, assignableRoleSlugs)
      );
    } else if (identity.identityName) {
      problems.push(
        ...checkMemberRoles(`Machine identity "${identity.identityName}"`, identity.roles, assignableRoleSlugs)
      );
    } else {
      problems.push("Each machine identity needs either an identityId or an identityName.");
    }
  });
  return problems;
};

// A role's slug can't change while anyone holds it. Members in the stored template count too, so moving them to the new
// slug in the same request doesn't get around it.
const checkRoleSlugRenames = (
  roleItems: { id: string; slug: string }[],
  accessControl: TTemplateAccessControl,
  previous?: TProjectTemplateV2Definition
) => {
  const memberRoles = (members: { roles: string[] }[]) => members.flatMap((member) => member.roles);
  const heldRoleSlugs = new Set([
    ...memberRoles([...accessControl.users.items, ...accessControl.groups.items, ...accessControl.identities.items]),
    ...memberRoles([
      ...(previous?.users.items ?? []),
      ...(previous?.groups.items ?? []),
      ...(previous?.identities.items ?? [])
    ])
  ]);
  const previousRoleSlugsById = new Map(previous?.roles.items.map((role) => [role.id, role.slug]) ?? []);
  return roleItems.flatMap((role) => {
    const previousSlug = previousRoleSlugsById.get(role.id);
    return previousSlug && previousSlug !== role.slug && heldRoleSlugs.has(previousSlug)
      ? [
          `Role "${previousSlug}" can't change its slug to "${role.slug}" while users, groups or machine identities hold it.`
        ]
      : [];
  });
};

type TSectionContext = {
  previous?: TProjectTemplateV2Definition;
  generateId: () => string;
  assignableRoleSlugs: Set<string>;
};

const resolveEnvironments = (
  environments: TProjectTemplateV2Input["environments"],
  allowsEnvironments: boolean,
  { previous, generateId }: TSectionContext
) => {
  const { items, problems } = assignItemIds("Environment", environments, previous?.environments, generateId);
  // Secret references, integrations and syncs name an environment by its slug, so a saved one keeps it.
  const previousSlugsById = new Map(previous?.environments.items.map((env) => [env.id, env.slug]) ?? []);
  environments.items.forEach((env) => {
    const previousSlug = env.id ? previousSlugsById.get(env.id) : undefined;
    if (previousSlug && previousSlug !== env.slug)
      problems.push(`Environment "${previousSlug}" can't change its slug once saved.`);
  });
  return {
    section: {
      strict: environments.strict,
      items: items.map(({ id, name, slug, position }) => ({ id, name, slug, position }))
    },
    problems: [...checkEnvironments(environments, allowsEnvironments), ...problems]
  };
};

const resolveRoles = (
  roles: TTemplateAccessControl["roles"],
  builtInRoleSlugs: string[],
  { previous, generateId }: TSectionContext
) => {
  const { items, problems } = assignItemIds("Role", roles, previous?.roles, generateId);
  return {
    section: {
      strict: roles.strict,
      items: items.map(({ id, name, slug, permissions }) => ({ id, name, slug, permissions }))
    },
    problems: [...checkRoles(roles, builtInRoleSlugs), ...problems]
  };
};

const resolveUsers = (
  users: TTemplateAccessControl["users"],
  orgUsers: TResolveProjectTemplateV2Args["orgUsers"],
  { previous, generateId, assignableRoleSlugs }: TSectionContext
) => {
  const resolveUserId = userIdResolver(orgUsers, previous);
  const { items, problems } = assignItemIds("User", users, previous?.users, generateId);
  return {
    section: {
      strict: users.strict,
      items: reissueIdsOnActorChange(
        items.map(({ id, username, roles }) => ({ id, userId: resolveUserId({ id, username }) ?? "", roles })),
        previous?.users.items,
        (user) => user.userId,
        generateId
      )
    },
    problems: [...checkUsers(users, orgUsers, resolveUserId, assignableRoleSlugs), ...problems]
  };
};

const resolveGroups = (
  groups: TTemplateAccessControl["groups"],
  orgGroupIdsBySlug: Map<string, string[]>,
  { previous, generateId, assignableRoleSlugs }: TSectionContext
) => {
  const resolveGroupId = groupIdResolver(orgGroupIdsBySlug, previous);
  const { items, problems } = assignItemIds("Group", groups, previous?.groups, generateId);
  return {
    section: {
      strict: groups.strict,
      items: reissueIdsOnActorChange(
        items.map(({ id, slug, roles }) => ({ id, groupId: resolveGroupId({ id, slug }) ?? "", roles })),
        previous?.groups.items,
        (group) => group.groupId,
        generateId
      )
    },
    problems: [...checkGroups(groups, orgGroupIdsBySlug, resolveGroupId, assignableRoleSlugs), ...problems]
  };
};

const resolveIdentities = (
  identities: TTemplateAccessControl["identities"],
  orgIdentityIds: Set<string>,
  { previous, generateId, assignableRoleSlugs }: TSectionContext
) => {
  const { items, problems } = assignItemIds("Machine identity", identities, previous?.identities, generateId);
  return {
    section: {
      strict: identities.strict,
      // A project-owned identity keeps its ID when renamed, since the apply renames it in place.
      items: reissueIdsOnActorChange(
        items.map(({ id, identityId, identityName, roles }) => ({
          id,
          identityId: identityId ?? null,
          identityName: identityId ? null : (identityName ?? null),
          roles
        })),
        previous?.identities.items,
        (identity) => identity.identityId ?? "project-owned",
        generateId
      )
    },
    problems: [...checkIdentities(identities, orgIdentityIds, assignableRoleSlugs), ...problems]
  };
};

// Validates the whole template and returns every problem at once, so the editor can show them together.
export const resolveProjectTemplateV2 = ({
  template,
  previous,
  allowsEnvironments,
  builtInRoleSlugs,
  orgUsers,
  orgGroupIdsBySlug,
  orgIdentityIds,
  generateId = randomUUID
}: TResolveProjectTemplateV2Args): { problems: string[]; definition: TProjectTemplateV2Definition } => {
  const { environments, accessControl } = template;
  const context: TSectionContext = {
    previous,
    generateId,
    assignableRoleSlugs: new Set([...builtInRoleSlugs, ...accessControl.roles.items.map((role) => role.slug)])
  };

  const environmentsResult = resolveEnvironments(environments, allowsEnvironments, context);
  const rolesResult = resolveRoles(accessControl.roles, builtInRoleSlugs, context);
  const usersResult = resolveUsers(accessControl.users, orgUsers, context);
  const groupsResult = resolveGroups(accessControl.groups, orgGroupIdsBySlug, context);
  const identitiesResult = resolveIdentities(accessControl.identities, orgIdentityIds, context);

  const definition: TProjectTemplateV2Definition = {
    environments: environmentsResult.section,
    roles: rolesResult.section,
    users: usersResult.section,
    groups: groupsResult.section,
    identities: identitiesResult.section
  };

  const problems = [
    ...checkStrictSections(template),
    ...[environmentsResult, rolesResult, usersResult, groupsResult, identitiesResult].flatMap(
      (result) => result.problems
    ),
    ...checkRoleSlugRenames(definition.roles.items, accessControl, previous)
  ];
  if (Buffer.byteLength(JSON.stringify(definition)) > MAX_DEFINITION_SIZE_IN_BYTES)
    problems.push("The template is too large. Split it into smaller templates.");

  return { problems, definition };
};
