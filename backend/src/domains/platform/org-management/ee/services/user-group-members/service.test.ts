import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import {
  EntityNotFoundError,
  PERMISSION_BOUNDARY_ERROR_NAME,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { Group } from "@app/domains/platform/access-control/ce/module";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { InMemoryGroupManagementService } from "@app/domains/platform/access-control/ce/testing/in-memory-group-management-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { OrgPermissionGroupActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { buildUserAccounts } from "@app/domains/platform/user-accounts/ce/testing/build-user-accounts";

import { TGroupUserView, TUserGroupChange, TUserGroupMemberships } from "../dependencies";
import { UserGroupMemberService } from "./service";

// Records each write and answers with the users it names, unless a test sets `failure`.
class FakeUserGroupMemberships implements TUserGroupMemberships {
  readonly added: TUserGroupChange[] = [];

  readonly removed: TUserGroupChange[] = [];

  failure: Error | null = null;

  constructor(private readonly findUser: (userId: string) => Promise<TGroupUserView>) {}

  async addUsers(input: TUserGroupChange): Promise<TGroupUserView[]> {
    if (this.failure) throw this.failure;
    this.added.push(input);
    return Promise.all(input.userIds.map(this.findUser));
  }

  async removeUsers(input: TUserGroupChange): Promise<TGroupUserView[]> {
    if (this.failure) throw this.failure;
    this.removed.push(input);
    return Promise.all(input.userIds.map(this.findUser));
  }
}

const arrange = async ({
  groupActions,
  groupRole = OrgMembershipRole.Member,
  managedByOidc = false
}: { groupActions?: OrgPermissionGroupActions[]; groupRole?: string; managedByOidc?: boolean } = {}) => {
  const accessControl = buildAccessControl();
  const { organizationStore, orgPermissionService } = buildOrganizations({
    ...accessControl,
    licenseService: new FakeLicenseService()
  });
  const org = actorOrg();
  organizationStore.add(org);
  const groupManagementService = new InMemoryGroupManagementService(accessControl.grantStore);
  const { userService, userStore } = buildUserAccounts({ ...accessControl, orgPermissionService });
  const memberships = new FakeUserGroupMemberships(async (userId) => (await userService.findUser(userId))!);
  const service = new UserGroupMemberService(orgPermissionService, groupManagementService, userService, memberships, {
    managesGroupMemberships: async () => managedByOidc
  });

  const actorId = randomUUID();
  const actorRoles = groupActions
    ? [
        {
          role: "custom",
          customRoleId: (
            await accessControl.seed.role({
              owner: { orgId: org.id },
              slug: `groups-${randomUUID()}`,
              permissions: packRules([{ action: groupActions, subject: OrgPermissionSubjects.Groups }])
            })
          ).id
        }
      ]
    : [{ role: OrgMembershipRole.Admin }];
  await accessControl.seed.membership({
    scope: AccessScope.Organization,
    orgId: org.id,
    actor: { userId: actorId },
    roles: actorRoles
  });
  const actor = () => actorContext({ principal: userPrincipal({ id: actorId }), org });

  const group = await groupManagementService.createGroup({
    orgId: org.id,
    name: "the-group",
    slug: "the-group-slug",
    role: { slug: groupRole, customRoleId: null }
  });
  return { service, memberships, userStore, userService, org, group, groupManagementService, actor };
};

describe("UserGroupMemberService.addUserToGroup", () => {
  test("should add the named user to the actor's org's group and return the user's view", async () => {
    // Setup
    const { service, memberships, userStore, org, group, actor } = await arrange();
    const user = userStore.add({ firstName: "Ada", lastName: "Lovelace" });

    // Action
    const result = await service.addUserToGroup({ actor: actor(), groupId: group.id, username: user.username });

    // Assert
    expect(result.user).toEqual({
      id: user.id,
      email: user.email,
      username: user.username,
      firstName: "Ada",
      lastName: "Lovelace"
    });
    expect(result.group.id).toBe(group.id);
    expect(memberships.added).toEqual([
      {
        group: { id: group.id, orgId: org.id, rootOrgId: org.rootOrgId, slug: group.slug },
        userIds: [user.id],
        strict: true
      }
    ]);
  });

  test("should pass on the refusal of the write", async () => {
    // Setup
    const { service, memberships, userStore, group, actor } = await arrange();
    const user = userStore.add();
    memberships.failure = new RuleViolationError({ message: "User(s) are already part of the group the-group-slug" });

    // Action
    const result = service.addUserToGroup({ actor: actor(), groupId: group.id, username: user.username });

    // Assert
    await expect(result).rejects.toThrow(memberships.failure);
  });

  test("should refuse an unknown group and an unknown username", async () => {
    // Setup
    const { service, memberships, group, actor } = await arrange();
    const missingGroupId = randomUUID();

    // Action
    const unknownGroup = service.addUserToGroup({ actor: actor(), groupId: missingGroupId, username: "nobody" });
    const unknownUser = service.addUserToGroup({ actor: actor(), groupId: group.id, username: "nobody" });

    // Assert
    await expect(unknownGroup).rejects.toThrow(
      new EntityNotFoundError({ message: `Failed to find group with ID ${missingGroupId}` })
    );
    await expect(unknownUser).rejects.toThrow(
      new EntityNotFoundError({ message: "Failed to find user with username nobody" })
    );
    expect(memberships.added).toEqual([]);
  });

  test("should refuse when the org's OIDC config manages group memberships", async () => {
    // Setup
    const { service, memberships, userStore, group, actor } = await arrange({ managedByOidc: true });
    const user = userStore.add();

    // Action
    const result = service.addUserToGroup({ actor: actor(), groupId: group.id, username: user.username });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "Cannot add user to group: OIDC group membership mapping is enabled - user must be assigned to this group in your OIDC provider."
      })
    );
    expect(memberships.added).toEqual([]);
  });

  test("should refuse an actor without group edit, and one adding to a group more privileged than themselves", async () => {
    // Setup
    const reader = await arrange({ groupActions: [OrgPermissionGroupActions.Read] });
    const editor = await arrange({
      groupActions: [OrgPermissionGroupActions.Edit],
      groupRole: OrgMembershipRole.Admin
    });
    const readerTarget = reader.userStore.add();
    const editorTarget = editor.userStore.add();

    // Action
    const withoutEdit = reader.service.addUserToGroup({
      actor: reader.actor(),
      groupId: reader.group.id,
      username: readerTarget.username
    });
    const beyondBounds = editor.service.addUserToGroup({
      actor: editor.actor(),
      groupId: editor.group.id,
      username: editorTarget.username
    });

    // Assert
    await expect(withoutEdit).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(beyondBounds).rejects.toMatchObject({ name: PERMISSION_BOUNDARY_ERROR_NAME });
    expect([...reader.memberships.added, ...editor.memberships.added]).toEqual([]);
  });
});

