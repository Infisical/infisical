import { randomUUID } from "node:crypto";

import { AccessScope, OrgMembershipStatus, TableName, TUsersInsert } from "@app/db/schemas";
import { singleStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";

import { UserStore } from "../../data-access/user-store";
import { TUserStores } from "../dependencies";
import { OrphanSweepService, TOrphanSweepConfig } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const DAY = 24 * 60 * 60 * 1000;

describe("OrphanSweepService on Postgres", () => {
  const h = setupIntegration();

  const buildService = (config?: TOrphanSweepConfig) =>
    new OrphanSweepService(
      new TransactionRunner<TUserStores>(h.db, (trx, locks) => ({
        userStore: new UserStore(singleStoreConnection(trx)),
        locks
      })),
      accessControlServices(h.db).membershipService,
      config
    );

  const orphan = async (id?: string) => {
    const overrides: Partial<TUsersInsert> & { id?: string; updatedAt?: Date } = {
      ...(id ? { id } : {}),
      isAccepted: false,
      hashedPassword: null,
      updatedAt: new Date(Date.now() - 30 * DAY)
    };
    return (await h.factories.user(overrides)).id;
  };

  const membershipRow = async (userId: string) => ({
    scope: AccessScope.Organization,
    scopeOrgId: (await h.factories.organization()).id,
    actorUserId: userId,
    status: OrgMembershipStatus.Invited,
    isActive: true
  });

  const exists = async (table: TableName, where: Record<string, string>) =>
    Boolean(await h.db(table).where(where).first());

  test("should keep an account whose membership is being inserted while the sweep runs, with its membership", async () => {
    // Setup
    const userId = await orphan();
    const row = await membershipRow(userId);
    const inviting = await h.db.transaction();
    await inviting(TableName.Membership).insert(row);

    // Action
    const outcome = await Promise.race([
      buildService().sweep(),
      new Promise<"blocked">((resolve) => {
        setTimeout(() => resolve("blocked"), 5000);
      })
    ]);
    await inviting.commit();

    // Assert
    expect(outcome).not.toBe("blocked");
    expect(await exists(TableName.Users, { id: userId })).toBe(true);
    expect(await exists(TableName.Membership, { actorUserId: userId })).toBe(true);
  });

  test("should delete an orphan and keep accounts with a membership, a group membership or a pending one", async () => {
    // Setup
    const [swept, member, groupMember, pendingGroupMember] = await Promise.all([
      orphan(),
      orphan(),
      orphan(),
      orphan()
    ]);
    await h.db(TableName.Membership).insert(await membershipRow(member));
    const org = await h.factories.organization();
    const [group] = await h
      .db(TableName.Groups)
      .insert({ orgId: org.id, name: `group-${randomUUID()}`, slug: `group-${randomUUID()}` })
      .returning("id");
    await h.db(TableName.UserGroupMembership).insert([
      { groupId: group.id, userId: groupMember, isPending: false },
      { groupId: group.id, userId: pendingGroupMember, isPending: true }
    ]);

    // Action
    await buildService().sweep();

    // Assert
    expect(await exists(TableName.Users, { id: swept })).toBe(false);
    const kept = await Promise.all(
      [member, groupMember, pendingGroupMember].map((userId) => exists(TableName.Users, { id: userId }))
    );
    expect(kept).toEqual([true, true, true]);
  });

  test("should page past more invited accounts than a batch holds to reach an orphan", async () => {
    // Setup
    const prefix = "00000000";
    const invited = await Promise.all(
      [1, 2, 3].map((n) => orphan(`${prefix}-0000-4000-8000-${randomUUID().slice(-11)}${n}`))
    );
    await h.db(TableName.Membership).insert(await Promise.all(invited.map(membershipRow)));
    const last = await orphan(`ffffffff-ffff-4fff-8fff-${randomUUID().slice(-12)}`);

    // Action
    await buildService({ batchSize: 2, maxDeleted: 1000 }).sweep();

    // Assert
    expect(await exists(TableName.Users, { id: last })).toBe(false);
    expect(await Promise.all(invited.map((userId) => exists(TableName.Users, { id: userId })))).toEqual([
      true,
      true,
      true
    ]);
  });
});
