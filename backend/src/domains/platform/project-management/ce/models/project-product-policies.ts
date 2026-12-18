import { randomUUID } from "node:crypto";

import { ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TRetainRole } from "@app/domains/platform/access-control/ce/module";
import { genericProjectRoles, TProjectRule } from "@app/domains/platform/projects/ce/module";

type TGenericRoleSlug = keyof typeof genericProjectRoles;

type TListedRole = { slug: ProjectMembershipRole; name: string; description: string };

type TProjectProductRules = {
  label: string;
  // Set when the product's projects can't be created, updated or deleted through the project routes.
  createRefusal?: string;
  updateRefusal?: string;
  deleteRefusal?: string;
  // Creating a project of this type from a template.
  templateRefusal?: string;
  // Creating a project template of this type.
  templateTypeRefusal?: string;
  templatesCarryEnvironments?: boolean;
  onePerOrgRefusal?: string;
  adminOnlyUpdateRefusal?: string;
  createsDefaultEnvironments?: boolean;
  countsTowardPlanLimit?: boolean;
  countsTowardProjectsPerOrgCap?: boolean;
  temporaryAccessNeedsPlan?: boolean;
  hasDeletionGracePeriod?: boolean;
  hasDefaultMembershipRole?: boolean;
  // Memberships hold one role, admin or member. The subject opens the refusal when the last admin would go.
  adminOrMemberOnly?: { retainRefusalSubject: string };
  listedRoles?: TListedRole[];
  // Set when the product's edition supplies its own rules for the listed roles, through useRoleRules.
  roleRulesOf?: ProjectType;
};

const ADMIN: TListedRole = {
  slug: ProjectMembershipRole.Admin,
  name: "Admin",
  description: "Full administrative access over a project"
};
const MEMBER: TListedRole = {
  slug: ProjectMembershipRole.Member,
  name: "Member",
  description: "Limited read/write role in a project"
};
const VIEWER: TListedRole = {
  slug: ProjectMembershipRole.Viewer,
  name: "Viewer",
  description: "Only read role in a project"
};
const NO_ACCESS: TListedRole = {
  slug: ProjectMembershipRole.NoAccess,
  name: "No Access",
  description: "No access to any resources in the project"
};
const STANDARD_ROLES = [ADMIN, MEMBER, VIEWER, NO_ACCESS];

// One instance per project type: what sets a product's projects apart on the routes every project shares. byType
// is keyed by ProjectType, so a new type won't compile without its rules. Refusal messages are API contract.
export class ProjectProductPolicy {
  private constructor(private readonly rules: TProjectProductRules) {}

  private static readonly roleRules = new Map<ProjectType, Record<string, TProjectRule[]>>();

  // An EE product's role rules can't be imported here, so domains.ts hands them over when it builds the product.
  static useRoleRules(projectType: ProjectType, rules: Record<string, TProjectRule[]>): void {
    ProjectProductPolicy.roleRules.set(projectType, rules);
  }

