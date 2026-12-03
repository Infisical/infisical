import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";
import { setupIntegration, TIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { GroupMembershipAddedEvent } from "@app/domains/platform/access-control/ce/module";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { EventResultStatus, EventsModule, TEvent } from "@app/domains/platform/events/ce/module";
import { FakeUsageMeteringService } from "@app/domains/platform/license/ce/testing/fake-usage-metering-service";
import { ActorType } from "@app/lib/auth/actor-types";

import { UserAccountsEeModule } from "../../module";

const build = (h: TIntegration, eventEmitterService?: EventsModule["eventEmitterService"]) => {
  const { groupMemberService } = accessControlServices(h.db, eventEmitterService);
  return new UserAccountsEeModule({
    db: h.db,
    orgPermissionService: {} as never,
    groupManagementService: {} as never,
    groupMemberService,
    usageMeteringService: new FakeUsageMeteringService(),
    organizationsService: { resolveRootOrgId: async (orgId: string) => orgId },
    ssoDirectory: { managesGroupMemberships: async () => false }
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

describe("UserGroupMembershipService on Postgres", () => {
  const h = setupIntegration();

  test("should add accepted users as members and the rest as pending, in the caller's transaction", async () => {
    // Setup
    const service = build(h);
    const { groupRef, orgUser, rows } = await arrange(h);
    const accepted = await orgUser();
    const invited = await orgUser({ isAccepted: false });

    // Action
    const added = await h.db.transaction((trx) =>
      service
        .within(sealKnexTransaction(trx))
        .addUsers({ group: groupRef, userIds: [accepted.id, invited.id], strict: true })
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

  test("should roll back the whole strict add when one user is already in the group", async () => {
    // Setup
    const service = build(h);
    const { group, groupRef, orgUser, rows } = await arrange(h);
    const member = await orgUser();
    const newcomer = await orgUser();
    await h.db(TableName.UserGroupMembership).insert({ groupId: group.id, userId: member.id, isPending: false });

    // Action
    const result = h.db.transaction((trx) =>
      service
        .within(sealKnexTransaction(trx))
        .addUsers({ group: groupRef, userIds: [member.id, newcomer.id], strict: true })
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
    const events = new EventsModule({
      db: h.db,
      queueService: {} as never,
      cronJob: {} as never,
      isSecondaryInstance: false,
      isGeneralWorkerRunModeEnabled: false,
      isTelemetryEnabled: false
    });
    const delivered: TEvent[] = [];
    const consumerName = `group-join-probe-${randomUUID()}`;
    events.registerConsumer({
      name: consumerName,
      dataSchema: GroupMembershipAddedEvent.data,
      subscribesTo: (type) => type === GroupMembershipAddedEvent.type,
      handle: async (batch) => {
        delivered.push(...batch);
        return batch.map((event) => ({ id: event.id, status: EventResultStatus.Delivered }));
      }
    });
    const service = build(h, events.eventEmitterService);
    const { org, group, groupRef, orgUser } = await arrange(h);
    const accepted = await orgUser();
    const invited = await orgUser({ isAccepted: false });

    // Action
    await h.db.transaction((trx) =>
      service
        .within(sealKnexTransaction(trx))
        .addUsers({ group: groupRef, userIds: [accepted.id, invited.id], strict: true })
    );
    const beforeDrain = delivered.length;
    await events.eventDeliveryService.drain(consumerName);

    // Assert
    expect(beforeDrain).toBe(0);
    expect(delivered.map((event) => [event.type, event.data])).toEqual([
      [
        GroupMembershipAddedEvent.type,
        { groupId: group.id, orgId: org.id, members: [{ actorType: ActorType.USER, actorId: accepted.id }] }
      ]
    ]);
  });
});
