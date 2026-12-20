import { randomUUID } from "node:crypto";

import type { Knex } from "knex";

import { setupIntegration } from "@app/domains/lib/testing/integration";
import { pgAdvisoryLockHashText } from "@app/lib/crypto/hashtext";

import { PostgresAuditLogSettingsLocks } from "./audit-log-settings-locks";

// Polls pg_locks until a session waits on the advisory key, instead of guessing with a sleep.
const waitForAdvisoryWaiter = async (db: Knex, key: number) => {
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

describe("PostgresAuditLogSettingsLocks.settingsUpdate", () => {
  const h = setupIntegration();

  test("should hold off a previous release's pod updating the same scope's settings", async () => {
    // Setup
    const scopeId = randomUUID();
    const previousReleaseKey = pgAdvisoryLockHashText(`audit-log-settings-update:${scopeId}`);
    const domain = await h.db.transaction();
    await new PostgresAuditLogSettingsLocks(domain).settingsUpdate(scopeId);
    const previousRelease = await h.db.transaction();
    let acquired = false;

    // Action
    const locking = previousRelease.raw("SELECT pg_advisory_xact_lock(?)", [previousReleaseKey]).then(() => {
      acquired = true;
    });
    await waitForAdvisoryWaiter(h.db, previousReleaseKey);
    const acquiredWhileHeld = acquired;
    await domain.commit();
    await locking;
    await previousRelease.commit();

    // Assert
    expect(acquiredWhileHeld).toBe(false);
    expect(acquired).toBe(true);
  });
});
