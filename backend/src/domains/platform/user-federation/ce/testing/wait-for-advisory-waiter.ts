import { Knex } from "knex";

// Polls pg_locks until a session waits on the advisory key, so a test knows the lock is contended rather than
// guessing with a sleep. Fails when nothing waits within the attempts.
export const waitForAdvisoryWaiter = async (db: Knex, key: number) => {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const waiting: { rows: unknown[] } = await db.raw(
      `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = (?::bigint & x'ffffffff'::bigint)`,
      [key]
    );
    if (waiting.rows.length) return;
  }
  throw new Error(`Nothing waited on advisory lock ${key}`);
};
