import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import {
  EntityNotFoundError,
  PERMISSION_BOUNDARY_ERROR_NAME,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { GroupMembershipAddedEvent } from "@app/domains/platform/access-control/ce/module";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { InMemoryGroupManagementService } from "@app/domains/platform/access-control/ce/testing/in-memory-group-management-service";
import { Meter } from "@app/domains/platform/license/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { OrgPermissionGroupActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { buildOrganizations } from "@app/domains/platform/organizations/ce/testing/build-organizations";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { ActorType } from "@app/lib/auth/actor-types";

import { InMemoryUserStore } from "../../../ce/testing/in-memory-user-store";
import { TUserGroupMembershipStores } from "../dependencies";
import { UserGroupMembershipService } from "./service";

const GROUP_MEMBERSHIP_REMOVED_EVENT = "com.infisical.organization.group-membership.removed.v1";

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
  const userStore = new InMemoryUserStore();
  const usageMeteringService = new FakeUsageMeteringService();
  const service = new UserGroupMembershipService(
    userStore,
    new InMemoryTransactionRunner<TUserGroupMembershipStores>(userStore, (locks) => ({ userStore, locks })),
    orgPermissionService,
    groupManagementService,
    accessControl.groupMemberService,
    usageMeteringService,
    new FakeOrganizationsService(),
    { managesGroupMemberships: async () => managedByOidc, findEmailsRefusedByOidc: async () => [] }
  );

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
  const groupRef = { id: group.id, orgId: org.id, rootOrgId: org.id, slug: group.slug };
  const orgUser = async ({ isAccepted = true }: { isAccepted?: boolean } = {}) => {
    const user = userStore.add({ isAccepted });
    await accessControl.seed.membership({ scope: AccessScope.Organization, orgId: org.id, actor: { userId: user.id } });
    return user;
  };
  const members = async (userIds: string[]) =>
    (
      await accessControl.groupMemberService.findMembers({
        groupId: group.id,
        actors: userIds.map((id) => Actor.user(id))
      })
    ).map((member) => [member.actor.id, member.isPending]);
  const inTransaction = <T>(work: (tx: Parameters<typeof service.within>[0]) => Promise<T>) =>
    accessControl.transactionRunner.run(({ tx }) => work(tx));
  const emittedTypes = () => accessControl.eventEmitterService.emitted.map((event) => event.type);
  return {
    ...accessControl,
    service,
    userStore,
    org,
    group,
    groupRef,
    groupManagementService,
    actor,
    orgUser,
    members,
    inTransaction,
    emittedTypes,
    usageMeteringService
  };
};