describe("UserGroupMemberService group ownership", () => {
  // Linking a group into a sub-org lends it the right to use the group, never to change who is in it.
  test.each(["addUserToGroup", "removeUserFromGroup"] as const)(
    "%s should refuse a group a parent organization owns, before it looks up the user or writes",
    async (method) => {
      // Setup
      const { service, memberships, userService, userStore, group, groupManagementService, actor } = await arrange();
      const user = userStore.add();
      const parentOrgId = randomUUID();
      const orgGroup = await groupManagementService.findOrgGroup({ orgId: group.orgId, groupId: group.id });
      vi.spyOn(groupManagementService, "findOrgGroup").mockResolvedValue({
        ...orgGroup!,
        group: Group.restore({ ...group.toJSON(), orgId: parentOrgId })
      });
      const findUserByUsername = vi.spyOn(userService, "findUserByUsername");

      // Action
      const result = service[method]({ actor: actor(), groupId: group.id, username: user.username });

      // Assert
      await expect(result).rejects.toThrow(
        new PermissionDeniedError({
          message: `Group '${group.slug}' is owned by a parent organization. Its members must be managed from that organization.`
        })
      );
      await expect(result).rejects.not.toThrow(parentOrgId);
      expect(findUserByUsername).not.toHaveBeenCalled();
      expect([...memberships.added, ...memberships.removed]).toEqual([]);
    }
  );
});

describe("UserGroupMemberService.removeUserFromGroup", () => {
  test("should remove the named user from the actor's org's group", async () => {
    // Setup
    const { service, memberships, userStore, org, group, actor } = await arrange();
    const user = userStore.add();

    // Action
    const result = await service.removeUserFromGroup({ actor: actor(), groupId: group.id, username: user.username });

    // Assert
    expect(result.user.id).toBe(user.id);
    expect(memberships.removed).toEqual([
      {
        group: { id: group.id, orgId: org.id, rootOrgId: org.rootOrgId, slug: group.slug },
        userIds: [user.id],
        strict: true
      }
    ]);
  });

  test("should refuse when the org's OIDC config manages group memberships", async () => {
    // Setup
    const { service, memberships, userStore, group, actor } = await arrange({ managedByOidc: true });
    const user = userStore.add();

    // Action
    const result = service.removeUserFromGroup({ actor: actor(), groupId: group.id, username: user.username });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "Cannot remove user from group: OIDC group membership mapping is enabled - user must be removed from this group in your OIDC provider."
      })
    );
    expect(memberships.removed).toEqual([]);
  });
});
