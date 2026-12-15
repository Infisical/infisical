import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { packRules } from "@casl/ability/extra";

import { ProjectMembershipRole } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { unpackPermissions } from "@app/lib/casl/permission-schemas";
import { isValidHandleBarTemplate } from "@app/lib/template/validate-handlebars";
import { containsLogUnsafeCharacters, LOG_UNSAFE_TEXT_MESSAGE } from "@app/lib/validator/log-safe-text";

export type TTemplateEnvironmentItem = { id: string; name: string; slug: string; position: number };
// Permissions are packed, as the roles table stores them.
export type TTemplateRoleItem = { id: string; name: string; slug: string; permissions: unknown[] };
export type TTemplateUserItem = { id: string; userId: string; roles: string[] };
export type TTemplateGroupItem = { id: string; groupId: string; roles: string[] };
// identityId names an existing organization identity; identityName a project-managed identity apply creates.
export type TTemplateIdentityItem = {
  id: string;
  identityId: string | null;
  identityName: string | null;
  roles: string[];
};

export type TTemplateSection<TItem> = { allowProjectItems: boolean; items: TItem[] };

export type TProjectTemplateDefinitionRecord = {
  environments: TTemplateSection<TTemplateEnvironmentItem>;
  roles: TTemplateSection<TTemplateRoleItem>;
  users: TTemplateSection<TTemplateUserItem>;
  groups: TTemplateSection<TTemplateGroupItem>;
  identities: TTemplateSection<TTemplateIdentityItem>;
};

type TDraftItem<TItem> = Omit<TItem, "id"> & { id?: string };
type TDraftSection<TItem> = { allowProjectItems: boolean; items: TDraftItem<TItem>[] };

// A definition as the caller sent it: members already resolved to ids, role permissions unpacked, and an item without
// an id is new.
export type TProjectTemplateDefinitionDraft = {
  environments: TDraftSection<TTemplateEnvironmentItem>;
  roles: TDraftSection<TTemplateRoleItem>;
  users: TDraftSection<TTemplateUserItem>;
  groups: TDraftSection<TTemplateGroupItem>;
  identities: TDraftSection<TTemplateIdentityItem>;
};

type TSectionKey = keyof TProjectTemplateDefinitionRecord;

const SECTION_LABELS: Record<TSectionKey, string> = {
  environments: "environments",
  roles: "roles",
  users: "users",
  groups: "groups",
  identities: "identities"
};

const BUILT_IN_ROLE_SLUGS = new Set<string>(Object.values(ProjectMembershipRole));

const RESERVED_ROLE_NAMES = new Set(["custom", "admin", "viewer", "member", "no access"]);

const MAX_PROJECT_MANAGED_IDENTITY_NAME_LENGTH = 255;

const duplicates = (values: string[]) => [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];

const quoteList = (values: string[]) => values.map((value) => `"${value}"`).join(", ");

// Template roles become project custom roles, so same check as role creation: only escaped {{identity.*}}.
const isSafeRoleTemplate = (permissions: unknown[]) =>
  isValidHandleBarTemplate(JSON.stringify(permissions || []), {
    allowedExpressions: (val) => val.includes("identity."),
    allowedHelpers: ["stripPrefix", "trimSuffix"],
    rejectUnescaped: true
  });

const pack = (permissions: unknown[]) => packRules(permissions as Parameters<typeof packRules>[0]) as unknown[];

const emptySection = <TItem>(): TTemplateSection<TItem> => ({ allowProjectItems: true, items: [] });

export class ProjectTemplateDefinition {
  private constructor(private readonly record: TProjectTemplateDefinitionRecord) {}

  static empty(): ProjectTemplateDefinition {
    return new ProjectTemplateDefinition({
      environments: emptySection(),
      roles: emptySection(),
      users: emptySection(),
      groups: emptySection(),
      identities: emptySection()
    });
  }

