import { FakeAlertRecipientService } from "@app/domains/platform/alerting/ce/testing/fake-alert-recipient-service";
import { EventResultStatus, TEvent } from "@app/domains/platform/events/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { GROUP_MEMBERSHIP_REMOVED_EVENT, ORG_MEMBERSHIP_REMOVED_EVENT } from "@app/services/org/org-membership-events";

import {
  groupExitAlertRecipientCleanupConsumerFactory,
  groupExitPamSessionCleanupConsumerFactory,
  TOrgAccessLockDeps
} from "./group-exit-cleanup-consumers";
import { ACTORS_PER_CLEANUP_TX, groupExitConsumerFactory } from "./group-exit-consumer";

vi.mock("@app/lib/logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  initLogger: () => {}
}));

const terminatePamSessionsLosingGroupAccess = vi.hoisted(() => vi.fn());
vi.mock("@app/ee/services/pam-session/pam-session-access-fns", () => ({ terminatePamSessionsLosingGroupAccess }));

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const ORG_ID = uuid(1);
const SUB_ORG_ID = uuid(2);
const ROOT_ORG_ID = uuid(3);
const GROUP_ID = uuid(30);
const USER_ID = uuid(10);
const IDENTITY_ID = uuid(20);

const makeEvent = (type: string, data: Record<string, unknown>, id = uuid(9000)): TEvent => ({
  specversion: "1.0",
  id,
  source: "infisical",
  type,
  time: new Date().toISOString(),
  data,
  isFinalAttempt: false
});

const groupExit = (members = [{ actorType: ActorType.USER, actorId: USER_ID }], orgIds = [ORG_ID, SUB_ORG_ID]) =>
  makeEvent(GROUP_MEMBERSHIP_REMOVED_EVENT, { groupId: GROUP_ID, orgIds, members });

const lockDeps = () => {
  // executionPromise marks it a Knex transaction, which sealKnexTransaction requires.
  const tx = { raw: vi.fn().mockResolvedValue(undefined), executionPromise: Promise.resolve() };
  const lockOrgAccess = vi.fn().mockResolvedValue(undefined);
  const transaction = vi.fn(async (cb: (trx: unknown) => Promise<unknown>) => cb(tx));
  return {
    tx,
    lockOrgAccess,
    transaction,
    orgDAL: {
      primaryNode: vi.fn(() => ({ node: "primary" })),
      findById: vi.fn(async (id: string) => ({ id, rootOrgId: id === SUB_ORG_ID ? ROOT_ORG_ID : null })),
      transaction
    } as unknown as TOrgAccessLockDeps["orgDAL"],
    membershipService: {
      within: vi.fn(() => ({ lockOrgAccess }))
    } as unknown as TOrgAccessLockDeps["membershipService"]
  };
};

describe("groupExitConsumerFactory", () => {
  test("should subscribe to the group membership and org membership removals only", () => {
    // Setup
    const consumer = groupExitConsumerFactory({ name: "test", cleanupOrg: vi.fn() });

    // Action
    const subscribed = [GROUP_MEMBERSHIP_REMOVED_EVENT, ORG_MEMBERSHIP_REMOVED_EVENT, "other"].map((type) =>
      consumer.subscribesTo(type)
    );

    // Assert
    expect(subscribed).toEqual([true, true, false]);
  });

  test("should clean up each org the group reached, in actor batches, split by kind", async () => {
    // Setup
    const cleanupOrg = vi.fn().mockResolvedValue(undefined);
    const consumer = groupExitConsumerFactory({ name: "test", cleanupOrg });
    const users = Array.from({ length: ACTORS_PER_CLEANUP_TX }, (_, index) => ({
      actorType: ActorType.USER,
      actorId: uuid(100 + index)
    }));

    // Action
    const [result] = await consumer.handle([
      groupExit([...users, { actorType: ActorType.IDENTITY, actorId: IDENTITY_ID }], [ORG_ID])
    ]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Delivered);
    expect(cleanupOrg.mock.calls).toEqual([
      [ORG_ID, { userIds: users.map((user) => user.actorId), identityIds: [] }],
      [ORG_ID, { userIds: [], identityIds: [IDENTITY_ID] }]
    ]);
  });

  test("should clean up the one org of an org membership removal", async () => {
    // Setup
    const cleanupOrg = vi.fn().mockResolvedValue(undefined);
    const consumer = groupExitConsumerFactory({ name: "test", cleanupOrg });

    // Action
    await consumer.handle([
      makeEvent(ORG_MEMBERSHIP_REMOVED_EVENT, { orgId: ORG_ID, actorType: ActorType.IDENTITY, actorId: IDENTITY_ID })
    ]);

    // Assert
    expect(cleanupOrg.mock.calls).toEqual([[ORG_ID, { userIds: [], identityIds: [IDENTITY_ID] }]]);
  });

  test("should retry when one org fails, after still cleaning up the others", async () => {
    // Setup
    const cleanupOrg = vi.fn(async (orgId: string) => {
      if (orgId === ORG_ID) throw new Error("lock timeout");
    });
    const consumer = groupExitConsumerFactory({ name: "test", cleanupOrg });

    // Action
    const [result] = await consumer.handle([groupExit()]);

    // Assert
    expect(cleanupOrg).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ id: uuid(9000), status: EventResultStatus.Retry, error: `org ${ORG_ID}: lock timeout` });
  });

  test("should fail an unreadable event without retrying it", async () => {
    // Setup
    const cleanupOrg = vi.fn();
    const consumer = groupExitConsumerFactory({ name: "test", cleanupOrg });

    // Action
    const [result] = await consumer.handle([makeEvent(GROUP_MEMBERSHIP_REMOVED_EVENT, { groupId: GROUP_ID })]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Failed);
    expect(cleanupOrg).not.toHaveBeenCalled();
  });
});

