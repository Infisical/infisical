import { PgSqlLock } from "@app/keystore/keystore";

import { KMIP_LOCK_IDS } from "./kmip-locks";

describe("KMIP_LOCK_IDS parity", () => {
  test("should take the same id as PgSqlLock.OrgKmipInit", () => {
    // Setup
    const orgIds = ["6f1c1a52-6a4b-4b8e-9c1f-3f6b8b2a9d10", "0b7b1c3e-2f5d-4e8a-9a6c-1d2e3f4a5b6c"];

    // Action
    const ids = orgIds.map((orgId) => KMIP_LOCK_IDS.orgKmipCaInit(orgId));

    // Assert
    expect(ids).toEqual(orgIds.map((orgId) => PgSqlLock.OrgKmipInit(orgId)));
    expect(ids[0]).not.toBe(ids[1]);
  });
});
