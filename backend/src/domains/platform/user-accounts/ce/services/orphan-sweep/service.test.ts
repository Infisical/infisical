import { AccessScope, OrgMembershipStatus } from "@app/db/schemas";
import { InMemoryTransactionRunner } from "@app/domains/lib/transactions/testing/in-memory-transaction-runner";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";

import { InMemoryUserStore } from "../../testing/in-memory-user-store";
import { TUserStores } from "../dependencies";
import { OrphanSweepService, TOrphanSweepConfig } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-06-15T00:00:00Z");
const STALE = new Date(NOW.getTime() - 8 * DAY);

const arrange = (config?: TOrphanSweepConfig) => {
  const accessControl = buildAccessControl();
  const userStore = new InMemoryUserStore();
  const service = new OrphanSweepService(
    new InMemoryTransactionRunner<TUserStores>(userStore, (locks) => ({ userStore, locks })),
    accessControl.membershipService,
    config
  );
  const orphan = (id?: string) =>
    userStore.add({ ...(id ? { id } : {}), isAccepted: false, hashedPassword: null, updatedAt: STALE }).id;
  const invite = async (userId: string) =>
    accessControl.seed.membership({
      scope: AccessScope.Organization,
      orgId: "00000000-0000-0000-0000-0000000000aa",
      actor: { userId },
      status: OrgMembershipStatus.Invited
    });
  const exists = async (userId: string) => Boolean(await userStore.findById(userId));
  return { accessControl, userStore, service, orphan, invite, exists };
};

describe("OrphanSweepService.sweep", () => {
  test("should delete orphans older than the grace period and keep newer ones", async () => {
    // Setup
    const { userStore, service, orphan, exists } = arrange();
    const stale = orphan();
    const fresh = userStore.add({ isAccepted: false, updatedAt: new Date(NOW.getTime() - 6 * DAY) }).id;

    // Action
    const result = await service.sweep(NOW);

    // Assert
    expect(result).toEqual({ deleted: 1 });
    expect([await exists(stale), await exists(fresh)]).toEqual([false, true]);
  });

  test("should keep accounts holding a membership, a group membership or a pending one", async () => {
    // Setup
    const { accessControl, service, orphan, invite, exists } = arrange();
    const [member, groupMember, pendingGroupMember, swept] = [orphan(), orphan(), orphan(), orphan()];
    await invite(member);
    const { id: groupId } = await accessControl.seed.group({ orgId: "00000000-0000-0000-0000-0000000000aa" });
    await accessControl.seed.groupMember({ groupId, userId: groupMember });
    await accessControl.seed.groupMember({ groupId, userId: pendingGroupMember, isPending: true });

    // Action
    const result = await service.sweep(NOW);

    // Assert
    expect(result).toEqual({ deleted: 1 });
    expect(await exists(swept)).toBe(false);
    expect([await exists(member), await exists(groupMember), await exists(pendingGroupMember)]).toEqual([
      true,
      true,
      true
    ]);
  });

  test("should page past more invited accounts than a batch holds to reach an orphan", async () => {
    // Setup
    const { service, orphan, invite, exists } = arrange({ batchSize: 2, maxDeleted: 100 });
    const invited = [1, 2, 3].map((n) => orphan(`00000000-0000-0000-0000-00000000000${n}`));
    await Promise.all(invited.map(invite));
    const last = orphan("ffffffff-ffff-ffff-ffff-ffffffffffff");

    // Action
    const result = await service.sweep(NOW);

    // Assert
    expect(result).toEqual({ deleted: 1 });
    expect(await exists(last)).toBe(false);
  });

  test("should stop once a run deletes its limit and leave the rest for the next run", async () => {
    // Setup
    const { userStore, service, orphan } = arrange({ batchSize: 2, maxDeleted: 4 });
    const ids = [1, 2, 3, 4, 5].map(() => orphan());

    // Action
    const first = await service.sweep(NOW);
    const remaining = await userStore.listByIds(ids);
    const second = await service.sweep(NOW);

    // Assert
    expect(first).toEqual({ deleted: 4 });
    expect(remaining).toHaveLength(1);
    expect(second).toEqual({ deleted: 1 });
  });
});
