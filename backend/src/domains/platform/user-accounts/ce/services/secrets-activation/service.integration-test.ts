import { Knex } from "knex";

import { AccessScope, OrgMembershipStatus, TableName } from "@app/db/schemas";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { SecretsActivationStore } from "../../data-access/secrets-activation-store";
import { UserStore } from "../../data-access/user-store";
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

const canInvite = { getOrgPermission: async () => ({ can: () => true }) } as unknown as TOrgPermissionService;

describe("SecretsActivationService on Postgres", () => {
  const h = setupIntegration();

  const buildService = (organizationsService: FakeOrganizationsService, orgMaxMembers = 5) =>
    new SecretsActivationService(
      new TransactionRunner<TSecretsActivationStores>(h.db, (trx, locks) => ({
        secretsActivationStore: new SecretsActivationStore(singleStoreConnection(trx)),
        locks
      })),
      canInvite,
      organizationsService,
      accessControlServices(h.db).membershipService,
      new UserStore(poolStoreConnection(h.db)),
      { orgMaxAgeMonths: 3, orgMaxMembers }
    );

  const addMembers = async (orgId: string, users: { id: string }[], status = OrgMembershipStatus.Accepted) =>
    h.db(TableName.Membership).insert(
      users.map((user) => ({
        scope: AccessScope.Organization,
        scopeOrgId: orgId,
        actorUserId: user.id,
        status,
        isActive: true
      }))
    );

  const oldOrg = async () => {
    const org = await h.factories.organization();
    const organizationsService = new FakeOrganizationsService();
    organizationsService.createdAt.set(org.id, new Date(Date.now() - 200 * DAY));
    return { org, organizationsService };
  };

  const checkAs = (service: SecretsActivationService, orgId: string, userId: string) =>
    service.checkStatus({
      actor: actorContext({ principal: userPrincipal({ id: userId }), org: actorOrg({ id: orgId }) })
    });

  test("should not count ghost users or invitations toward an old org's size", async () => {
    // Setup
    const { org, organizationsService } = await oldOrg();
    const members = await Promise.all([1, 2, 3, 4].map(() => h.factories.user()));
    const ghosts = await Promise.all([1, 2].map(() => h.factories.user({ isGhost: true })));
    await addMembers(org.id, [...members, ...ghosts]);
    await addMembers(org.id, [await h.factories.user()], OrgMembershipStatus.Invited);

    // Action
    const status = await checkAs(buildService(organizationsService), org.id, members[0].id);

    // Assert
    expect(status).toMatchObject({ shouldShowActivation: true, stage: "FIRST_SECRET" });
  });

  test("should find an old org large enough past ghosts spread over several pages", async () => {
    // Setup
    const { org, organizationsService } = await oldOrg();
    const ghosts = await Promise.all(Array.from({ length: 150 }, () => h.factories.user({ isGhost: true })));
    const members = await Promise.all([1, 2].map(() => h.factories.user()));
    await addMembers(org.id, [...ghosts, ...members]);

    // Action
    const large = await checkAs(buildService(organizationsService, 2), org.id, members[0].id);
    const small = await checkAs(buildService(organizationsService, 3), org.id, members[1].id);

    // Assert
    expect(large.shouldShowActivation).toBe(false);
    expect(small.shouldShowActivation).toBe(true);
  });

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
    organizationsService.createdAt.set(org.id, new Date());
    const service = buildService(organizationsService);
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
