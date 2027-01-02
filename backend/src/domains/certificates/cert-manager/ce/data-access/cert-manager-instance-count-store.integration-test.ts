import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { seedPkiOrgs } from "../testing/pki-fixture";
import { CertManagerInstanceCountStore } from "./cert-manager-instance-count-store";

// The counts are instance-wide, so this file gets its own database.
const h = setupIntegration({ freshDatabase: true });

describe("CertManagerInstanceCountStore.getInstanceCounts", () => {
  const count = () => new CertManagerInstanceCountStore(poolStoreConnection(h.db)).getInstanceCounts();

  test("should exclude deleted certificates", async () => {
    // Setup
    const pki = await seedPkiOrgs(h.db, h.factories);
    const before = await count();
    await pki.certificate(pki.rootProject.id, "live.test");
    const deleted = await pki.certificate(pki.rootProject.id, "deleted.test");
    await h.db(TableName.Certificate).where({ id: deleted.id }).update({ deletedAt: new Date() });

    // Action
    const after = await count();

    // Assert
    expect(after.certificates - before.certificates).toBe(1);
  });

  test("should leave enrollment methods with no configs out of the breakdown", async () => {
    // Setup
    await h.db(TableName.PkiApiEnrollmentConfig).insert([{ autoRenew: true }, { autoRenew: false }]);

    // Action
    const counts = await count();

    // Assert
    expect(counts.pkiEnrollmentMethods).toBe(2);
    expect(counts.pkiEnrollmentMethodBreakdown).toEqual({ api: 2 });
  });

  test("should break PKI syncs down by destination", async () => {
    // Setup
    const { org, project } = await h.newTenant();
    const [connection] = await h
      .db(TableName.AppConnection)
      .insert({
        name: "conn",
        app: "aws",
        method: "access-key",
        orgId: org.id,
        encryptedCredentials: Buffer.from("x")
      })
      .returning("*");
    await h.db(TableName.PkiSync).insert(
      ["aws-certificate-manager", "aws-certificate-manager", "azure-key-vault"].map((destination) => ({
        name: randomUUID(),
        destination,
        destinationConfig: {},
        syncOptions: {},
        projectId: project.id,
        connectionId: connection.id
      }))
    );

    // Action
    const counts = await count();

    // Assert
    expect(counts.pkiSyncs).toBe(3);
    expect(counts.pkiSyncBreakdown).toEqual({ "aws-certificate-manager": 2, "azure-key-vault": 1 });
  });
});
