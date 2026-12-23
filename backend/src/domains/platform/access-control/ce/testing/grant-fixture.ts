import {
  AccessScope,
  RESOURCE_SCOPE,
  TAdditionalPrivileges,
  TGroups,
  TIdentityMetadata,
  TMembershipRoles,
  TMemberships,
  TRoles
} from "@app/db/schemas";

export type TSeedActor = { userId: string } | { identityId: string };

export type TSeedRole = {
  role: string;
  customRoleId?: string;
  temporaryAccessEndTime?: Date;
};

export type TSeededMembership = TMemberships & { roles: TMembershipRoles[] };

// The grant store is read-only, so each backend seeds its rows its own way.
export type TGrantSeeder = {
  role(input: {
    owner: { orgId: string } | { projectId: string };
    slug: string;
    permissions?: unknown;
  }): Promise<TRoles>;
  // Roles default to one built-in "member". Pass [] for a membership with no role assignment.
  membership(input: {
    scope: AccessScope | typeof RESOURCE_SCOPE;
    orgId: string;
    projectId?: string;
    resourceType?: string;
    resourceId?: string;
    actor: TSeedActor | { groupId: string };
    isActive?: boolean;
    // An org membership's invitation status. Unset leaves the column as the insert defaults it.
    status?: string;
    lastLoginAuthMethod?: string;
    lastLoginTime?: Date;
    inviteEmail?: string;
    lastInvitedAt?: Date;
    createdAt?: Date;
    updatedAt?: Date;
    roles?: TSeedRole[];
  }): Promise<TSeededMembership>;
  // Folder grant when `folder` is set, otherwise a project or org privilege.
  privilege(input: {
    actor: TSeedActor;
    orgId?: string;
    projectId?: string;
    permissions?: unknown;
    folder?: { id: string; role: string };
  }): Promise<TAdditionalPrivileges>;
  // Name and slug default to group-<id>.
  group(input: { orgId: string; name?: string; slug?: string }): Promise<TGroups>;
  // A user may be pending (invited to the group's org but not yet accepted).
  groupMember(input: { groupId: string; isPending?: boolean } & TSeedActor): Promise<void>;
  attribute(input: { orgId: string; actor: TSeedActor; key: string; value: string }): Promise<TIdentityMetadata>;
  renameIdentity(identityId: string, name: string): Promise<void>;
  removeMembership(membershipId: string): Promise<void>;
  deactivateMembership(membershipId: string): Promise<void>;
  // Moves a temporary role's end into the past so tests don't wait on the clock.
  endRoleAssignment(membershipRoleId: string): Promise<void>;
};

export const PAST = () => new Date(Date.now() - 60_000);

export const temporaryColumns = (endsAt?: Date) =>
  endsAt
    ? {
        isTemporary: true,
        temporaryMode: "relative",
        temporaryRange: "1h",
        temporaryAccessStartTime: new Date(0),
        temporaryAccessEndTime: endsAt
      }
    : { isTemporary: false };
