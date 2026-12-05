import { InMemoryUserStore } from "../../testing/in-memory-user-store";
import { OrphanSweepService } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const DAY = 24 * 60 * 60 * 1000;

describe("OrphanSweepService.sweep", () => {
  test("should delete orphans older than the grace period and keep newer ones", async () => {
    // Setup
    const userStore = new InMemoryUserStore();
    const now = new Date("2026-06-15T00:00:00Z");
    const stale = userStore.add({ isAccepted: false, updatedAt: new Date(now.getTime() - 8 * DAY) });
    const fresh = userStore.add({ isAccepted: false, updatedAt: new Date(now.getTime() - 6 * DAY) });
    const member = userStore.add({ isAccepted: false, updatedAt: new Date(now.getTime() - 8 * DAY) });
    userStore.membershipHolders.add(member.id);

    // Action
    const result = await new OrphanSweepService(userStore).sweep(now);

    // Assert
    expect(result).toEqual({ deleted: 1 });
    expect(await userStore.findById(stale.id)).toBeNull();
    expect(await userStore.findById(fresh.id)).not.toBeNull();
    expect(await userStore.findById(member.id)).not.toBeNull();
  });

  test("should keep deleting in batches until a batch comes back short", async () => {
    // Setup
    const deleteOrphans = vi.fn().mockResolvedValueOnce(1000).mockResolvedValueOnce(1000).mockResolvedValueOnce(3);
    const now = new Date("2026-06-15T00:00:00Z");

    // Action
    const result = await new OrphanSweepService({ deleteOrphans }).sweep(now);

    // Assert
    expect(result).toEqual({ deleted: 2003 });
    expect(deleteOrphans).toHaveBeenCalledTimes(3);
    expect(deleteOrphans).toHaveBeenCalledWith({ updatedBefore: new Date(now.getTime() - 7 * DAY), limit: 1000 });
  });

  test("should stop after its batch limit and leave the rest for the next run", async () => {
    // Setup
    const deleteOrphans = vi.fn().mockResolvedValue(1000);

    // Action
    const result = await new OrphanSweepService({ deleteOrphans }).sweep();

    // Assert
    expect(deleteOrphans).toHaveBeenCalledTimes(50);
    expect(result).toEqual({ deleted: 50_000 });
  });
});