describe("UserGroupMembershipService.addUserToGroup", () => {
  test("should add the user, emit the added event and meter the org", async () => {
    // Setup
    const { service, actor, group, org, orgUser, members, eventEmitterService, usageMeteringService } = await arrange();
    const user = await orgUser();

    // Action
    const result = await service.addUserToGroup({ actor: actor(), groupId: group.id, username: user.username });

    // Assert
    expect(result.user).toEqual({
      id: user.id,
      email: user.email,
      username: user.username,
      firstName: user.firstName,
      lastName: user.lastName
    });
    expect(result.group.id).toBe(group.id);
    expect(await members([user.id])).toEqual([[user.id, false]]);
    expect(eventEmitterService.emitted).toEqual([
      expect.objectContaining({
        type: GroupMembershipAddedEvent.type,
        data: { groupId: group.id, orgId: org.id, members: [{ actorType: ActorType.USER, actorId: user.id }] }
      })
    ]);
    expect(usageMeteringService.emitted).toEqual([
      [org.id, Meter.SecretIdentities],
      [org.id, Meter.PamIdentities]
    ]);
  });

  test("should add a user who has not finished signing up as a pending member, with no added event", async () => {
    // Setup
    const { service, actor, group, orgUser, members, emittedTypes } = await arrange();
    const user = await orgUser({ isAccepted: false });

    // Action
    await service.addUserToGroup({ actor: actor(), groupId: group.id, username: user.username });

    // Assert
    expect(await members([user.id])).toEqual([[user.id, true]]);
    expect(emittedTypes()).toEqual([]);
  });

  test("should refuse a user already in the group", async () => {
    // Setup
    const { service, actor, group, orgUser } = await arrange();
    const user = await orgUser();
    await service.addUserToGroup({ actor: actor(), groupId: group.id, username: user.username });

    // Action
    const result = service.addUserToGroup({ actor: actor(), groupId: group.id, username: user.username });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "User(s) are already part of the group the-group-slug" })
    );
  });

  test("should refuse a user outside the group's org", async () => {
    // Setup
    const { service, actor, group, userStore } = await arrange();
    const outsider = userStore.add();

    // Action
    const result = service.addUserToGroup({ actor: actor(), groupId: group.id, username: outsider.username });

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({ message: `User with id ${outsider.id} is not part of the organization` })
    );
  });

  test("should refuse an unknown group and an unknown username", async () => {
    // Setup
    const { service, actor, group } = await arrange();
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
  });

  test("should refuse when the org's OIDC config manages group memberships", async () => {
    // Setup
    const { service, actor, group, orgUser } = await arrange({ managedByOidc: true });
    const user = await orgUser();

    // Action
    const result = service.addUserToGroup({ actor: actor(), groupId: group.id, username: user.username });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "Cannot add user to group: OIDC group membership mapping is enabled - user must be assigned to this group in your OIDC provider."
      })
    );
  });

  test("should refuse an actor without group edit, and one adding to a group more privileged than themselves", async () => {
    // Setup
    const reader = await arrange({ groupActions: [OrgPermissionGroupActions.Read] });
    const editor = await arrange({
      groupActions: [OrgPermissionGroupActions.Edit],
      groupRole: OrgMembershipRole.Admin
    });
    const readerTarget = await reader.orgUser();
    const editorTarget = await editor.orgUser();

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
  });
});

describe("UserGroupMembershipService group ownership", () => {
  // Linking a group into a sub-org lends it the right to use the group, never to change who is in it.
  test.each(["addUserToGroup", "removeUserFromGroup"] as const)(
    "%s should refuse a group a parent organization owns, before it looks up the user or writes",
    async (method) => {
      // Setup
      const { service, actor, group, groupManagementService, userStore, orgUser, members } = await arrange();
      const user = await orgUser();
      const parentOrgId = randomUUID();
      const orgGroup = await groupManagementService.findOrgGroup({ orgId: group.orgId, groupId: group.id });
      vi.spyOn(groupManagementService, "findOrgGroup").mockResolvedValue({
        ...orgGroup!,
        group: { ...group, orgId: parentOrgId }
      });
      const findByUsername = vi.spyOn(userStore, "findByUsername");

      // Action
      const result = service[method]({ actor: actor(), groupId: group.id, username: user.username });

      // Assert
      await expect(result).rejects.toThrow(
        new PermissionDeniedError({
          message: `Group '${group.slug}' is owned by a parent organization. Its members must be managed from that organization.`
        })
      );
      await expect(result).rejects.not.toThrow(parentOrgId);
      expect(findByUsername).not.toHaveBeenCalled();
      expect(await members([user.id])).toEqual([]);
    }
  );
});