  static readonly byType: Readonly<Record<ProjectType, ProjectProductPolicy>> = {
    [ProjectType.SecretManager]: new ProjectProductPolicy({
      label: "Secrets Management",
      templatesCarryEnvironments: true,
      countsTowardPlanLimit: true,
      countsTowardProjectsPerOrgCap: true,
      temporaryAccessNeedsPlan: true,
      hasDeletionGracePeriod: true,
      hasDefaultMembershipRole: true
    }),
    [ProjectType.CertificateManager]: new ProjectProductPolicy({
      label: "Certificate Manager",
      templateTypeRefusal: "Certificate Manager project templates are not supported",
      adminOnlyUpdateRefusal: "Only admins can update Certificate Manager project settings",
      adminOrMemberOnly: { retainRefusalSubject: "Certificate Manager" }
    }),
    [ProjectType.KMS]: new ProjectProductPolicy({
      label: "KMS",
      listedRoles: [
        ADMIN,
        MEMBER,
        {
          slug: ProjectMembershipRole.KmsCryptographicOperator,
          name: "Cryptographic Operator",
          description: "Perform cryptographic operations, such as encryption and signing, in a project"
        },
        VIEWER,
        NO_ACCESS
      ]
    }),
    [ProjectType.SecretScanning]: new ProjectProductPolicy({
      label: "Secret Scanning",
      onePerOrgRefusal: "Secret Scanning is limited to one project per organization at this time.",
      listedRoles: [
        { ...ADMIN, description: "Full administrative access over secret scanning" },
        { ...MEMBER, description: "Limited read/write role in secret scanning" },
        { ...VIEWER, description: "Only read role in secret scanning" },
        { ...NO_ACCESS, description: "No access to any resources in secret scanning" }
      ]
    }),
    [ProjectType.PAM]: new ProjectProductPolicy({
      label: "Privileged Access Manager",
      createRefusal:
        "Privileged Access Manager projects cannot be created directly. One is created for your organization automatically.",
      updateRefusal:
        "Privileged Access Manager is managed for your organization and cannot be renamed or reconfigured here.",
      deleteRefusal: "Privileged Access Manager projects cannot be deleted.",
      adminOrMemberOnly: { retainRefusalSubject: "Privileged Access Manager" }
    }),
    [ProjectType.AgentVault]: new ProjectProductPolicy({
      label: "Agent Vault",
      templateRefusal: "Agent Vault projects don't use project templates",
      templateTypeRefusal: "Agent Vault project templates are not supported",
      createsDefaultEnvironments: false,
      adminOrMemberOnly: { retainRefusalSubject: "This project" },
      // Every non-admin slug resolves to member rules there, so Viewer and No Access would promise less than
      // they grant.
      listedRoles: [
        { ...ADMIN, description: "Full administrative access over this project" },
        { ...MEMBER, description: "Create sessions over the access bundles they're granted" }
      ]
    }),
    [ProjectType.IacManagement]: new ProjectProductPolicy({
      label: "Infrastructure Management",
      templateRefusal: "Infrastructure Management projects don't use project templates",
      templateTypeRefusal: "Infrastructure Management project templates are not supported",
      createsDefaultEnvironments: false,
      roleRulesOf: ProjectType.IacManagement,
      listedRoles: [
        {
          ...ADMIN,
          description:
            "Full access: settings, access control, environment variables, raw state, state import and force-unlock"
        },
        {
          slug: ProjectMembershipRole.IacOperator,
          name: "Operator",
          description: "Start runs, confirm applies, edit Terraform variables and lock the project"
        },
        {
          slug: ProjectMembershipRole.IacPlanner,
          name: "Planner",
          description: "Start plans and read their results, without applying"
        },
        {
          ...VIEWER,
          description: "Read runs, variables and state summaries"
        }
      ]
    })
  };

  // An unknown type (an old row) gets no product rules.
  static forType(projectType: string | null | undefined): ProjectProductPolicy {
    return (
      (projectType && ProjectProductPolicy.byType[projectType as ProjectType]) ||
      new ProjectProductPolicy({ label: projectType ?? "Project" })
    );
  }

  get label(): string {
    return this.rules.label;
  }

  get countsTowardPlanLimit(): boolean {
    return this.rules.countsTowardPlanLimit ?? false;
  }

  get countsTowardProjectsPerOrgCap(): boolean {
    return this.rules.countsTowardProjectsPerOrgCap ?? false;
  }

  get templatesCarryEnvironments(): boolean {
    return this.rules.templatesCarryEnvironments ?? false;
  }

  get supportsTemplates(): boolean {
    return !this.rules.templateTypeRefusal;
  }

  get temporaryAccessNeedsPlan(): boolean {
    return this.rules.temporaryAccessNeedsPlan ?? false;
  }

  get hasDeletionGracePeriod(): boolean {
    return this.rules.hasDeletionGracePeriod ?? false;
  }

  get createsDefaultEnvironments(): boolean {
    return this.rules.createsDefaultEnvironments ?? true;
  }

  // The caller looks for an existing project only when this is set, then hands the answer to assertFirstInOrg.
  get isLimitedToOnePerOrg(): boolean {
    return this.rules.onePerOrgRefusal !== undefined;
  }

  get isAdminOrMemberOnly(): boolean {
    return this.rules.adminOrMemberOnly !== undefined;
  }

