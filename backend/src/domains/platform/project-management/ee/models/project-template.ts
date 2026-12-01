import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { ProjectMembershipRole, ProjectType, TProjectTemplates } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { getPredefinedProjectRoles } from "@app/domains/platform/projects/ce/module";
import { unpackPermissions } from "@app/lib/casl/permission-schemas";
import { isValidHandleBarTemplate } from "@app/lib/template/validate-handlebars";
import { containsLogUnsafeCharacters, LOG_UNSAFE_TEXT_MESSAGE } from "@app/lib/validator/log-safe-text";

export enum InfisicalProjectTemplate {
  Default = "default"
}

export const isInfisicalProjectTemplate = (template: string) =>
  Object.values(InfisicalProjectTemplate).includes(template as InfisicalProjectTemplate);

export const PROJECT_TEMPLATE_DEFAULT_ENVIRONMENTS = [
  { name: "Development", slug: "dev", position: 1 },
  { name: "Staging", slug: "staging", position: 2 },
  { name: "Production", slug: "prod", position: 3 }
];

export type TProjectTemplateEnvironment = { name: string; slug: string; position: number };
export type TProjectTemplateRoleInput = { slug: string; name: string; permissions: unknown[] };
export type TProjectTemplateUserInput = { username: string; roles: string[] };
export type TProjectTemplateGroupInput = { groupSlug: string; roles: string[] };
export type TProjectTemplateIdentityInput = { identityId: string; roles: string[] };
export type TProjectTemplateProjectManagedIdentity = { name: string; roles: string[] };

// Members as stored: who they are and the template role slugs they get in each project made from it.
export type TProjectTemplateMembers = {
  users: { membershipId: string; username: string; roles: string[] }[];
  groups: { groupId: string; groupSlug: string; roles: string[] }[];
  identities: { identityId: string; identityName: string; roles: string[] }[];
};

type TPackedRole = { slug: string; name: string; permissions: unknown[] };

export type TProjectTemplateRecord = TProjectTemplates;

// The view every endpoint returns: the type's built-in roles first, then the template's own, unpacked.
export type TProjectTemplateView = Omit<TProjectTemplates, "roles" | "environments" | "projectManagedIdentities"> & {
  environments: TProjectTemplateEnvironment[] | null;
  roles: { name: string; slug: string; permissions: ReturnType<typeof unpackPermissions> }[];
  users: { username: string; roles: string[] }[] | null;
  groups: { groupSlug: string; roles: string[] }[] | null;
  identities: { identityId: string; identityName: string; roles: string[] }[] | null;
  projectManagedIdentities: TProjectTemplateProjectManagedIdentity[] | null;
};

const builtInRoles = (type: ProjectType) =>
  getPredefinedProjectRoles({ projectId: "project-template", projectType: type }).map(
    ({ name, slug, permissions }) => ({
      name,
      slug,
      permissions: permissions as ReturnType<typeof unpackPermissions>
    })
  );

// Template roles become project custom roles rendered by the same permission templating, so they get the same
// check role creation does: only escaped {{identity.*}} expressions.
const assertSafeRoleTemplates = (roles: TProjectTemplateRoleInput[]) => {
  roles.forEach((role) => {
    const isSafe = isValidHandleBarTemplate(JSON.stringify(role.permissions || []), {
      allowedExpressions: (val) => val.includes("identity."),
      allowedHelpers: ["stripPrefix", "trimSuffix"],
      rejectUnescaped: true
    });
    if (!isSafe) throw new RuleViolationError({ message: "Template sanitization failed: Project Template Role" });
  });
};

// A name already on the template stays, so a template saved before these rules can still be edited.
const assertProjectManagedIdentityNames = (
  identities: TProjectTemplateProjectManagedIdentity[],
  existingNames: string[] = []
) => {
  const names = identities.map((identity) => identity.name.toLowerCase());
  if (new Set(names).size !== names.length) {
    throw new RuleViolationError({ message: "Project-managed identity names must be unique within the template" });
  }
  const existing = new Set(existingNames);
  identities.forEach(({ name }) => {
    if (existing.has(name)) return;
    if (name.length > 255) {
      throw new RuleViolationError({ message: `Project-managed identity name "${name.slice(0, 32)}..." is too long` });
    }
    if (containsLogUnsafeCharacters(name)) {
      throw new RuleViolationError({ message: `Project-managed identity name: ${LOG_UNSAFE_TEXT_MESSAGE}` });
    }
  });
};

