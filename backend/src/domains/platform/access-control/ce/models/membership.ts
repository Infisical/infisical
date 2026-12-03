import crypto from "node:crypto";

import { AccessScope, OrgMembershipStatus, RESOURCE_SCOPE, TMemberships } from "@app/db/schemas";
import { Actor, TActorKind, TPrincipalActor } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { ActorType } from "@app/lib/auth/actor-types";
import { asDate } from "@app/lib/fn/dates";

import { RoleAssignment, TRoleAssignmentRecord, TRoleInput } from "./role-assignment";

export type TMembershipScope =
  | { scope: AccessScope.Organization; orgId: string }
  | { scope: AccessScope.Project; orgId: string; projectId: string }
  | { scope: typeof RESOURCE_SCOPE; orgId: string; projectId: string; resourceType: string; resourceId: string };

// Custom role slugs a scope resolved to their ids. A slug not in it is a built-in role.
export type TCustomRoleIds = ReadonlyMap<string, string>;

export type TNewMembership = {
  scope: TMembershipScope;
  actor: Actor;
  roles: TRoleInput[];
  customRoleIds: TCustomRoleIds;
  // Org memberships only: invited until the user accepts, or accepted at once.
  status?: OrgMembershipStatus | null;
  inviteEmail?: string | null;
  // False provisions the member deactivated (SCIM creates a user the identity provider marks inactive).
  isActive?: boolean;
};

export const scopeColumns = (scope: TMembershipScope) => ({
  scope: scope.scope,
  scopeOrgId: scope.orgId,
  scopeProjectId: scope.scope === AccessScope.Organization ? null : scope.projectId,
  scopeResourceType: scope.scope === RESOURCE_SCOPE ? scope.resourceType : null,
  scopeResourceId: scope.scope === RESOURCE_SCOPE ? scope.resourceId : null
});

export type TMembershipRecord = TMemberships & { roles: TRoleAssignmentRecord[] };

// The column of `memberships` that names each kind of actor. Exactly one is set per row.
export const MEMBERSHIP_ACTOR_COLUMNS: Readonly<
  Record<TActorKind, "actorUserId" | "actorIdentityId" | "actorGroupId">
> = {
  [ActorType.USER]: "actorUserId",
  [ActorType.IDENTITY]: "actorIdentityId",
  group: "actorGroupId"
};

const ACTOR_KINDS = Object.keys(MEMBERSHIP_ACTOR_COLUMNS) as TActorKind[];

// A group's membership applies to every member of the group.
const RBAC_REFUSAL: Record<Actor["label"], string> = {
  User: "Failed to set custom default role due to plan RBAC restriction. Upgrade plan to set custom default org membership role.",
  Identity:
    "Failed to assign custom role to identity due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles.",
  Group:
    "Failed to assign custom role to group due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles."
};

export class Membership {
  private constructor(
    private record: Omit<TMembershipRecord, "roles">,
    private roleAssignments: RoleAssignment[]
  ) {}

  // The rules every new or changed set of roles has to meet, checked before the caller resolves custom roles so the
  // refusals come in the order callers have always seen them.
  static assertValidRoles(actor: Actor, roles: TRoleInput[]): void {
    if (roles.every((role) => role.isTemporary)) {
      throw new RuleViolationError({ message: `${actor.label} must have at least one permanent role` });
    }
    if (roles.some((role) => role.isTemporary && (!role.temporaryAccessStartTime || !role.temporaryRange))) {
      throw new RuleViolationError({ message: "Temporary role must have access start time and range" });
    }
  }

  // Custom roles need the plan's RBAC. Updates check this before assertValidRoles, creates after it: the order legacy
  // callers have always answered in.
  static assertPlanAllowsRoles(
    actor: Actor,
    roles: TRoleInput[],
    builtInRoles: readonly string[],
    plan: { customRoles: boolean }
  ): void {
    const builtIn = new Set(builtInRoles);
    if (!plan.customRoles && roles.some((role) => !builtIn.has(role.role))) {
      throw new RuleViolationError({ message: RBAC_REFUSAL[actor.label] });
    }
  }

  static create(
    { scope, actor, roles, customRoleIds, status = null, inviteEmail = null, isActive = true }: TNewMembership,
    now: Date = new Date()
  ): Membership {
    Membership.assertValidRoles(actor, roles);
    if (status && scope.scope !== AccessScope.Organization) {
      throw new RuleViolationError({ message: "Only an organization membership can be invited or accepted" });
    }
    const id = crypto.randomUUID();
    return new Membership(
      {
        id,
        ...scopeColumns(scope),
        actorUserId: null,
        actorIdentityId: null,
        actorGroupId: null,
        [MEMBERSHIP_ACTOR_COLUMNS[actor.type]]: actor.id,
        isActive,
        status,
        inviteEmail,
        lastInvitedAt: null,
        lastLoginAuthMethod: null,
        lastLoginTime: null,
        projectFavorites: null,
        createdAt: now,
        updatedAt: now
      },
      roles.map((role) => RoleAssignment.create(role, customRoleIds.get(role.role) ?? null, now))
    );
  }

  // No validation. Dates can come back as strings from the cache.
  static restore({ roles, ...record }: TMembershipRecord): Membership {
    return new Membership(
      {
        ...record,
        createdAt: asDate(record.createdAt),
        updatedAt: asDate(record.updatedAt),
        lastInvitedAt: asDate(record.lastInvitedAt),
        lastLoginTime: asDate(record.lastLoginTime)
      },
      roles.map((role) => RoleAssignment.restore(role))
    );
  }

