import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { setupIntegration, TIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner, TTransaction } from "@app/domains/lib/transactions";
import {
  GROUP_MEMBERSHIP_REMOVED_EVENT,
  GroupMembershipAddedEvent,
  GroupMembershipRemovedPayloadSchema
} from "@app/domains/platform/access-control/ce/module";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { EventResultStatus, EventsModule, TEvent, TEventConsumer } from "@app/domains/platform/events/ce/module";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { UserAccountsEeModule } from "../../module";

const build = (h: TIntegration, eventEmitterService?: EventsModule["eventEmitterService"]) => {
  const { groupMemberService } = accessControlServices(h.db, eventEmitterService);
  return new UserAccountsEeModule({
    db: h.db,
    groupMemberService,
    usageMeteringService: new FakeUsageMeteringService(),
    organizationsService: { resolveRootOrgId: async (orgId: string) => orgId } as unknown as TOrganizationsService
  }).userGroupMembershipService;
};

const arrange = async (h: TIntegration) => {
  const org = await h.factories.organization();
  const [group] = await h
    .db(TableName.Groups)
    .insert({ orgId: org.id, name: `group-${randomUUID()}`, slug: `group-${randomUUID()}` })
    .returning("*");
  const orgUser = async (overrides: { isAccepted?: boolean } = {}) => {
    const user = await h.factories.user(overrides);
    await h.factories.orgMembership({ orgId: org.id, userId: user.id });
    return user;
  };
  const rows = async () =>
    (await h.db(TableName.UserGroupMembership).where({ groupId: group.id }).select("userId", "isPending")).sort(
      (a, b) => a.userId.localeCompare(b.userId)
    );
  return {
    org,
    group,
    groupRef: { id: group.id, orgId: org.id, rootOrgId: org.id, slug: group.slug as string },
    orgUser,
    rows
  };
};

// Records what a consumer of the given event would be handed, so a test sees exactly what the outbox delivers.
const probeEvents = (h: TIntegration, type: string, dataSchema: TEventConsumer["dataSchema"]) => {
  const events = new EventsModule({
    db: h.db,
    queueService: {} as never,
    cronJob: {} as never,
    isSecondaryInstance: false,
    isGeneralWorkerRunModeEnabled: false,
    isTelemetryEnabled: false
  });
  const delivered: TEvent[] = [];
  const name = `group-member-probe-${randomUUID()}`;
  events.registerConsumer({
    name,
    dataSchema,
    subscribesTo: (eventType) => eventType === type,
    handle: async (batch) => {
      delivered.push(...batch);
      return batch.map((event) => ({ id: event.id, status: EventResultStatus.Delivered }));
    }
  });
  return {
    eventEmitterService: events.eventEmitterService,
    delivered: () => delivered.map((event) => [event.type, event.data]),
    drain: () => events.eventDeliveryService.drain(name)
  };
};

