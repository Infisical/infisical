import { AccessScope, ProjectMembershipRole, TProjects } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import {
  ManagedResourceGuardPort,
  ManagedResourceType,
  TManagedResourceGuard
} from "@app/domains/lib/managed-resources";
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
  ProjectPermission,
  ProjectPermissionSet,
  TOrgProjectPage,
  TProjectPermissionService,
  GroupSubjectFields,
  IdentityManagementSubjectFields,
  MemberSubjectFields,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";
import { TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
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
  TProjectMembersRemoval,
  TProjectScope
} from "./project-membership-transaction";

export type {
  TProjectMemberAddition,
  TProjectMemberChange,
  TProjectMemberRemoval,
  TProjectMembershipTransaction,
  TProjectMembersRemoval
};

export type TGrantAdminAccessResult = {
  project: Pick<TProjects, "id" | "name" | "orgId">;
  membership: Membership;
  // False when they already had a membership (its roles got replaced by admin).
  isNewMember: boolean;
};

// What the member's permission conditions match on. Typed so a misspelled field can't silently skip a condition.
export type TProjectMemberTargetFields = Pick<MemberSubjectFields, "userEmail"> &
  Pick<IdentityManagementSubjectFields, "identityId"> &
  Pick<GroupSubjectFields, "groupName">;

// Only the actor's owner can make this check (user's org access, identity's project, group's org link). Where it runs
// sets the refusal order (API contract). Returns the member's boundary fields. Errors pass up.
type TTargetCheck = () => Promise<TProjectMemberTargetFields>;

type TProjectMemberInput = {
  actor: TActorContext;
  projectId: string;
  kind: ProjectMemberKind;
};