  // Checks the whole draft and refuses it with every problem at once. Items keep the id they had on `previous`, new
  // items get one, and an id `previous` doesn't hold is refused.
  static fromDraft(
    draft: TProjectTemplateDefinitionDraft,
    previous: ProjectTemplateDefinition = ProjectTemplateDefinition.empty()
  ): ProjectTemplateDefinition {
    const problems: string[] = [];
    const before = previous.record;

    const assignIds = <TItem extends { id: string }>(key: TSectionKey, items: TDraftItem<TItem>[]): TItem[] => {
      const known = new Set((before[key].items as { id: string }[]).map((item) => item.id));
      const sentIds = items.map((item) => item.id).filter((id): id is string => Boolean(id));
      const unknown = sentIds.filter((id) => !known.has(id));
      if (unknown.length) {
        problems.push(
          `The ${SECTION_LABELS[key]} item IDs ${quoteList(unknown)} do not belong to this template. Leave the ID out to add a new item.`
        );
      }
      const repeated = duplicates(sentIds);
      if (repeated.length) {
        problems.push(`The ${SECTION_LABELS[key]} item IDs ${quoteList(repeated)} appear more than once.`);
      }
      return items.map((item) => ({ ...item, id: item.id ?? randomUUID() }) as TItem);
    };

    const environments = assignIds<TTemplateEnvironmentItem>("environments", draft.environments.items);
    const roles = assignIds<TTemplateRoleItem>("roles", draft.roles.items);
    const users = assignIds<TTemplateUserItem>("users", draft.users.items);
    const groups = assignIds<TTemplateGroupItem>("groups", draft.groups.items);
    const identities = assignIds<TTemplateIdentityItem>("identities", draft.identities.items);

    const repeatedEnvSlugs = duplicates(environments.map((env) => env.slug));
    if (repeatedEnvSlugs.length) problems.push(`Environment slugs must be unique: ${quoteList(repeatedEnvSlugs)}.`);
    const repeatedEnvNames = duplicates(environments.map((env) => env.name));
    if (repeatedEnvNames.length) problems.push(`Environment names must be unique: ${quoteList(repeatedEnvNames)}.`);
    const positions = environments.map((env) => env.position);
    if (
      positions.some((position) => position < 1 || position > environments.length) ||
      new Set(positions).size !== positions.length
    ) {
      problems.push("Environment positions must be sequential, starting from 1.");
    }

    const repeatedRoleSlugs = duplicates(roles.map((role) => role.slug));
    if (repeatedRoleSlugs.length) problems.push(`Role slugs must be unique: ${quoteList(repeatedRoleSlugs)}.`);
    const repeatedRoleNames = duplicates(roles.map((role) => role.name));
    if (repeatedRoleNames.length) problems.push(`Role names must be unique: ${quoteList(repeatedRoleNames)}.`);
    roles.forEach((role) => {
      if (BUILT_IN_ROLE_SLUGS.has(role.slug)) problems.push(`Role slug "${role.slug}" is reserved.`);
      if (RESERVED_ROLE_NAMES.has(role.name.toLowerCase())) problems.push(`Role name "${role.name}" is reserved.`);
      if (!isSafeRoleTemplate(role.permissions)) {
        problems.push(`Role "${role.slug}" has permissions with an unsupported template expression.`);
      }
    });

    const repeatedUsers = duplicates(users.map((user) => user.userId));
    if (repeatedUsers.length) problems.push("Each user can appear in the template only once.");
    const repeatedGroups = duplicates(groups.map((group) => group.groupId));
    if (repeatedGroups.length) problems.push("Each group can appear in the template only once.");
    const repeatedIdentities = duplicates(
      identities.map((identity) => identity.identityId).filter((id): id is string => Boolean(id))
    );
    if (repeatedIdentities.length) problems.push("Each machine identity can appear in the template only once.");
    const repeatedIdentityNames = duplicates(
      identities.map((identity) => identity.identityName?.toLowerCase()).filter((name): name is string => Boolean(name))
    );
    if (repeatedIdentityNames.length) {
      problems.push(`Project-managed identity names must be unique: ${quoteList(repeatedIdentityNames)}.`);
    }
    identities.forEach((identity) => {
      if (Boolean(identity.identityId) === Boolean(identity.identityName)) {
        problems.push(`Machine identity item "${identity.id}" needs exactly one of identityId or identityName.`);
        return;
      }
      if (identity.identityName) {
        if (identity.identityName.length > MAX_PROJECT_MANAGED_IDENTITY_NAME_LENGTH) {
          problems.push(`Project-managed identity name "${identity.identityName.slice(0, 32)}..." is too long.`);
        }
        if (containsLogUnsafeCharacters(identity.identityName)) {
          problems.push(`Project-managed identity name: ${LOG_UNSAFE_TEXT_MESSAGE}`);
        }
      }
    });

    // A member item keeps pointing at the same user, group or identity, so apply can follow it across saves.
    const previousById = <TItem extends { id: string }>(key: TSectionKey) =>
      new Map((before[key].items as unknown as TItem[]).map((item) => [item.id, item]));
    const previousUsers = previousById<TTemplateUserItem>("users");
    users.forEach((user) => {
      const old = previousUsers.get(user.id);
      if (old && old.userId !== user.userId) {
        problems.push(`User item "${user.id}" can't change which user it adds. Remove it and add a new item instead.`);
      }
    });
    const previousGroups = previousById<TTemplateGroupItem>("groups");
    groups.forEach((group) => {
      const old = previousGroups.get(group.id);
      if (old && old.groupId !== group.groupId) {
        problems.push(
          `Group item "${group.id}" can't change which group it adds. Remove it and add a new item instead.`
        );
      }
    });
    const previousIdentities = previousById<TTemplateIdentityItem>("identities");
    identities.forEach((identity) => {
      const old = previousIdentities.get(identity.id);
      if (old && (old.identityId !== identity.identityId || old.identityName !== identity.identityName)) {
        problems.push(
          `Machine identity item "${identity.id}" can't change which identity it adds. Remove it and add a new item instead.`
        );
      }
    });

    const availableRoles = new Set([...BUILT_IN_ROLE_SLUGS, ...roles.map((role) => role.slug)]);
    const memberRoles = [
      ...users.map((user) => ({ kind: "User", id: user.id, roles: user.roles })),
      ...groups.map((group) => ({ kind: "Group", id: group.id, roles: group.roles })),
      ...identities.map((identity) => ({ kind: "Machine identity", id: identity.id, roles: identity.roles }))
    ];
    memberRoles.forEach((member) => {
      const missing = member.roles.filter((slug) => !availableRoles.has(slug));
      if (missing.length) {
        problems.push(
          `${member.kind} item "${member.id}" holds roles that are neither built in nor in the template: ${quoteList(missing)}.`
        );
      }
    });

    const heldRoles = new Set(memberRoles.flatMap((member) => member.roles));
    const previousRoles = previousById<TTemplateRoleItem>("roles");
    roles.forEach((role) => {
      const old = previousRoles.get(role.id);
      if (old && old.slug !== role.slug && heldRoles.has(role.slug)) {
        problems.push(
          `Role "${old.slug}" can't change its slug to "${role.slug}" while members hold it. Remove it from those members first.`
        );
      }
    });

    if (problems.length) {
      throw new RuleViolationError({
        message: `The project template is invalid: ${problems.join(" ")}`,
        details: { problems }
      });
    }

    return new ProjectTemplateDefinition({
      environments: { allowProjectItems: draft.environments.allowProjectItems, items: environments },
      roles: {
        allowProjectItems: draft.roles.allowProjectItems,
        items: roles.map((role) => ({ ...role, permissions: pack(role.permissions) }))
      },
      users: { allowProjectItems: draft.users.allowProjectItems, items: users },
      groups: { allowProjectItems: draft.groups.allowProjectItems, items: groups },
      identities: { allowProjectItems: draft.identities.allowProjectItems, items: identities }
    });
  }

  static restore(record: TProjectTemplateDefinitionRecord): ProjectTemplateDefinition {
    return new ProjectTemplateDefinition(structuredClone(record));
  }

  get environmentCount(): number {
    return this.record.environments.items.length;
  }

  get userIds(): string[] {
    return this.record.users.items.map((user) => user.userId);
  }

  get groupIds(): string[] {
    return this.record.groups.items.map((group) => group.groupId);
  }

  get identityIds(): string[] {
    return this.record.identities.items
      .map((identity) => identity.identityId)
      .filter((id): id is string => Boolean(id));
  }

  // Key order doesn't count: jsonb reorders keys on the way back.
  equals(other: ProjectTemplateDefinition): boolean {
    return isDeepStrictEqual(this.record, other.record);
  }

  // Role permissions unpacked, for responses.
  toUnpacked() {
    const record = structuredClone(this.record);
    return {
      ...record,
      roles: {
        ...record.roles,
        items: record.roles.items.map((role) => ({
          ...role,
          permissions: unpackPermissions(role.permissions)
        }))
      }
    };
  }

  toJSON(): TProjectTemplateDefinitionRecord {
    return structuredClone(this.record);
  }
}
