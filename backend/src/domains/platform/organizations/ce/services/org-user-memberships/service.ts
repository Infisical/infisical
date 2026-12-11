import { AccessScope, OrgMembershipRole, OrgMembershipStatus } from "@app/db/schemas";
import { Actor, TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import {
  TMembershipRecord,
  TMembershipService,
  TRoleInput,
  TRoleService
} from "@app/domains/platform/access-control/ce/module";
import { Plan, PlanFeature, PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { InviteSeats } from "../../models/invite-seats";
import { OrgLevel } from "../../models/org-level";
import { OrgRoles } from "../../models/org-roles";
import { ORG_MEMBER_PERMISSIONS, OrgMemberKind } from "../../models/permissions/org-permission-set";
import { TOrganizationsStores, TOrganizationStore } from "../dependencies";
import { orgMemberWrites, TActorCheck, TOrgMemberChange, TOrgMemberWrites } from "../helpers/org-members";
import { TOrgPermissionService } from "../org-permission/service";

export type TAuthorizeUserUpdateInput = {
  actor: TActorContext;
  orgId: string;
  membershipId: string;
  role?: string;
  isActive?: boolean;
  metadata?: { key: string; value: string }[];
  // Runs once the membership is found, before any boundary check.
  assertTarget?: (target: { userId: string }) => void | Promise<void>;
};

export type TAuthorizeUserRemovalInput = { actor: TActorContext; orgId: string; membershipIds: string[] };

export type TAuthorizeUserAddInput = {
  actor: TActorContext;
  // A built-in role's slug or a custom role's slug; without one, the org's default role.
  role?: string;
  // Users the actor named who are not members of the org yet, and addresses no account holds yet.
  newMembers: { id: string; email?: string | null }[];
  newUserEmails: string[];
  // Runs once the permission, privilege and seat checks passed, before the sub-org's root membership check.
  assertInvitees: TActorCheck;
};

// The roles an authorized user add assigns, for addUserMember.
export type TOrgUserAddition = { orgId: string; roles: TRoleInput[]; customRoleIds: ReadonlyMap<string, string> };

export type TAddUserMemberInput = {
  orgId: string;
  // Each user, with the address its invitation went to.
  users: { userId: string; inviteEmail?: string }[];
  status: OrgMembershipStatus;
  // What authorizeUserAdd resolved; without it, the org's default role.
  addition?: TOrgUserAddition;
  // Refuses a membership the user already holds that is inactive.
  refuseInactive?: boolean;
  // Checks a new membership against the plan's seats, naming the provisioning method in the refusal. The count is read
  // before the transaction and not locked, so two sign-ins at the cap can both get in, as SSO provisioning always has.
  seatCheckVia?: string;
  // Invitations on a free plan: the new members are counted against this plan's seats under the org's invite seat
  // lock, pending invitations included, and either all of them are added or none.
  inviteSeatPlan?: Plan;
  // Replaces each user's org attributes, whether or not the membership is new.
  attributes?: { key: string; value: string }[];
  // False adds new memberships deactivated; an existing membership keeps its state.
  isActive?: boolean;
};

// Who may change an org's user members, the privilege boundary and the org's rules. Access Control stores the rows.
export type TOrgUserMembershipService = {
  // Who may add these users to the actor's org, and with which role. Refuses in the order legacy did: permission, the
  // privilege boundary, the plan's seats, assertInvitees, a sub-org's root membership, then the custom role.
  authorizeUserAdd(input: TAuthorizeUserAddInput): Promise<TOrgUserAddition>;
  // Adds the users to the org unless they are already members, in its own transaction, for invites and for sign-ins
  // that provision their account. Idempotent: a user who is already a member is left as it is. Returns who it added.
  addUserMember(input: TAddUserMemberInput): Promise<{ addedUserIds: string[] }>;
  // These only decide. The caller owns the tx (PAM sessions, the org exit cleanup) and applies via within(tx).
  authorizeUserUpdate(input: TAuthorizeUserUpdateInput): Promise<TOrgMemberChange>;
  authorizeUserRemoval(input: TAuthorizeUserRemovalInput): Promise<void>;
  within(tx: TTransaction): TOrgUserMembershipTransaction;
};

export type TOrgUserMembershipTransaction = TOrgMemberWrites & {
  // Takes the users out of the org outright: their rows here and in its sub-orgs, and their place in the groups those
  // orgs own. Refuses to leave the org without an admin, then to remove removedByUserId (that order is API contract).
  // Project access stays with the caller.
  removeUsers(input: {
    orgId: string;
    membershipIds: string[];
    subOrgIds: string[];
    removedByUserId?: string;
  }): Promise<{ removed: TMembershipRecord[]; userIds: string[] }>;
};

// The org's default role as a new member's assignment, read in the add's transaction when the caller passes no
// authorized addition. The column is never null, so a miss means the org is gone and the add is refused here, while
// defaultRoleSlug (read for authorizeUserAdd's checks) falls back to no access.
const defaultRoleAssignment = async (
  stores: TOrganizationsStores,
  orgId: string
): Promise<{ roles: TRoleInput[]; customRoleIds: ReadonlyMap<string, string> }> => {
  const defaultRole = await stores.organizationStore.findDefaultMembershipRole(orgId);
  if (!defaultRole) throw new EntityNotFoundError({ message: `Organization with ID '${orgId}' not found` });
  // The default role is stored as a custom role's id, so it needs no slug lookup or plan check: the org's settings
  // accepted it when it was set.
  const customRoleIds = OrgRoles.isBuiltInRole(defaultRole)
    ? new Map<string, string>()
    : new Map([[defaultRole, defaultRole]]);
  return { roles: [{ role: defaultRole, isTemporary: false }], customRoleIds };
};

const membershipNotFound = (membershipId: string) =>
  new EntityNotFoundError({ message: `Organization membership with ID '${membershipId}' not found` });

export class OrgUserMembershipService implements TOrgUserMembershipService {
  constructor(
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly licenseService: TLicenseService,
    private readonly membershipService: TMembershipService,
    private readonly roleService: TRoleService,
    private readonly organizationStore: Pick<TOrganizationStore, "findDefaultMembershipRole">,
    private readonly transactionRunner: TTransactionRunner<TOrganizationsStores>
  ) {}

  async authorizeUserAdd({
    actor,
    role: requestedRole,
    newMembers,
    newUserEmails,
    assertInvitees
  }: TAuthorizeUserAddInput): Promise<TOrgUserAddition> {
    const orgId = actor.org.id;
    const role = requestedRole ?? (await this.defaultRoleSlug(orgId));
    const { subject, create, grantPrivileges } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.User];
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: create, subject });

    permission.assertCanGrant({
      actions: grantPrivileges,
      subject,
      roles: await this.orgPermissionService.boundedRolePermissions(orgId, [{ role }]),
      message: "Failed to assign the requested role to a new org member"
    });

    const plan = await this.licenseService.getPlan(orgId);
    if (plan.isLimited(PlanLimit.Identities)) {
      InviteSeats.assertNotFull(plan, (await this.licenseService.getSeatUsage(orgId)).identitiesUsed);
    }

    await assertInvitees();

    if (OrgLevel.of(actor.org).isSubOrg()) {
      const rootMembers = await this.membershipService.getMembersByActors(
        { scope: AccessScope.Organization, orgId: actor.org.rootOrgId },
        newMembers.map((member) => Actor.user(member.id))
      );
      const rootMemberIds = new Set(rootMembers.map((membership) => membership.actor.id));
      if (rootMemberIds.size !== newMembers.length || newUserEmails.length) {
        const emails = [
          ...newMembers.filter((member) => !rootMemberIds.has(member.id)).map((member) => member.email),
          ...newUserEmails
        ].join(",");
        throw new RuleViolationError({
          message: `Users with email ${emails}  doesn't have membership in root organization`
        });
      }
    }

    let customRoleIds: ReadonlyMap<string, string> = new Map();
    if (!OrgRoles.isBuiltInRole(role)) {
      if (!plan.has(PlanFeature.Rbac)) {
        throw new RuleViolationError({
          message:
            "Failed to set custom default role due to plan RBAC restriction. Upgrade plan to set custom default org membership role."
        });
      }
      const [resolved] = await this.roleService.resolveRoles({
        owner: { orgId },
        slugs: [role],
        builtInSlugs: OrgRoles.builtInSlugs,
        ignoreUnresolvedRoles: true
      });
      if (!resolved?.role) throw new EntityNotFoundError({ message: "One or more custom roles not found" });
      customRoleIds = new Map([[role, resolved.role.id]]);
    }
    return { orgId, roles: [{ role, isTemporary: false }], customRoleIds };
  }

  async addUserMember({
    orgId,
    users,
    status,
    addition,
    refuseInactive,
    seatCheckVia,
    inviteSeatPlan,
    attributes,
    isActive
  }: TAddUserMemberInput): Promise<{ addedUserIds: string[] }> {
    const plan = seatCheckVia ? await this.licenseService.getPlan(orgId) : null;
    const seatUsage = plan?.isLimited(PlanLimit.Identities) ? await this.licenseService.getSeatUsage(orgId) : null;
    const scope = { scope: AccessScope.Organization as const, orgId };
    const inviteEmails = new Map(
      users.flatMap(({ userId, inviteEmail }) => (inviteEmail ? [[userId, inviteEmail] as const] : []))
    );
    return this.transactionRunner.run(async ({ stores, tx }) => {
      const memberships = this.membershipService.within(tx);
      if (inviteSeatPlan) await stores.organizationLocks.lockInviteSeats(orgId);
      const existingIds = new Set<string>();
      for (const { userId } of users) {
        // eslint-disable-next-line no-await-in-loop
        const existing = await memberships.findMember(scope, Actor.user(userId));
        if (existing && refuseInactive && !existing.isActive) {
          throw new PermissionDeniedError({ message: "User organization membership is inactive" });
        }
        if (existing) existingIds.add(userId);
      }
      const newUserIds = [...new Set(users.map(({ userId }) => userId))].filter((userId) => !existingIds.has(userId));
      if (newUserIds.length) {
        const roles = addition ?? (await defaultRoleAssignment(stores, orgId));
        if (plan && seatUsage) seatUsage.assertAvailable(plan, seatCheckVia);
        if (inviteSeatPlan) {
          InviteSeats.assertRoom(
            inviteSeatPlan,
            await stores.billableActorStore.countSeatHolders(orgId),
            newUserIds.length
          );
        }
        await memberships.addMembers({
          scope,
          actors: newUserIds.map((userId) => Actor.user(userId)),
          roles: roles.roles,
          customRoleIds: roles.customRoleIds,
          status,
          inviteEmails: inviteEmails.size ? inviteEmails : undefined,
          isActive,
          ifAlreadyMember: "skip"
        });
      }
      if (attributes) {
        for (const { userId } of users) {
          // eslint-disable-next-line no-await-in-loop
          await memberships.replaceAttributes({ orgId, actor: Actor.user(userId), attributes });
        }
      }
      return { addedUserIds: newUserIds };
    });
  }

  async authorizeUserUpdate({
    actor,
    orgId,
    membershipId,
    role,
    isActive,
    metadata,
    assertTarget
  }: TAuthorizeUserUpdateInput): Promise<TOrgMemberChange> {
    const { subject, edit, grantPrivileges } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.User];
    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId });
    permission.assert({ action: edit, subject });

    const membership = await this.membershipService.getMemberById(membershipId);
    if (
      !membership ||
      membership.actor.type !== ActorType.USER ||
      !membership.isInScope({ scope: AccessScope.Organization, orgId: actor.org.id })
    ) {
      throw membershipNotFound(membershipId);
    }
    await assertTarget?.({ userId: membership.actor.id });

    const targetOps: { action: typeof edit; message: string }[] = [];
    if (role !== undefined || metadata !== undefined) {
      targetOps.push({
        action: grantPrivileges,
        message: "Failed to change the roles or attributes of this org member"
      });
    }
    if (isActive !== undefined) {
      targetOps.push({ action: edit, message: "Failed to change the activation status of this org member" });
    }
    if (targetOps.length) {
      const held = await this.orgPermissionService.heldRolePermissions(orgId, membership.boundedRoleSlugs());
      targetOps.forEach(({ action, message }) =>
        permission.assertOutranks({ actions: action, subject, held, message })
      );
    }

    let customRoleIds: ReadonlyMap<string, string> = new Map();
    if (role && !OrgRoles.isBuiltInRole(role)) {
      const [resolved] = await this.roleService.resolveRoles({
        owner: { orgId },
        slugs: [role],
        builtInSlugs: OrgRoles.builtInSlugs,
        ignoreUnresolvedRoles: true
      });
      if (!resolved?.role)
        throw new RuleViolationError({ name: "UpdateMembership", message: "Organization role not found" });
      const plan = await this.licenseService.getPlan(orgId);
      if (!plan.has(PlanFeature.Rbac)) {
        throw new RuleViolationError({
          message: "Failed to assign custom role due to RBAC restriction. Upgrade plan to assign custom role to member."
        });
      }
      customRoleIds = new Map([[role, resolved.role.id]]);
    }

    if (role) {
      permission.assertCanGrant({
        actions: grantPrivileges,
        subject,
        roles: await this.orgPermissionService.boundedRolePermissions(orgId, [{ role }]),
        message: "Failed to assign the requested role to an org member"
      });
    }

    const keepsActiveAdmin = role === OrgRoles.retainAdminIn(orgId).role && isActive !== false;
    const changesNoRoleOrActivation = role === undefined && (isActive === undefined || isActive === true);
    return {
      orgId,
      membershipId,
      actor: membership.actor,
      roles: role ? { roles: [{ role, isTemporary: false }], customRoleIds } : undefined,
      isActive,
      attributes: metadata,
      mustRetainAdmin: !keepsActiveAdmin && !changesNoRoleOrActivation
    };
  }

  async authorizeUserRemoval({ actor, orgId, membershipIds }: TAuthorizeUserRemovalInput): Promise<void> {
    const { subject, delete: remove } = ORG_MEMBER_PERMISSIONS[OrgMemberKind.User];
    const permission = await this.orgPermissionService.getOrgPermission({ actor, orgId });
    permission.assert({ action: remove, subject });

    const found = await this.membershipService.getMembersByIds(
      { scope: AccessScope.Organization, orgId },
      membershipIds,
      {
        actorType: ActorType.USER
      }
    );
    const foundIds = new Set(found.map((membership) => membership.id));
    const missing = membershipIds.filter((id) => !foundIds.has(id));
    if (missing.length) throw membershipNotFound(missing.join("', '"));

    const held = await this.orgPermissionService.heldRolePermissions(orgId, [
      ...new Set(found.flatMap((membership) => membership.boundedRoleSlugs()))
    ]);
    permission.assertOutranks({
      actions: remove,
      subject,
      held,
      message: "Failed to remove this member from the organization"
    });
  }

  within(tx: TTransaction): TOrgUserMembershipTransaction {
    const memberships = this.membershipService.within(tx);
    return {
      ...orgMemberWrites(memberships),
      removeUsers: async ({ orgId, membershipIds, subOrgIds, removedByUserId }) => {
        const { removed } = await memberships.removeMembers({
          scope: { scope: AccessScope.Organization, orgId },
          membershipIds,
          mustRetainRole: OrgRoles.retainAdminIn(orgId)
        });
        const users = removed.map((membership) => membership.actor).filter((actor) => actor.type === ActorType.USER);
        const userIds = users.map((user) => user.id);
        if (removedByUserId && userIds.includes(removedByUserId)) {
          throw new RuleViolationError({ message: "You cannot remove yourself from an organization" });
        }
        if (users.length) {
          for (const subOrgId of subOrgIds) {
            // An org's removal event covers its sub-orgs: the reconcile consumer expands it to them.
            // eslint-disable-next-line no-await-in-loop
            await memberships.removeMembers({
              scope: { scope: AccessScope.Organization, orgId: subOrgId },
              actors: users,
              emitRemovalEvent: false
            });
          }
          // Only groups these orgs own: a root group linked into a sub-org belongs to the root org, so removal from
          // the sub-org must not take the user out of it.
          await memberships.removeFromOrgOwnedGroups({ orgIds: [orgId, ...subOrgIds], userIds, identityIds: [] });
        }
        return { removed: removed.map((membership) => membership.toJSON()), userIds };
      }
    };
  }

  // The default role is stored as a custom role's id, and checks name roles by slug.
  private async defaultRoleSlug(orgId: string): Promise<string> {
    const defaultRole =
      (await this.organizationStore.findDefaultMembershipRole(orgId, { readFrom: ReadFrom.Primary })) ??
      OrgMembershipRole.NoAccess;
    if (OrgRoles.isBuiltInRole(defaultRole)) return defaultRole;
    const custom = await this.roleService.findRoleById({ orgId }, defaultRole);
    if (!custom) throw new EntityNotFoundError({ message: "Default custom role not found" });
    return custom.slug;
  }
}