export type TAuthorizeProjectMemberAddInput = TProjectMemberInput & {
  roles: TRoleInput[];
  // Runs after the permission check, before the product's role rules (a user's org access).
  beforeRoleRules?: () => Promise<void>;
  // Runs after the product's role rules. Names who is added, each with its boundary fields.
  checkTargets: () => Promise<{ member: Actor; fields: TProjectMemberTargetFields }[]>;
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

export type TAuthorizeProjectMemberRemovalsInput = TProjectMemberInput & {
  // Runs after the permission check. Names who is removed, each with its boundary fields.
  resolveTargets: () => Promise<{ member: Actor; fields: TProjectMemberTargetFields }[]>;
};

export type TProjectMembershipService = {
  // For an org admin, who may not be a member of them.
  listOrgProjects(input: {
    actor: TActorContext;
    search?: string;
    limit?: number;
    offset?: number;
  }): Promise<TOrgProjectPage>;
  // The caller notifies the project's other admins afterwards, only when isNewMember is true.
  grantAdminAccessAsOrgAdmin(input: { actor: TActorContext; projectId: string }): Promise<TGrantAdminAccessResult>;
  // Call before resolving who to add. Needs one permanent role, complete temporary roles, temporary access on the plan.
  assertRolesAllowed(input: { projectId: string; kind: ProjectMemberKind; roles: TRoleInput[] }): Promise<void>;
  // Decide only. The caller owns the tx (project keys, Agent Vault values, alert recipients), applies via within(tx).
  authorizeAdd(input: TAuthorizeProjectMemberAddInput): Promise<TProjectMemberAddition>;
  authorizeUpdate(input: TAuthorizeProjectMemberUpdateInput): Promise<TProjectMemberChange>;
  authorizeRemoval(input: TAuthorizeProjectMemberRemovalInput): Promise<TProjectMemberRemoval>;
  // Several members in one request: every one is checked before any is removed.
  authorizeRemovals(input: TAuthorizeProjectMemberRemovalsInput): Promise<TProjectMembersRemoval>;
  within(tx: TTransaction): TProjectMembershipTransaction;
};

type TAction = ProjectPermissionSet[0];
type TSubject = Extract<ProjectPermissionSet[1], string>;

export class ProjectMembershipService implements TProjectMembershipService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly membershipService: TMembershipService,
    private readonly projectsService: TProjectsService,
    private readonly transactionRunner: TTransactionRunner<TProjectManagementStores>,
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly licenseService: TLicenseService,
    // Folder grants count in the privilege boundary, so the actor's permission is read with them.
    private readonly secretsPermissionService: TSecretsPermissionService,
    private readonly managedResourceGuard: TManagedResourceGuard = new ManagedResourceGuardPort()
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

    // Read inside the tx so a just-written membership (PAM's bootstrap) is seen.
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
    Membership.assertValidRoles(ProjectMemberRules.of(kind), roles);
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
    const permission = await this.secretsPermissionService.getProjectPermissionWithFolderGrants({ actor, projectId });
    const rules = ProjectMemberRules.of(kind);
    const subject = rules.subject as TSubject;
    permission.assert({ action: rules.actions.create as TAction, subject });
    await beforeRoleRules?.();

    const { project } = permission;
    ProjectProductPolicy.forType(project.type).assertAllowsRoles(roles);
    const targets = await checkTargets();

    const requested = await this.projectPermissionService.getProjectPermissionByRoles({
      projectId,
      roles: ProjectMemberRules.rolesNeedingBounds(roles).map((role) => role.role)
    });
    for (const { fields } of targets) {
      permission.assertCanGrant({
        actions: [rules.actions.assignRole, rules.actions.grantPrivileges] as TAction[],
        subject,
        fields,
        roles: requested,
        message: `Failed to create ${rules.membershipNoun} project membership`
      });
    }

    const scope = this.scopeOf(project);
    const customRoleIds = await this.membershipService.resolveRoles({
      scope,
      actor: rules,
      roles,
      builtInRoles: ProjectMemberRules.builtInRoles,
      plan: await this.planFlags(project, roles)
    });
    return {
      scope,
      members: targets.map(({ member }) => member),
      rootOrgId: actor.org.rootOrgId,
      roles,
      customRoleIds
    };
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
    const permission = await this.secretsPermissionService.getProjectPermissionWithFolderGrants({ actor, projectId });
    const rules = ProjectMemberRules.of(kind);
    const subject = rules.subject as TSubject;
    permission.assert({ action: rules.actions.edit as TAction, subject, fields: this.subjectFields(member) });

    const { project } = permission;
    ProjectProductPolicy.forType(project.type).assertAllowsRoles(roles);
    const fields = await checkTarget();

    const scope = this.scopeOf(project);
    const current = await this.membershipService.getMember(scope, member);
    const held = await this.projectPermissionService.getProjectPermissionByRoles({
      projectId,
      roles: current ? current.boundedRoleSlugs() : [],
      ignoreUnresolvedRoles: true
    });
    const actions = [rules.actions.assignRole, rules.actions.grantPrivileges] as TAction[];
    permission.assertOutranks({
      actions,
      subject,
      fields,
      held,
      message: `Failed to change the roles of a more privileged ${rules.privilegedNoun}`
    });
    const requested = await this.projectPermissionService.getProjectPermissionByRoles({
      projectId,
      roles: ProjectMemberRules.rolesNeedingBounds(roles).map((role) => role.role)
    });
    permission.assertCanGrant({
      actions,
      subject,
      fields,
      roles: requested,
      message: `Failed to update ${rules.membershipNoun} project membership`
    });

    // Refusal order is API contract: plan, role rules, then membership.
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
    // Last, so every refusal the API already gives keeps its order.
    await this.assertNotTemplateManaged(projectId, [{ membershipId: current.id, member }]);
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
    const permission = await this.secretsPermissionService.getProjectPermissionWithFolderGrants({ actor, projectId });
    const rules = ProjectMemberRules.of(kind);
    const subject = rules.subject as TSubject;
    permission.assert({ action: rules.actions.delete as TAction, subject, fields: this.subjectFields(member) });
    const fields = await checkTarget();

    const { project } = permission;
    const scope = this.scopeOf(project);
    const membershipId = await this.assertRemovable({ actor, permission, rules, scope, member, fields });
    await this.assertNotTemplateManaged(projectId, [{ membershipId, member }]);
    return { scope, membershipId, retainAdmin: ProjectMemberRules.retainAdminIn(project) };
  }

  async authorizeRemovals({
    actor,
    projectId,
    kind,
    resolveTargets
  }: TAuthorizeProjectMemberRemovalsInput): Promise<TProjectMembersRemoval> {
    const permission = await this.secretsPermissionService.getProjectPermissionWithFolderGrants({ actor, projectId });
    const rules = ProjectMemberRules.of(kind);
    permission.assert({ action: rules.actions.delete as TAction, subject: rules.subject as TSubject });
    const targets = await resolveTargets();

    const { project } = permission;
    const scope = this.scopeOf(project);
    const membershipIds: string[] = [];
    for (const { member, fields } of targets) {
      // eslint-disable-next-line no-await-in-loop
      membershipIds.push(await this.assertRemovable({ actor, permission, rules, scope, member, fields }));
    }
    await this.assertNotTemplateManaged(
      projectId,
      targets.map(({ member }, index) => ({ membershipId: membershipIds[index], member }))
    );
    return { scope, membershipIds, retainAdmin: ProjectMemberRules.retainAdminIn(project) };
  }

  within(tx: TTransaction): TProjectMembershipTransaction {
    return new ProjectMembershipTransaction(this.membershipService, tx);
  }

  // Refusal order is API contract: the privilege boundary, then membership, then self-removal.
  private async assertRemovable({
    actor,
    permission,
    rules,
    scope,
    member,
    fields
  }: {
    actor: TActorContext;
    permission: ProjectPermission;
    rules: ProjectMemberRules;
    scope: TProjectScope;
    member: Actor;
    fields: TProjectMemberTargetFields;
  }): Promise<string> {
    const current = await this.membershipService.getMember(scope, member);
    const held = await this.projectPermissionService.getProjectPermissionByRoles({
      projectId: scope.projectId,
      roles: current ? current.boundedRoleSlugs() : [],
      ignoreUnresolvedRoles: true
    });
    permission.assertOutranks({
      actions: rules.actions.delete as TAction,
      subject: rules.subject as TSubject,
      fields,
      held,
      message: `Failed to remove a more privileged ${rules.privilegedNoun} from the project`
    });

    if (!current) throw new RuleViolationError({ message: `${rules.label} doesn't have membership` });
    if (member.id === actor.principal.id) {
      throw new RuleViolationError({ message: "You can't delete your own membership" });
    }
    return current.id;
  }

  // A project-owned identity a template manages is linked by the identity, not by its membership.
  private async assertNotTemplateManaged(projectId: string, memberships: { membershipId: string; member: Actor }[]) {
    await this.managedResourceGuard.assertNotManaged({
      projectId,
      resourceType: ManagedResourceType.Membership,
      resourceIds: memberships.map(({ membershipId }) => membershipId)
    });
    await this.managedResourceGuard.assertNotManaged({
      projectId,
      resourceType: ManagedResourceType.Identity,
      resourceIds: memberships.filter(({ member }) => member.type === ActorType.IDENTITY).map(({ member }) => member.id)
    });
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

  // assertRolesAllowed already checked temporary access against the plan, so it's always allowed here.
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