const assertMemberRoles = (
  members: { label: string; roles: string[] }[],
  kind: "User" | "Group" | "Identity",
  templateRoles: { slug: string }[]
) => {
  const available = new Set<string>([...Object.values(ProjectMembershipRole), ...templateRoles.map((r) => r.slug)]);
  members.forEach((member) => {
    member.roles.forEach((roleSlug) => {
      if (!available.has(roleSlug)) {
        throw new RuleViolationError({
          message: `${kind} "${member.label}" references invalid role slug "${roleSlug}". Role must be a predefined role or defined in the template roles.`
        });
      }
    });
  });
};

const plural = (count: number, singular: string, pluralForm: string) =>
  `${count} ${count === 1 ? singular : pluralForm}`;

export type TProjectTemplateEnvironmentLimit = { exceeds: (count: number) => boolean; limit: number | null };

export class ProjectTemplate {
  private constructor(
    private readonly idValue: string,
    private readonly orgIdValue: string,
    private nameValue: string,
    private descriptionValue: string | null,
    private readonly typeValue: ProjectType,
    private rolesValue: TPackedRole[],
    private environmentsValue: TProjectTemplateEnvironment[] | null,
    private projectManagedIdentitiesValue: TProjectTemplateProjectManagedIdentity[] | null,
    private readonly createdAtValue: Date,
    private updatedAtValue: Date
  ) {}

  // The rules on what a template holds, checked before anything is looked up, in the order callers have always seen.
  static assertValidContent(
    {
      type,
      roles,
      environments,
      action
    }: {
      type: ProjectType;
      roles?: TProjectTemplateRoleInput[];
      environments?: TProjectTemplateEnvironment[] | null;
      action: "create" | "update";
    },
    environmentLimit: TProjectTemplateEnvironmentLimit
  ): void {
    if (roles) assertSafeRoleTemplates(roles);
    if (action === "create") {
      if (type === ProjectType.CertificateManager) {
        throw new RuleViolationError({ message: "Certificate Manager project templates are not supported" });
      }
      if (type === ProjectType.AgentVault) {
        throw new RuleViolationError({ message: "Agent Vault project templates are not supported" });
      }
    }
    if (environments && type !== ProjectType.SecretManager) {
      throw new RuleViolationError({
        message: "Cannot configure environments for non-SecretManager project templates"
      });
    }
    if (action === "update" && type === ProjectType.SecretManager && environments === null) {
      throw new RuleViolationError({ message: "Environments cannot be removed for SecretManager project templates" });
    }
    if (environments && environmentLimit.exceeds(environments.length)) {
      throw new RuleViolationError({
        message: `Failed to ${action} project template due to environment count exceeding your current limit of ${environmentLimit.limit}. Contact Infisical to increase limit.`
      });
    }
  }

  static assertMemberRoles = assertMemberRoles;

  static assertProjectManagedIdentityNames = assertProjectManagedIdentityNames;

  static create(
    {
      orgId,
      name,
      description,
      type,
      roles,
      environments,
      projectManagedIdentities
    }: {
      orgId: string;
      name: string;
      description?: string;
      type: ProjectType;
      roles: TProjectTemplateRoleInput[];
      environments?: TProjectTemplateEnvironment[] | null;
      projectManagedIdentities?: TProjectTemplateProjectManagedIdentity[] | null;
    },
    now: Date = new Date()
  ): ProjectTemplate {
    const templateEnvironments =
      type === ProjectType.SecretManager && environments === undefined
        ? PROJECT_TEMPLATE_DEFAULT_ENVIRONMENTS
        : environments;
    return new ProjectTemplate(
      randomUUID(),
      orgId,
      name,
      description ?? null,
      type,
      ProjectTemplate.pack(roles),
      templateEnvironments ?? null,
      projectManagedIdentities?.length ? structuredClone(projectManagedIdentities) : null,
      now,
      now
    );
  }

  static restore(record: TProjectTemplateRecord): ProjectTemplate {
    return new ProjectTemplate(
      record.id,
      record.orgId,
      record.name,
      record.description ?? null,
      record.type as ProjectType,
      structuredClone((record.roles as TPackedRole[]) ?? []),
      record.environments ? structuredClone(record.environments as TProjectTemplateEnvironment[]) : null,
      record.projectManagedIdentities
        ? structuredClone(record.projectManagedIdentities as TProjectTemplateProjectManagedIdentity[])
        : null,
      record.createdAt,
      record.updatedAt
    );
  }

  private static pack(roles: TProjectTemplateRoleInput[]): TPackedRole[] {
    return roles.map((role) => ({
      ...role,
      permissions: packRules(role.permissions as Parameters<typeof packRules>[0])
    }));
  }

  get id(): string {
    return this.idValue;
  }

  get orgId(): string {
    return this.orgIdValue;
  }

  get name(): string {
    return this.nameValue;
  }

  get type(): ProjectType {
    return this.typeValue;
  }