describe("UserGroupMembershipService on Postgres", () => {
  const h = setupIntegration();
  // A domain transaction, as Federation's syncs pass: metering is queued on its afterCommit.
  const inTransaction = <T>(work: (tx: TTransaction) => Promise<T>) =>
    new TransactionRunner(h.db, (_trx, locks) => ({ locks })).run(({ tx }) => work(tx));

  test("should add accepted users as members and the rest as pending, in the caller's transaction", async () => {
    // Setup
    const service = build(h);
    const { groupRef, orgUser, rows } = await arrange(h);
    const accepted = await orgUser();
    const invited = await orgUser({ isAccepted: false });

    // Action
    const added = await inTransaction((tx) =>
      service.within(tx).addUsers({ group: groupRef, userIds: [accepted.id, invited.id], strict: true })
    );

    // Assert
    expect(added.map((user) => user.id).sort()).toEqual([accepted.id, invited.id].sort());
    expect(await rows()).toEqual(
      [
        { userId: accepted.id, isPending: false },
        { userId: invited.id, isPending: true }
      ].sort((a, b) => a.userId.localeCompare(b.userId))
    );
  });

  test("should add and remove users in a transaction of their own", async () => {
    // Setup
    const service = build(h);
    const { groupRef, orgUser, rows } = await arrange(h);
    const member = await orgUser();
    const leaving = await orgUser();
    await service.addUsers({ group: groupRef, userIds: [leaving.id], strict: true });

    // Action
    const added = await service.addUsers({ group: groupRef, userIds: [member.id], strict: true });
    const removed = await service.removeUsers({ group: groupRef, userIds: [leaving.id], strict: true });

    // Assert
    expect(added.map((user) => user.id)).toEqual([member.id]);
    expect(removed.map((user) => user.id)).toEqual([leaving.id]);
    expect(await rows()).toEqual([{ userId: member.id, isPending: false }]);
  });

  test("should apply a batch of changes in one transaction, rolling back the earlier ones when a later one is refused", async () => {
    // Setup
    const service = build(h);
    const { groupRef, orgUser, rows } = await arrange(h);
    const joining = await orgUser();
    const outsider = await orgUser();

    // Action
    const result = service.applyUserGroupChanges([
      { action: "add", group: groupRef, userIds: [joining.id], strict: true },
      { action: "remove", group: groupRef, userIds: [outsider.id], strict: true }
    ]);

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({ message: `User(s) are not part of the group ${groupRef.slug}` })
    );
    expect(await rows()).toEqual([]);
  });

  test("should roll back the whole strict add when one user is already in the group", async () => {
    // Setup
    const service = build(h);
    const { group, groupRef, orgUser, rows } = await arrange(h);
    const member = await orgUser();
    const newcomer = await orgUser();
    await h.db(TableName.UserGroupMembership).insert({ groupId: group.id, userId: member.id, isPending: false });

    // Action
    const result = inTransaction((tx) =>
      service.within(tx).addUsers({ group: groupRef, userIds: [member.id, newcomer.id], strict: true })
    );

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: `User(s) are already part of the group ${groupRef.slug}` })
    );
    expect(await rows()).toEqual([{ userId: member.id, isPending: false }]);
  });

  // The project key share for a legacy E2EE project waits for this delivery, so it has to be written with the add and
  // reach a consumer only once drained.
  test("should deliver the added event for the accepted users through the outbox, after the add commits", async () => {
    // Setup
    const probe = probeEvents(h, GroupMembershipAddedEvent.type, GroupMembershipAddedEvent.data);
    const service = build(h, probe.eventEmitterService);
    const { org, group, groupRef, orgUser } = await arrange(h);
    const accepted = await orgUser();
    const invited = await orgUser({ isAccepted: false });

    // Action
    await inTransaction((tx) =>
      service.within(tx).addUsers({ group: groupRef, userIds: [accepted.id, invited.id], strict: true })
    );
    const beforeDrain = probe.delivered();
    await probe.drain();

    // Assert
    expect(beforeDrain).toEqual([]);
    expect(probe.delivered()).toEqual([
      [
        GroupMembershipAddedEvent.type,
        { groupId: group.id, orgId: org.id, members: [{ actorType: ActorType.USER, actorId: accepted.id }] }
      ]
    ]);
  });

  // Privileges, legacy keys, Agent Vault values, alert recipients and PAM sessions are cleaned up by this delivery,
  // so it carries every removed user, pending ones included, and nothing when the removal rolls back.
  test("should deliver the removed event for every removed user through the outbox, and none for a rolled back removal", async () => {
    // Setup
    const probe = probeEvents(h, GROUP_MEMBERSHIP_REMOVED_EVENT, GroupMembershipRemovedPayloadSchema);
    const service = build(h, probe.eventEmitterService);
    const { org, group, groupRef, orgUser, rows } = await arrange(h);
    const accepted = await orgUser();
    const invited = await orgUser({ isAccepted: false });
    const outsider = await orgUser();
    await h.db(TableName.UserGroupMembership).insert([
      { groupId: group.id, userId: accepted.id, isPending: false },
      { groupId: group.id, userId: invited.id, isPending: true }
    ]);

    // Action
    const refused = inTransaction((tx) =>
      service.within(tx).removeUsers({ group: groupRef, userIds: [accepted.id, outsider.id], strict: true })
    );
    await expect(refused).rejects.toThrow(`User(s) are not part of the group ${groupRef.slug}`);
    await inTransaction((tx) =>
      service.within(tx).removeUsers({ group: groupRef, userIds: [accepted.id, invited.id], strict: true })
    );
    const beforeDrain = probe.delivered();
    await probe.drain();

    // Assert
    expect(beforeDrain).toEqual([]);
    expect(await rows()).toEqual([]);
    const delivered = probe.delivered();
    expect(delivered).toHaveLength(1);
    const [[type, data]] = delivered as [string, { groupId: string; orgIds: string[]; members: unknown[] }][];
    expect(type).toBe(GROUP_MEMBERSHIP_REMOVED_EVENT);
    expect(data.groupId).toBe(group.id);
    expect(data.orgIds).toEqual([org.id]);
    expect(data.members).toEqual(
      expect.arrayContaining([
        { actorType: ActorType.USER, actorId: accepted.id },
        { actorType: ActorType.USER, actorId: invited.id }
      ])
    );
    expect(data.members).toHaveLength(2);
  });
});