describe("groupExitAlertRecipientCleanupConsumerFactory", () => {
  test("should prune the users' recipient slots under their org-access locks, taken at the org's root", async () => {
    // Setup
    const deps = lockDeps();
    const alertRecipientService = new FakeAlertRecipientService();
    const consumer = groupExitAlertRecipientCleanupConsumerFactory({ ...deps, alertRecipientService });

    // Action
    await consumer.handle([groupExit(undefined, [SUB_ORG_ID])]);

    // Assert
    expect(deps.lockOrgAccess).toHaveBeenCalledWith({ rootOrgId: ROOT_ORG_ID, actorIds: [USER_ID] });
    expect(alertRecipientService.pruned).toMatchObject([{ userIds: [USER_ID] }]);
    expect(alertRecipientService.pruned[0].transaction).not.toBeNull();
  });

  test("should do nothing for identities, which are never alert recipients", async () => {
    // Setup
    const deps = lockDeps();
    const alertRecipientService = new FakeAlertRecipientService();
    const consumer = groupExitAlertRecipientCleanupConsumerFactory({ ...deps, alertRecipientService });

    // Action
    await consumer.handle([groupExit([{ actorType: ActorType.IDENTITY, actorId: IDENTITY_ID }], [ORG_ID])]);

    // Assert
    expect(deps.transaction).not.toHaveBeenCalled();
    expect(alertRecipientService.pruned).toHaveLength(0);
  });
});

describe("groupExitPamSessionCleanupConsumerFactory", () => {
  test("should send the session cancellations only after the termination committed", async () => {
    // Setup
    const deps = lockDeps();
    const order: string[] = [];
    deps.transaction.mockImplementation(async (cb: (trx: unknown) => Promise<unknown>) => {
      const result = await cb(deps.tx);
      order.push("commit");
      return result;
    });
    terminatePamSessionsLosingGroupAccess.mockResolvedValue(() => order.push("cancel"));
    const consumer = groupExitPamSessionCleanupConsumerFactory({
      ...deps,
      pamPermissionService: { within: vi.fn() },
      pamAccountDAL: { find: vi.fn() },
      pamSessionDAL: { find: vi.fn(), update: vi.fn() },
      userDAL: { findById: vi.fn() },
      gatewayConnectionService: { getPAMConnectionDetails: vi.fn(), withProxy: vi.fn() },
      eventBusService: { publish: vi.fn() }
    });

    // Action
    const [result] = await consumer.handle([
      groupExit(
        [
          { actorType: ActorType.USER, actorId: USER_ID },
          { actorType: ActorType.IDENTITY, actorId: IDENTITY_ID }
        ],
        [ORG_ID]
      )
    ]);

    // Assert
    expect(result.status).toBe(EventResultStatus.Delivered);
    expect(terminatePamSessionsLosingGroupAccess).toHaveBeenCalledWith(
      expect.objectContaining({ userIds: [USER_ID], identityIds: [IDENTITY_ID], tx: deps.tx })
    );
    expect(order).toEqual(["commit", "cancel"]);
  });
});