  // As stored, with permissions packed: what a project made from the template copies.
  get packedRoles(): TPackedRole[] {
    return structuredClone(this.rolesValue);
  }

  get projectManagedIdentities(): TProjectTemplateProjectManagedIdentity[] {
    return this.projectManagedIdentitiesValue ? structuredClone(this.projectManagedIdentitiesValue) : [];
  }

  // A role the template drops can't still be given to a member: the members would reference a role that's gone.
  assertRemovableRoles(newRoles: TProjectTemplateRoleInput[], members: TProjectTemplateMembers): void {
    const kept = new Set(newRoles.map((role) => role.slug));
    const removed = this.rolesValue.filter((role) => !kept.has(role.slug)).map((role) => role.slug);
    for (const roleSlug of removed) {
      const users = members.users.filter((u) => u.roles.includes(roleSlug)).length;
      const groups = members.groups.filter((g) => g.roles.includes(roleSlug)).length;
      const identities =
        members.identities.filter((i) => i.roles.includes(roleSlug)).length +
        this.projectManagedIdentities.filter((i) => i.roles.includes(roleSlug)).length;
      const usage: string[] = [];
      if (users > 0) usage.push(plural(users, "user", "users"));
      if (groups > 0) usage.push(plural(groups, "group", "groups"));
      if (identities > 0) usage.push(plural(identities, "identity", "identities"));
      if (usage.length) {
        throw new RuleViolationError({
          message: `Cannot remove role "${roleSlug}" because it is assigned to ${usage.join(", ")}`
        });
      }
    }
  }

  // False when the update changes nothing on the template row itself, only its members.
  change(
    changes: {
      name?: string;
      description?: string;
      roles?: TProjectTemplateRoleInput[];
      environments?: TProjectTemplateEnvironment[] | null;
      projectManagedIdentities?: TProjectTemplateProjectManagedIdentity[] | null;
    },
    now: Date = new Date()
  ): boolean {
    const { name, description, roles, environments, projectManagedIdentities } = changes;
    if (!Object.values(changes).some((value) => value !== undefined)) return false;
    if (name !== undefined) this.nameValue = name;
    if (description !== undefined) this.descriptionValue = description;
    if (roles) this.rolesValue = ProjectTemplate.pack(roles);
    if (environments) this.environmentsValue = structuredClone(environments);
    if (projectManagedIdentities !== undefined) {
      this.projectManagedIdentitiesValue = projectManagedIdentities ? structuredClone(projectManagedIdentities) : null;
    }
    this.updatedAtValue = now;
    return true;
  }

  toView(members: TProjectTemplateMembers): TProjectTemplateView {
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      name: this.nameValue,
      description: this.descriptionValue,
      type: this.typeValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue,
      environments: this.environmentsValue ? structuredClone(this.environmentsValue) : null,
      roles: [
        ...builtInRoles(this.typeValue),
        ...this.rolesValue.map((role) => ({ ...role, permissions: unpackPermissions(role.permissions) }))
      ],
      users: members.users.map(({ username, roles: userRoles }) => ({ username, roles: userRoles })),
      groups: members.groups.map(({ groupSlug, roles: groupRoles }) => ({ groupSlug, roles: groupRoles })),
      identities: members.identities.map(({ identityId, identityName, roles: identityRoles }) => ({
        identityId,
        identityName,
        roles: identityRoles
      })),
      projectManagedIdentities: this.projectManagedIdentitiesValue
        ? structuredClone(this.projectManagedIdentitiesValue)
        : null
    };
  }

  toJSON(): TProjectTemplateRecord {
    return {
      id: this.idValue,
      orgId: this.orgIdValue,
      name: this.nameValue,
      description: this.descriptionValue,
      type: this.typeValue,
      roles: structuredClone(this.rolesValue),
      environments: this.environmentsValue ? structuredClone(this.environmentsValue) : null,
      projectManagedIdentities: this.projectManagedIdentitiesValue
        ? structuredClone(this.projectManagedIdentitiesValue)
        : null,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    } as TProjectTemplateRecord;
  }

  // Infisical's built-in template for a type, which isn't stored.
  static defaultView(orgId: string, type: ProjectType): TProjectTemplateView {
    return {
      id: "b11b49a9-09a9-4443-916a-4246f9ff2c69",
      type,
      name: InfisicalProjectTemplate.Default,
      createdAt: new Date(),
      updatedAt: new Date(),
      description: `Infisical's ${type} default project template`,
      environments: type === ProjectType.SecretManager ? PROJECT_TEMPLATE_DEFAULT_ENVIRONMENTS : null,
      roles: builtInRoles(type),
      users: null,
      groups: null,
      identities: null,
      projectManagedIdentities: null,
      orgId
    };
  }
}