  assertCanCreate({ usesTemplate }: { usesTemplate: boolean }): void {
    if (this.rules.createRefusal) throw new RuleViolationError({ message: this.rules.createRefusal });
    if (usesTemplate && this.rules.templateRefusal) {
      throw new RuleViolationError({ message: this.rules.templateRefusal });
    }
  }

  assertSupportsTemplates(): void {
    if (this.rules.templateTypeRefusal) throw new RuleViolationError({ message: this.rules.templateTypeRefusal });
  }

  // null removes a template's environments, undefined leaves them as they are.
  assertTemplateEnvironments({
    environments,
    action
  }: {
    environments: unknown[] | null | undefined;
    action: "create" | "update";
  }): void {
    if (environments && !this.templatesCarryEnvironments) {
      throw new RuleViolationError({
        message: "Cannot configure environments for non-SecretManager project templates"
      });
    }
    if (action === "update" && this.templatesCarryEnvironments && environments === null) {
      throw new RuleViolationError({ message: "Environments cannot be removed for SecretManager project templates" });
    }
  }

  assertFirstInOrg({ orgHasProject }: { orgHasProject: boolean }): void {
    if (orgHasProject && this.rules.onePerOrgRefusal) {
      throw new RuleViolationError({ message: this.rules.onePerOrgRefusal });
    }
  }

  assertCanUpdate(): void {
    if (this.rules.updateRefusal) throw new RuleViolationError({ message: this.rules.updateRefusal });
  }

  assertHasDefaultMembershipRole(): void {
    if (!this.rules.hasDefaultMembershipRole) {
      throw new RuleViolationError({ message: "A default role can only be set on Secrets Management projects." });
    }
  }

  assertUpdatableBy({ isAdmin }: { isAdmin: boolean }): void {
    if (!isAdmin && this.rules.adminOnlyUpdateRefusal) {
      throw new PermissionDeniedError({ message: this.rules.adminOnlyUpdateRefusal });
    }
  }

  assertCanDelete(): void {
    if (this.rules.deleteRefusal) throw new RuleViolationError({ message: this.rules.deleteRefusal });
  }

  assertAllowsRoleSlugs(roles: { role: string }[]): void {
    if (!this.isAdminOrMemberOnly) return;
    if (roles.some((role) => role.role !== ProjectMembershipRole.Admin && role.role !== ProjectMembershipRole.Member)) {
      throw new RuleViolationError({ message: `${this.label} only supports Admin and Member roles.` });
    }
  }

  assertAllowsRoles(roles: { role: string }[]): void {
    this.assertAllowsRoleSlugs(roles);
    if (this.isAdminOrMemberOnly && roles.length > 1) {
      throw new RuleViolationError({ message: `${this.label} memberships hold a single role.` });
    }
  }

  // Any actor holding admin counts, a temporary one until it ends. A project that already has no admin isn't
  // locked: only a change that removes one is refused.
  retainAdminIn(projectId: string): TRetainRole | undefined {
    if (!this.rules.adminOrMemberOnly) return undefined;
    return {
      role: ProjectMembershipRole.Admin,
      scope: { scope: "project", projectId },
      holders: { usersOnly: false, countsUnexpiredTemporary: true },
      enforced: "when-losing-a-holder",
      refusal: `${this.rules.adminOrMemberOnly.retainRefusalSubject} must keep at least one admin`
    };
  }

  // The built-in roles a project of this type lists, in display order. Ids are placeholders, new on every call.
  builtInRoles(projectId: string) {
    const now = new Date();
    const { roleRulesOf } = this.rules;
    const rulesOf = (slug: ProjectMembershipRole): TProjectRule[] =>
      roleRulesOf
        ? (ProjectProductPolicy.roleRules.get(roleRulesOf)?.[slug] ?? [])
        : genericProjectRoles[slug as TGenericRoleSlug];
    return (this.rules.listedRoles ?? STANDARD_ROLES).map(({ slug, name, description }) => ({
      id: randomUUID(),
      projectId,
      name,
      slug,
      permissions: rulesOf(slug),
      description,
      createdAt: now,
      updatedAt: now
    }));
  }
}
