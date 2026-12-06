import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipRole } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { GroupMembershipAddedEvent } from "@app/domains/platform/access-control/ce/module";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { InMemoryGroupManagementService } from "@app/domains/platform/access-control/ce/testing/in-memory-group-management-service";
import { Meter } from "@app/domains/platform/license/ce/module";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { actorOrg } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { ActorType } from "@app/lib/auth/actor-types";

import { InMemoryUserStore } from "../../../ce/testing/in-memory-user-store";
import { TUserGroupMembershipStores } from "../dependencies";
import { UserGroupMembershipService } from "./service";

const GROUP_MEMBERSHIP_REMOVED_EVENT = "com.infisical.organization.group-membership.removed.v1";

const arrange = async () => {
  const accessControl = buildAccessControl();
  const org = actorOrg();
  const groupManagementService = new InMemoryGroupManagementService(accessControl.grantStore);
  const userStore = new InMemoryUserStore();
  const usageMeteringService = new FakeUsageMeteringService();
  const service = new UserGroupMembershipService(
    new InMemoryTransactionRunner<TUserGroupMembershipStores>(userStore, (locks) => ({ userStore, locks })),
    accessControl.groupMemberService,
    usageMeteringService,
    new FakeOrganizationsService()
  );

  const group = await groupManagementService.createGroup({
    orgId: org.id,
    name: "the-group",
    slug: "the-group-slug",
    role: { slug: OrgMembershipRole.Member, customRoleId: null }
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
    orgUser,
    members,
    inTransaction,
    emittedTypes,
    usageMeteringService
  };
};

describe("UserGroupMembershipService.addUsers", () => {
  test("should add the user, emit the added event and meter the org", async () => {
    // Setup
    const { service, groupRef, group, org, orgUser, members, eventEmitterService, usageMeteringService } =
      await arrange();
    const user = await orgUser();

    // Action
    const added = await service.addUsers({ group: groupRef, userIds: [user.id], strict: true });

    // Assert
    expect(added.map(({ id }) => id)).toEqual([user.id]);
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
    const { service, groupRef, orgUser, members, emittedTypes } = await arrange();
    const user = await orgUser({ isAccepted: false });

    // Action
    await service.addUsers({ group: groupRef, userIds: [user.id], strict: true });

    // Assert
    expect(await members([user.id])).toEqual([[user.id, true]]);
    expect(emittedTypes()).toEqual([]);
  });

  test("should refuse a user already in the group", async () => {
    // Setup
    const { service, groupRef, orgUser } = await arrange();
    const user = await orgUser();
    await service.addUsers({ group: groupRef, userIds: [user.id], strict: true });

    // Action
    const result = service.addUsers({ group: groupRef, userIds: [user.id], strict: true });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "User(s) are already part of the group the-group-slug" })
    );
  });

  test("should refuse a user outside the group's org", async () => {
    // Setup
    const { service, groupRef, userStore } = await arrange();
    const outsider = userStore.add();

    // Action
    const result = service.addUsers({ group: groupRef, userIds: [outsider.id], strict: true });

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({ message: `User with id ${outsider.id} is not part of the organization` })
    );
  });
});

describe("UserGroupMembershipService.removeUsers", () => {
  test("should remove the user and emit the removed event", async () => {
    // Setup
    const { service, groupRef, group, org, orgUser, members, eventEmitterService } = await arrange();
    const user = await orgUser();
    await service.addUsers({ group: groupRef, userIds: [user.id], strict: true });
    eventEmitterService.emitted.length = 0;

    // Action
    const removed = await service.removeUsers({ group: groupRef, userIds: [user.id], strict: true });

    // Assert
    expect(removed.map(({ id }) => id)).toEqual([user.id]);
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
    const { service, groupRef, orgUser } = await arrange();
    const user = await orgUser();

    // Action
    const result = service.removeUsers({ group: groupRef, userIds: [user.id], strict: true });

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({ message: "User(s) are not part of the group the-group-slug" })
    );
  });
});

describe("UserGroupMembershipService.applyUserGroupChanges", () => {
  test("should apply the adds and removes in the order given", async () => {
    // Setup
    const { service, groupRef, orgUser, members } = await arrange();
    const joining = await orgUser();
    const leaving = await orgUser();
    await service.addUsers({ group: groupRef, userIds: [leaving.id], strict: true });

    // Action
    await service.applyUserGroupChanges([
      { action: "add", group: groupRef, userIds: [joining.id], strict: true },
      { action: "remove", group: groupRef, userIds: [leaving.id], strict: true }
    ]);

    // Assert
    expect(await members([joining.id, leaving.id])).toEqual([[joining.id, false]]);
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