describe("UserGroupMembershipService.removeUserFromGroup", () => {
  test("should remove the user and emit the removed event", async () => {
    // Setup
    const { service, actor, group, org, orgUser, members, eventEmitterService } = await arrange();
    const user = await orgUser();
    await service.addUserToGroup({ actor: actor(), groupId: group.id, username: user.username });
    eventEmitterService.emitted.length = 0;

    // Action
    const result = await service.removeUserFromGroup({ actor: actor(), groupId: group.id, username: user.username });

    // Assert
    expect(result.user.id).toBe(user.id);
    expect(await members([user.id])).toEqual([]);
    expect(eventEmitterService.emitted).toEqual([
      expect.objectContaining({
        type: GROUP_MEMBERSHIP_REMOVED_EVENT,
        data: { groupId: group.id, orgIds: [org.id], members: [{ actorType: ActorType.USER, actorId: user.id }] }
      })
    ]);
  });

  test("should refuse a user who is not in the group", async () => {
    // Setup
    const { service, actor, group, orgUser } = await arrange();
    const user = await orgUser();

    // Action
    const result = service.removeUserFromGroup({ actor: actor(), groupId: group.id, username: user.username });

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({ message: "User(s) are not part of the group the-group-slug" })
    );
  });

  test("should refuse when the org's OIDC config manages group memberships", async () => {
    // Setup
    const { service, actor, group, orgUser } = await arrange({ managedByOidc: true });
    const user = await orgUser();

    // Action
    const result = service.removeUserFromGroup({ actor: actor(), groupId: group.id, username: user.username });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "Cannot remove user from group: OIDC group membership mapping is enabled - user must be removed from this group in your OIDC provider."
      })
    );
  });
});

describe("UserGroupMembershipService.within", () => {
  test("should leave out users already in the group, or not in it, when not strict", async () => {
    // Setup
    const { service, groupRef, orgUser, members, inTransaction } = await arrange();
    const [member, newcomer, pendingNewcomer] = [
      await orgUser(),
      await orgUser(),
      await orgUser({ isAccepted: false })
    ];
    await inTransaction((tx) => service.within(tx).addUsers({ group: groupRef, userIds: [member.id], strict: true }));

    // Action
    const added = await inTransaction((tx) =>
      service
        .within(tx)
        .addUsers({ group: groupRef, userIds: [member.id, newcomer.id, pendingNewcomer.id], strict: false })
    );
    const removed = await inTransaction((tx) =>
      service.within(tx).removeUsers({ group: groupRef, userIds: [member.id, newcomer.id], strict: false })
    );
    const removedAgain = await inTransaction((tx) =>
      service.within(tx).removeUsers({ group: groupRef, userIds: [member.id], strict: false })
    );

    // Assert
    expect(added.map((user) => user.id).sort()).toEqual([newcomer.id, pendingNewcomer.id].sort());
    expect(removed.map((user) => user.id).sort()).toEqual([member.id, newcomer.id].sort());
    expect(removedAgain).toEqual([]);
    expect(await members([member.id, newcomer.id, pendingNewcomer.id])).toEqual([[pendingNewcomer.id, true]]);
  });

  test("should refuse a user id with no account", async () => {
    // Setup
    const { service, groupRef, inTransaction } = await arrange();

    // Action
    const result = inTransaction((tx) =>
      service.within(tx).addUsers({ group: groupRef, userIds: [randomUUID()], strict: false })
    );

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "Members not found" }));
  });

  test("should do nothing, and meter nothing, for an empty list", async () => {
    // Setup
    const { service, groupRef, inTransaction, usageMeteringService, emittedTypes } = await arrange();

    // Action
    const added = await inTransaction((tx) =>
      service.within(tx).addUsers({ group: groupRef, userIds: [], strict: true })
    );

    // Assert
    expect(added).toEqual([]);
    expect(usageMeteringService.emitted).toEqual([]);
    expect(emittedTypes()).toEqual([]);
  });

  test("should meter the org only once the caller's transaction commits", async () => {
    // Setup
    const { service, groupRef, orgUser, members, inTransaction, usageMeteringService } = await arrange();
    const user = await orgUser();
    let meteredBeforeCommit: unknown[] = [];

    // Action
    const rolledBack = inTransaction(async (tx) => {
      await service.within(tx).addUsers({ group: groupRef, userIds: [user.id], strict: true });
      meteredBeforeCommit = [...usageMeteringService.emitted];
      throw new Error("caller failed after the add");
    });

    // Assert
    await expect(rolledBack).rejects.toThrow("caller failed after the add");
    expect(meteredBeforeCommit).toEqual([]);
    expect(usageMeteringService.emitted).toEqual([]);
    expect(await members([user.id])).toEqual([]);
  });
});
