import { ProjectMembershipRole, ProjectType } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { TRetainRole } from "@app/domains/platform/access-control/ce/module";

export type TProjectCreatePolicy =
  | {
      allowed: true;
      templateRefusal: string | null;
      onePerOrgRefusal: string | null;
      defaultEnvironments: boolean;
    }
  | { allowed: false; refusal: string };

export type TProjectUpdatePolicy =
  | { allowed: true; adminOnlyRefusal: string | null }
  | { allowed: false; refusal: string };

export type TProjectDeletePolicy = { allowed: true } | { allowed: false; refusal: string };

export type TProjectRolePolicy = {
  adminMemberOnly: boolean;
  retainRefusalSubject: string;
};

export type TProjectProductPolicyRecord = {
  label: string;
  create: TProjectCreatePolicy;
  countsTowardPlanLimit: boolean;
  update: TProjectUpdatePolicy;
  delete: TProjectDeletePolicy;
  roles: TProjectRolePolicy;
  temporaryAccessNeedsPlan: boolean;
  gracePeriod: boolean;
};

export type TProjectProductPolicy = TProjectProductPolicyRecord;

const ordinary = (label: string): TProjectProductPolicyRecord => ({
  label,
  create: {
    allowed: true,
    templateRefusal: null,
    onePerOrgRefusal: null,
    defaultEnvironments: true
  },
  countsTowardPlanLimit: false,
  update: { allowed: true, adminOnlyRefusal: null },
  delete: { allowed: true },
  roles: { adminMemberOnly: false, retainRefusalSubject: label },
  temporaryAccessNeedsPlan: false,
  gracePeriod: false
});

// What sets one product's projects apart from the others. Immutable value object per ProjectType so a new product type
// must declare its rules at compile time. Messages are the ones callers have always seen.
export class ProjectProductPolicy {
  private constructor(
    readonly label: string,
    readonly create: TProjectCreatePolicy,
    readonly countsTowardPlanLimit: boolean,
    readonly update: TProjectUpdatePolicy,
    readonly deletePolicy: TProjectDeletePolicy,
    readonly roles: TProjectRolePolicy,
    readonly temporaryAccessNeedsPlan: boolean,
    readonly gracePeriod: boolean
  ) {}

  private static of(record: TProjectProductPolicyRecord): ProjectProductPolicy {
    return new ProjectProductPolicy(
      record.label,
      record.create,
      record.countsTowardPlanLimit,
      record.update,
      record.delete,
      record.roles,
      record.temporaryAccessNeedsPlan,
      record.gracePeriod
    );
  }

  static readonly byType: Readonly<Record<ProjectType, ProjectProductPolicy>> = {
    [ProjectType.SecretManager]: ProjectProductPolicy.of({
      ...ordinary("Secrets Management"),
      countsTowardPlanLimit: true,
      temporaryAccessNeedsPlan: true,
      gracePeriod: true
    }),
    [ProjectType.CertificateManager]: ProjectProductPolicy.of({
      ...ordinary("Certificate Manager"),
      update: { allowed: true, adminOnlyRefusal: "Only admins can update Certificate Manager project settings" },
      roles: { adminMemberOnly: true, retainRefusalSubject: "Certificate Manager" }
    }),
    [ProjectType.KMS]: ProjectProductPolicy.of(ordinary("KMS")),
    [ProjectType.SecretScanning]: ProjectProductPolicy.of({
      ...ordinary("Secret Scanning"),
      create: {
        allowed: true,
        templateRefusal: null,
        onePerOrgRefusal: "Secret Scanning is limited to one project per organization at this time.",
        defaultEnvironments: true
      }
    }),
    [ProjectType.PAM]: ProjectProductPolicy.of({
      ...ordinary("Privileged Access Manager"),
      create: {
        allowed: false,
        refusal:
          "Privileged Access Manager projects cannot be created directly. One is created for your organization automatically."
      },
      update: {
        allowed: false,
        refusal:
          "Privileged Access Manager is managed for your organization and cannot be renamed or reconfigured here."
      },
      delete: { allowed: false, refusal: "Privileged Access Manager projects cannot be deleted." },
      roles: { adminMemberOnly: true, retainRefusalSubject: "Privileged Access Manager" }
    }),
    [ProjectType.AgentVault]: ProjectProductPolicy.of({
      ...ordinary("Agent Vault"),
      create: {
        allowed: true,
        templateRefusal: "Agent Vault projects don't use project templates",
        onePerOrgRefusal: null,
        defaultEnvironments: false
      },
      roles: { adminMemberOnly: true, retainRefusalSubject: "This project" }
    })
  };

  // A type not in the enum (an old row) gets none of the products' rules, as before.
  static forType(projectType: string | null | undefined): ProjectProductPolicy {
    return (
      (projectType && ProjectProductPolicy.byType[projectType as ProjectType]) ||
      ProjectProductPolicy.of(ordinary(projectType ?? "Project"))
    );
  }

  get delete(): TProjectDeletePolicy {
    return this.deletePolicy;
  }

  assertCanDelete(): void {
    if (!this.deletePolicy.allowed) throw new RuleViolationError({ message: this.deletePolicy.refusal });
  }

  assertAllowsRoles(roles: { role: string }[]): void {
    if (!this.roles.adminMemberOnly) return;
    if (roles.some((role) => role.role !== ProjectMembershipRole.Admin && role.role !== ProjectMembershipRole.Member)) {
      throw new RuleViolationError({ message: `${this.label} only supports Admin and Member roles.` });
    }
    if (roles.length > 1) {
      throw new RuleViolationError({ message: `${this.label} memberships hold a single role.` });
    }
  }

  retainAdminIn(projectId: string): TRetainRole | undefined {
    if (!this.roles.adminMemberOnly) return undefined;
    return {
      role: ProjectMembershipRole.Admin,
      scope: { scope: "project", projectId },
      refusal: `${this.roles.retainRefusalSubject} must keep at least one admin`
    };
  }
}
