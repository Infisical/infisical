import type { Knex } from "knex";

// Resolves once another connection waits on a lock `holder` has, so a test never has to guess with a sleep.
export const waitForBlockedBy = async (db: Knex, holder: Knex) => {
  const {
    rows: [{ pid }]
  } = await holder.raw<{ rows: { pid: number }[] }>("SELECT pg_backend_pid() AS pid");
  await vi.waitFor(
    async () => {
      const { rows } = await db.raw<{ rows: unknown[] }>(
        "SELECT 1 FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid))",
        [pid]
      );
      expect(rows.length).toBeGreaterThan(0);
    },
    { timeout: 10_000 }
  );
};
