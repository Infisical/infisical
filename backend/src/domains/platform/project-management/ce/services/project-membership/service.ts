import { AccessScope, ProjectMembershipRole, TProjects } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import {
  Membership,
  TMembershipPlanFlags,
  TMembershipService,
  TRoleInput
} from "@app/domains/platform/access-control/ce/module";
import { PlanFeature, PlanProduct, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionAdminConsoleAction,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionSet,
  TOrgProjectPage,
  TProjectPermissionService,
  TProjectRolePermission,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { ProjectMemberKind, ProjectMemberRules } from "../../models/project-member-rules";
import { ProjectProductPolicy } from "../../models/project-product-policies";
import { TProjectManagementStores } from "../dependencies";
import {
  ProjectMembershipTransaction,
  TProjectMemberAddition,
  TProjectMemberChange,
  TProjectMemberRemoval,
  TProjectMembershipTransaction,
  TProjectScope
} from "./project-membership-transaction";

export type { TProjectMemberAddition, TProjectMemberChange, TProjectMemberRemoval, TProjectMembershipTransaction };

export type TGrantAdminAccessResult = {
  project: Pick<TProjects, "id" | "name" | "orgId">;
  membership: Membership;
  // False when the org admin already had a membership, whose roles were replaced by admin.
  isNewMember: boolean;
};

// A check only the actor's owner can make (a user's org access, an identity's project, a group's org link), run at the
// point legacy ran it so refusals keep their order. It returns the fields the privilege boundary matches against
// (userEmail, identityId, groupName). Whatever it throws reaches the caller unchanged.
type TTargetCheck = () => Promise<Record<string, unknown>>;

type TProjectMemberInput = {
  actor: TActorContext;
  projectId: string;
  kind: ProjectMemberKind;
};

export type TAuthorizeProjectMemberAddInput = TProjectMemberInput & {
  roles: TRoleInput[];
  // Runs after the permission check, before the product's role rules (a user's org access).
  beforeRoleRules?: () => Promise<void>;
  // Runs after the product's role rules. One entry per member being added, with its boundary fields.
  checkTargets: () => Promise<Record<string, unknown>[]>;
};

export type TAuthorizeProjectMemberUpdateInput = TProjectMemberInput & {
  member: Actor;
  roles: TRoleInput[];
  isActive?: boolean;
  checkTarget: TTargetCheck;
};

export type TAuthorizeProjectMemberRemovalInput = TProjectMemberInput & {
  member: Actor;
  checkTarget: TTargetCheck;
};

// Project memberships, managed by Projects for every actor kind.
export type TProjectMembershipService = {
  // Every live project of the org, for an org admin who may not be a member of them.
  listOrgProjects(input: {
    actor: TActorContext;
    search?: string;
    limit?: number;
    offset?: number;
  }): Promise<TOrgProjectPage>;
  // An org admin makes themself the project's admin. Telling the project's other admins is the caller's, after
  // this returns and only when isNewMember is true.
  grantAdminAccessAsOrgAdmin(input: { actor: TActorContext; projectId: string }): Promise<TGrantAdminAccessResult>;
  // The rules every new set of roles must meet, checked before the caller resolves who it is adding: at least one
  // permanent role, complete temporary roles, and temporary access on the plan.
  assertRolesAllowed(input: { projectId: string; kind: ProjectMemberKind; roles: TRoleInput[] }): Promise<void>;
  // Users, identities and groups: the project decides who may change them and what the change may grant; the caller,
  // which still owns the transaction (project keys, Agent Vault values, alert recipients), applies it through within(tx).
  authorizeAdd(input: TAuthorizeProjectMemberAddInput): Promise<TProjectMemberAddition>;
  authorizeUpdate(input: TAuthorizeProjectMemberUpdateInput): Promise<TProjectMemberChange>;
  authorizeRemoval(input: TAuthorizeProjectMemberRemovalInput): Promise<TProjectMemberRemoval>;
  within(tx: TTransaction): TProjectMembershipTransaction;
};

const toBoundsTargets = (rolePermissions: TProjectRolePermission[]) =>
  rolePermissions.map(({ permission, role }) => ({ permission, roleSlug: role?.slug }));

const heldSlugsOf = (membership: Membership | null) =>
  membership
    ? [
        ...new Set(
          ProjectMemberRules.rolesNeedingBounds(
            membership.activeRoles().map((assignment) => ({ role: assignment.effectiveSlug }))
          ).map((role) => role.role)
        )
      ]
    : [];

type TAction = ProjectPermissionSet[0];
type TSubject = Extract<ProjectPermissionSet[1], string>;

export class ProjectMembershipService implements TProjectMembershipService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly membershipService: TMembershipService,
    private readonly projectsService: TProjectsService,
    private readonly transactionRunner: TTransactionRunner<TProjectManagementStores>,
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly licenseService: TLicenseService
  ) {}

  async listOrgProjects({
    actor,
    ...page
  }: {
    actor: TActorContext;
    search?: string;
    limit?: number;
    offset?: number;
  }) {
    await this.assertCanAccessAllProjects(actor);
    return this.projectsService.listOrgProjects(actor.org.id, page);
  }

  async grantAdminAccessAsOrgAdmin({ actor, projectId }: { actor: TActorContext; projectId: string }) {
    await this.assertCanAccessAllProjects(actor);
    const project = await this.projectsService.findProject(projectId);
    if (!project || project.orgId !== actor.org.id) {
      throw new EntityNotFoundError({ message: `Project with ID '${projectId}' not found` });
    }
    const scope = { scope: AccessScope.Project as const, orgId: project.orgId, projectId };
    const self = Actor.user(actor.principal.id);
    const roles = [{ role: ProjectMembershipRole.Admin, isTemporary: false }];

    // Reads in the transaction, so a membership written moments ago (PAM's bootstrap) is seen.
    const { membership, isNewMember } = await this.transactionRunner.run(async ({ tx }) => {
      const memberships = this.membershipService.within(tx);
      await memberships.assertActiveOrgAccess({ scope, actors: [self], rootOrgId: actor.org.rootOrgId });

      const existing = await memberships.findMember(scope, self);
      if (existing) {
        await memberships.changeMembership({ membershipId: existing.id, roles: { roles, customRoleIds: new Map() } });
        return { membership: existing, isNewMember: false };
      }
      const { added } = await memberships.addMembers({ scope, actors: [self], roles, customRoleIds: new Map() });
      return { membership: added[0], isNewMember: true };
    });

    return { project: { id: project.id, name: project.name, orgId: project.orgId }, membership, isNewMember };
  }

  async assertRolesAllowed({
    projectId,
    kind,
    roles
  }: {
    projectId: string;
    kind: ProjectMemberKind;
    roles: TRoleInput[];
  }) {
    Membership.assertValidRoles(ProjectMembershipService.refOf(kind), roles);
    await this.assertTemporaryAccess(projectId, roles);
  }

  async authorizeAdd({
    actor,
    projectId,
    kind,
    roles,
    beforeRoleRules,
    checkTargets
  }: TAuthorizeProjectMemberAddInput): Promise<TProjectMemberAddition> {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
    const rules = ProjectMemberRules.of(kind);
    const subject = rules.subject as TSubject;
    permission.assert({ action: rules.actions.create as TAction, subject });
    await beforeRoleRules?.();

    const project = await this.findProject(projectId);
    ProjectProductPolicy.forType(project.type).assertAllowsRoles(roles);
    const targets = await checkTargets();

    const requested = await this.projectPermissionService.getProjectPermissionByRoles({
      projectId,
      roles: ProjectMemberRules.rolesNeedingBounds(roles).map((role) => role.role)
    });
    for (const { permission: rolePermission, role } of requested) {
      for (const fields of targets) {
        permission.assertBounds({
          actions: [rules.actions.assignRole, rules.actions.grantPrivileges] as TAction[],
          subject,
          fields: { ...fields, assignableRole: role?.slug },
          targets: [{ permission: rolePermission }],
          message: `Failed to create ${rules.membershipNoun} project membership`
        });
      }
    }

    const scope = this.scopeOf(project);
    const customRoleIds = await this.membershipService.resolveRoles({
      scope,
      actor: ProjectMembershipService.refOf(kind),
      roles,
      builtInRoles: ProjectMemberRules.builtInRoles,
      plan: await this.planFlags(project, roles)
    });
    return { scope, rootOrgId: actor.org.rootOrgId, roles, customRoleIds };
  }

  async authorizeUpdate({
    actor,
    projectId,
    kind,
    member,
    roles,
    isActive,
    checkTarget
  }: TAuthorizeProjectMemberUpdateInput): Promise<TProjectMemberChange> {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
    const rules = ProjectMemberRules.of(kind);
    const subject = rules.subject as TSubject;
    permission.assert({ action: rules.actions.edit as TAction, subject, fields: this.subjectFields(member) });

    const project = await this.findProject(projectId);
    ProjectProductPolicy.forType(project.type).assertAllowsRoles(roles);
    const fields = await checkTarget();

    const scope = this.scopeOf(project);
    const current = await this.membershipService.getMember(scope, member);
    const held = await this.projectPermissionService.getProjectPermissionByRoles({
      projectId,
      roles: heldSlugsOf(current),
      ignoreUnresolvedRoles: true
    });
    const actions = [rules.actions.assignRole, rules.actions.grantPrivileges] as TAction[];
    permission.assertBounds({
      actions,
      subject,
      fields,
      targets: toBoundsTargets(held),
      message: `Failed to change the roles of a more privileged ${rules.privilegedNoun}`
    });
    const requested = await this.projectPermissionService.getProjectPermissionByRoles({
      projectId,
      roles: ProjectMemberRules.rolesNeedingBounds(roles).map((role) => role.role)
    });
    for (const { permission: rolePermission, role } of requested) {
      permission.assertBounds({
        actions,
        subject,
        fields: { ...fields, assignableRole: role?.slug },
        targets: [{ permission: rolePermission }],
        message: `Failed to update ${rules.membershipNoun} project membership`
      });
    }

    // The refusal order is part of the API contract: plan, then the role rules, then whether the actor is a member.
    const plan = await this.planFlags(project, roles);
    Membership.assertPlanAllowsRoles(member, roles, ProjectMemberRules.builtInRoles, plan);
    Membership.assertValidRoles(member, roles);
    await this.assertTemporaryAccess(projectId, roles);
    if (!current) throw new RuleViolationError({ message: `${rules.label} doesn't have membership` });

    const customRoleIds = await this.membershipService.resolveRoles({
      scope,
      actor: member,
      roles,
      builtInRoles: ProjectMemberRules.builtInRoles,
      plan
    });
    return {
      membershipId: current.id,
      roles: { roles, customRoleIds },
      isActive,
      retainAdmin: ProjectMemberRules.retainAdminIn(project)
    };
  }

  async authorizeRemoval({
    actor,
    projectId,
    kind,
    member,
    checkTarget
  }: TAuthorizeProjectMemberRemovalInput): Promise<TProjectMemberRemoval> {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId });
    const rules = ProjectMemberRules.of(kind);
    const subject = rules.subject as TSubject;
    permission.assert({ action: rules.actions.delete as TAction, subject, fields: this.subjectFields(member) });
    const fields = await checkTarget();

    const project = await this.findProject(projectId);
    const scope = this.scopeOf(project);
    const current = await this.membershipService.getMember(scope, member);
    const held = await this.projectPermissionService.getProjectPermissionByRoles({
      projectId,
      roles: heldSlugsOf(current),
      ignoreUnresolvedRoles: true
    });
    permission.assertBounds({
      actions: rules.actions.delete as TAction,
      subject,
      fields,
      targets: toBoundsTargets(held),
      message: `Failed to remove a more privileged ${rules.privilegedNoun} from the project`
    });

    if (!current) throw new RuleViolationError({ message: `${rules.label} doesn't have membership` });
    if (member.id === actor.principal.id) {
      throw new RuleViolationError({ message: "You can't delete your own membership" });
    }
    return { scope, membershipId: current.id, retainAdmin: ProjectMemberRules.retainAdminIn(project) };
  }

  within(tx: TTransaction): TProjectMembershipTransaction {
    return new ProjectMembershipTransaction(this.membershipService, this.projectsService, tx);
  }

  private static refOf(kind: ProjectMemberKind): Actor {
    if (kind === ProjectMemberKind.User) return Actor.user("");
    if (kind === ProjectMemberKind.Identity) return Actor.identity("");
    return Actor.group("");
  }

  // Identity rules can be scoped to one identity.
  // eslint-disable-next-line class-methods-use-this
  private subjectFields(member: Actor) {
    return member.type === ActorType.IDENTITY ? { identityId: member.id } : undefined;
  }

  // eslint-disable-next-line class-methods-use-this
  private scopeOf(project: { id: string; orgId: string }): TProjectScope {
    return { scope: AccessScope.Project, orgId: project.orgId, projectId: project.id };
  }

  private async findProject(projectId: string) {
    const project = await this.projectsService.findProject(projectId);
    if (!project) throw new EntityNotFoundError({ message: `Project with ID '${projectId}' not found` });
    return project;
  }

  private async assertTemporaryAccess(projectId: string, roles: TRoleInput[]) {
    if (!roles.some((role) => role.isTemporary)) return;
    const project = await this.findProject(projectId);
    if (!ProjectProductPolicy.forType(project.type).temporaryAccessNeedsPlan) return;
    const plan = await this.licenseService.getPlan(project.orgId);
    if (!plan.allows(PlanProduct.SecretsTemporaryAccess)) {
      throw new RuleViolationError({
        message: "Temporary access is not available on your current plan. Please upgrade to continue."
      });
    }
  }

  // Temporary access was checked against the plan already (assertRolesAllowed), so resolving never refuses it again.
  private async planFlags(project: { orgId: string }, roles: TRoleInput[]): Promise<TMembershipPlanFlags> {
    const builtIn = new Set(ProjectMemberRules.builtInRoles);
    if (roles.every((role) => builtIn.has(role.role))) return { customRoles: false, temporaryAccess: true };
    const plan = await this.licenseService.getPlan(project.orgId);
    return { customRoles: plan.has(PlanFeature.Rbac), temporaryAccess: true };
  }

  private async assertCanAccessAllProjects(actor: TActorContext) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionAdminConsoleAction.AccessAllProjects,
      subject: OrgPermissionSubjects.AdminConsole
    });
  }
}
