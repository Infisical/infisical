import { Knex } from "knex";

import { TableName } from "@app/db/schemas";
import { singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { SecretsActivationStore } from "../../data-access/secrets-activation-store";
import { TSecretsActivationStores } from "../dependencies";
import { SecretsActivationService } from "./service";

const DAY = 24 * 60 * 60 * 1000;

// Polls pg_locks until enough sessions wait on a lock, so the test knows both checks are blocked rather than guessing
// with a sleep.
const waitForLockWaiters = async (db: Knex, count: number) => {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const waiting: { rows: { count: string }[] } = await db.raw(
      "SELECT count(*) FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')"
    );
    if (Number(waiting.rows[0].count) >= count) return;
  }
  throw new Error(`Fewer than ${count} sessions waited on a row lock`);
};

describe("SecretsActivationService on Postgres", () => {
  const h = setupIntegration();

  test("should stamp the three-day stage once when two checks race", async () => {
    // Setup
    const org = await h.factories.organization();
    const user = await h.factories.user();
    await h.db(TableName.UserSecretActivation).insert({
      userId: user.id,
      orgId: org.id,
      firstSecretCreatedAt: new Date(Date.now() - 4 * DAY)
    });
    const organizationsService = new FakeOrganizationsService();
    organizationsService.ageAndMembers.set(org.id, { createdAt: new Date(), memberCount: 1 });
    const canInvite = { getOrgPermission: async () => ({ can: () => true }) } as unknown as TOrgPermissionService;
    const service = new SecretsActivationService(
      new TransactionRunner<TSecretsActivationStores>(h.db, (trx, locks) => ({
        secretsActivationStore: new SecretsActivationStore(singleStoreConnection(trx)),
        locks
      })),
      canInvite,
      organizationsService,
      { orgMaxAgeMonths: 3, orgMaxMembers: 5 }
    );
    const actor = actorContext({ principal: userPrincipal({ id: user.id }), org: actorOrg({ id: org.id }) });

    const holder = await h.db.transaction();
    await holder(TableName.UserSecretActivation).where({ userId: user.id, orgId: org.id }).forUpdate().first();

    // Action
    const racing = Promise.all([service.checkStatus({ actor }), service.checkStatus({ actor })]);
    await waitForLockWaiters(h.db, 2);
    await holder.commit();
    const statuses = await racing;

    // Assert
    expect(statuses.map((status) => status.stage).sort()).toEqual(["THREE_DAYS", null].sort());
    const [row] = await h.db(TableName.UserSecretActivation).where({ userId: user.id, orgId: org.id });
    expect(row.returnedAfterThreeDaysAt).toEqual(
      statuses.find((status) => status.stage === "THREE_DAYS")?.activation?.returnedAfterThreeDaysAt
    );
  });
});