  get id(): string {
    return this.record.id;
  }

  get scope(): string {
    return this.record.scope;
  }

  get orgId(): string {
    return this.record.scopeOrgId;
  }

  get projectId(): string | null {
    return this.record.scopeProjectId ?? null;
  }

  get membershipScope(): TMembershipScope {
    const { scope, scopeOrgId, scopeProjectId, scopeResourceType, scopeResourceId } = this.record;
    if (scope === AccessScope.Organization) return { scope: AccessScope.Organization, orgId: scopeOrgId };
    if (scope === AccessScope.Project) {
      return { scope: AccessScope.Project, orgId: scopeOrgId, projectId: scopeProjectId as string };
    }
    return {
      scope: RESOURCE_SCOPE,
      orgId: scopeOrgId,
      projectId: scopeProjectId as string,
      resourceType: scopeResourceType as string,
      resourceId: scopeResourceId as string
    };
  }

  isInScope(scope: TMembershipScope): boolean {
    const { scope: kind, scopeOrgId, scopeProjectId, scopeResourceType, scopeResourceId } = this.record;
    if (kind !== scope.scope || scopeOrgId !== scope.orgId) return false;
    if (scope.scope === AccessScope.Organization) return true;
    if (scopeProjectId !== scope.projectId) return false;
    if (scope.scope === RESOURCE_SCOPE) {
      return scopeResourceType === scope.resourceType && scopeResourceId === scope.resourceId;
    }
    return true;
  }

  get status(): string | null {
    return this.record.status ?? null;
  }

  get inviteEmail(): string | null {
    return this.record.inviteEmail ?? null;
  }

  // Of these org memberships of one actor (its own and its groups'), the orgs where it is active: its own row decides
  // on its own; without one, any active group row does.
  static activeOrgIds(memberships: Membership[], actor: TPrincipalActor): Set<string> {
    const direct = new Map<string, boolean>();
    const viaGroup = new Set<string>();
    memberships.forEach((membership) => {
      if (actor.equals(membership.actor)) direct.set(membership.orgId, membership.isActive);
      else if (membership.isActive) viaGroup.add(membership.orgId);
    });
    const active = new Set([...direct].filter(([, isActive]) => isActive).map(([orgId]) => orgId));
    viaGroup.forEach((orgId) => {
      if (!direct.has(orgId)) active.add(orgId);
    });
    return active;
  }

  // Replaces every role assignment. Same rules as a new membership.
  changeRoles(roles: TRoleInput[], customRoleIds: TCustomRoleIds, now: Date = new Date()): void {
    Membership.assertValidRoles(this.actor, roles);
    this.roleAssignments = roles.map((role) => RoleAssignment.create(role, customRoleIds.get(role.role) ?? null, now));
  }

  activate(): void {
    this.record = { ...this.record, isActive: true };
  }

  deactivate(): void {
    this.record = { ...this.record, isActive: false };
  }

  // An invited org member who accepted. Accepting again changes nothing.
  accept(): void {
    if (this.record.scope !== AccessScope.Organization) {
      throw new RuleViolationError({ message: "Only an organization membership can be accepted" });
    }
    this.record = { ...this.record, status: OrgMembershipStatus.Accepted };
  }

  // The projects a user pinned in this org, kept on its own org membership. Only projects the user is a direct member
  // of may be pinned; the caller filters to those.
  setProjectFavorites(projectIds: string[]): void {
    if (this.record.scope !== AccessScope.Organization) {
      throw new RuleViolationError({ message: "Only an organization membership holds project favorites" });
    }
    this.record = { ...this.record, projectFavorites: projectIds };
  }

  get projectFavorites(): string[] {
    return this.record.projectFavorites ?? [];
  }

  // Whether it holds the built-in role permanently while active: what keeps a scope administered after a change.
  holdsPermanently(builtInSlug: string): boolean {
    return (
      this.isActive &&
      this.roleAssignments.some((role) => !role.customRoleId && role.role === builtInSlug && role.isPermanent)
    );
  }

  get isActive(): boolean {
    return Boolean(this.record.isActive);
  }

  get resourceId(): string | null {
    return this.record.scopeResourceId ?? null;
  }

  get resourceType(): string | null {
    return this.record.scopeResourceType ?? null;
  }

  get actor(): Actor {
    const type = ACTOR_KINDS.find((kind) => this.record[MEMBERSHIP_ACTOR_COLUMNS[kind]]) as TActorKind;
    return Actor.restore({ type, id: this.record[MEMBERSHIP_ACTOR_COLUMNS[type]] as string });
  }

  get viaGroupId(): string | null {
    return this.record.actorGroupId ?? null;
  }

  get roles(): RoleAssignment[] {
    return this.roleAssignments;
  }

  activeRoles(now: Date = new Date()): RoleAssignment[] {
    return this.roleAssignments.filter((role) => role.isActive(now));
  }

  isFor({ actor, groupIds }: { actor: TPrincipalActor; groupIds: Set<string> }): boolean {
    if (this.record.actorGroupId) return groupIds.has(this.record.actorGroupId);
    return this.record[MEMBERSHIP_ACTOR_COLUMNS[actor.type]] === actor.id;
  }

  toJSON(): TMembershipRecord {
    return { ...this.record, roles: this.roleAssignments.map((role) => role.toJSON()) };
  }
}
