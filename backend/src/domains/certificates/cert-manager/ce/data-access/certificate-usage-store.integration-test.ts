import { randomUUID } from "node:crypto";

import { Knex } from "knex";

import { poolStoreConnection, ReadFrom } from "@app/domains/lib/data-access";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { buildAccessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { Meter } from "@app/domains/platform/license/ce/module";
import { buildOrganizationsModule } from "@app/domains/platform/organizations/ce/testing/organizations-module";
import { buildProjectsModule } from "@app/domains/platform/projects/ce/testing/projects-module";

import { CertManagerModule } from "../module";
import { seedPkiOrgs } from "../testing/pki-fixture";
import { CertificateUsageStore } from "./certificate-usage-store";

describe("CertManagerModule usage counters", () => {
  const h = setupIntegration();

  const build = () => {
    const { organizationsService } = buildOrganizationsModule(h.db);
    const { projectResourcePermissionService } = buildProjectsModule(h.db);
    const { actorGrantsService } = buildAccessControlServices(h.db);
    return {
      module: new CertManagerModule({
        db: h.db,
        organizationsService,
        projectResourcePermissionService,
        actorGrantsService
      })
    };
  };

  const count = (
    { module }: ReturnType<typeof build>,
    meter: typeof Meter.InternalCas | typeof Meter.ActiveCerts | typeof Meter.WildcardCerts,
    orgId: string | null
  ) => module.usageCounters[meter.key].count(orgId);

  test("should count internal CAs across the root org's tree", async () => {
    // Setup
    const pki = await seedPkiOrgs(h.db, h.factories);
    await pki.internalCa(pki.rootProject.id);
    await pki.internalCa(pki.subProject.id);
    const built = build();

    // Action
    const cas = await count(built, Meter.InternalCas, pki.root.id);

    // Assert
    expect(cas).toBe(2);
  });

  test("should exclude expired, revoked and code-signing certificates from active certificates", async () => {
    // Setup
    const pki = await seedPkiOrgs(h.db, h.factories);
    await pki.certificate(pki.rootProject.id, "live.test");
    await pki.certificate(pki.rootProject.id, "expired.test", { expired: true });
    await pki.certificate(pki.rootProject.id, "revoked.test", { revoked: true });
    await pki.signer(pki.rootProject.id, "signing.test");
    const built = build();

    // Action
    const active = await count(built, Meter.ActiveCerts, pki.root.id);

    // Assert
    expect(active).toBe(1);
  });

  test("should count a name once across the tree, and wildcards as a subset", async () => {
    // Setup
    const pki = await seedPkiOrgs(h.db, h.factories);
    await pki.certificate(pki.rootProject.id, "same.test");
    await pki.certificate(pki.subProject.id, "same.test");
    await pki.certificate(pki.subProject.id, "*.wild.test");
    const built = build();

    // Action
    const [active, wildcard] = await Promise.all([
      count(built, Meter.ActiveCerts, pki.root.id),
      count(built, Meter.WildcardCerts, pki.root.id)
    ]);

    // Assert
    expect([active, wildcard]).toEqual([2, 1]);
  });

  test("should count nothing for an unrelated org, and every org when no org is given", async () => {
    // Setup
    const pki = await seedPkiOrgs(h.db, h.factories);
    await pki.certificate(pki.rootProject.id, "only.test");
    const built = build();

    // Action
    const [unrelated, instance] = await Promise.all([
      count(built, Meter.ActiveCerts, randomUUID()),
      count(built, Meter.ActiveCerts, null)
    ]);

    // Assert
    expect(unrelated).toBe(0);
    expect(instance).toBeGreaterThanOrEqual(1);
  });

  test("should report a name as active only in the tree that holds it", async () => {
    // Setup
    const pki = await seedPkiOrgs(h.db, h.factories);
    const other = await seedPkiOrgs(h.db, h.factories);
    await pki.certificate(pki.subProject.id, "held.test");
    await pki.certificate(pki.subProject.id, "*.held.test");
    // An import with several common names is keyed by a plain name but stored as a wildcard, so the key
    // counts as a wildcard when any of its rows is one, whichever row the query reads first.
    await pki.certificate(pki.subProject.id, "mixed.test");
    await pki.certificate(pki.subProject.id, "mixed.test", { hasWildcard: true });
    const built = build();

    // Action
    const [inTree, elsewhere, wildcard, mixed] = await Promise.all([
      built.module.certManagerService.getCertificateQuotaKeyStatus(pki.root.id, "held.test"),
      built.module.certManagerService.getCertificateQuotaKeyStatus(other.root.id, "held.test"),
      built.module.certManagerService.getCertificateQuotaKeyStatus(pki.root.id, "*.held.test"),
      built.module.certManagerService.getCertificateQuotaKeyStatus(pki.root.id, "mixed.test")
    ]);

    // Assert
    expect([inTree, elsewhere, wildcard, mixed]).toEqual([
      { isActive: true, hasWildcard: false },
      { isActive: false, hasWildcard: false },
      { isActive: true, hasWildcard: true },
      { isActive: true, hasWildcard: true }
    ]);
  });

  test("should attribute each active name to one org in the tree", async () => {
    // Setup
    const pki = await seedPkiOrgs(h.db, h.factories);
    await pki.certificate(pki.rootProject.id, "a.test");
    await pki.certificate(pki.subProject.id, "a.test");
    await pki.certificate(pki.subProject.id, "b.test");
    const built = build();

    // Action
    const breakdown = await built.module.usageCounters[Meter.ActiveCerts.key].breakdown(pki.root.id);

    // Assert
    expect(breakdown.rows.reduce((sum, r) => sum + r.count, 0)).toBe(2);
    expect(breakdown.total).toBe(2);
  });

  test.each([Meter.InternalCas, Meter.ActiveCerts, Meter.WildcardCerts])(
    "should break %s down into rows that add up to its count",
    async (meter) => {
      // Setup
      const pki = await seedPkiOrgs(h.db, h.factories);
      await pki.internalCa(pki.rootProject.id);
      await pki.internalCa(pki.subProject.id);
      await pki.certificate(pki.rootProject.id, "*.a.test");
      await pki.certificate(pki.subProject.id, "*.a.test");
      await pki.certificate(pki.subProject.id, "b.test");
      const built = build();
      const counter = built.module.usageCounters[meter.key];

      // Action
      const [counted, breakdown] = await Promise.all([counter.count(pki.root.id), counter.breakdown(pki.root.id)]);

      // Assert
      expect(counted).toBeGreaterThan(0);
      expect(breakdown).toMatchObject({ total: counted, users: 0 });
      expect(breakdown.rows.reduce((sum, r) => sum + r.count, 0)).toBe(counted);
    }
  );

  test.each([Meter.InternalCas, Meter.ActiveCerts, Meter.WildcardCerts])(
    "should break %s down across the whole instance into rows that add up to the instance count",
    async (meter) => {
      // Setup
      const pki = await seedPkiOrgs(h.db, h.factories);
      await pki.internalCa(pki.subProject.id);
      await pki.certificate(pki.subProject.id, "*.instance.test");
      const counter = build().module.usageCounters[meter.key];

      // Action
      const [counted, breakdown] = await Promise.all([counter.count(null), counter.breakdown(null)]);

      // Assert
      expect(counted).toBeGreaterThan(0);
      expect(breakdown).toMatchObject({ total: counted, users: 0 });
      expect(breakdown.rows.reduce((sum, r) => sum + r.count, 0)).toBe(counted);
    }
  );

  test("should read the primary and not the replica when asked for the primary", async () => {
    // Setup
    const pki = await seedPkiOrgs(h.db, h.factories);
    await pki.internalCa(pki.rootProject.id);
    const store = new CertificateUsageStore(
      poolStoreConnection(h.db, () => {
        throw new Error("replica used");
      })
    );

    // Action
    const countInternalCas = await store.countInternalCas(pki.root.id, { readFrom: ReadFrom.Primary });

    // Assert
    expect(countInternalCas).toBe(1);
  });

  test("should read the replica by default", async () => {
    // Setup
    const pki = await seedPkiOrgs(h.db, h.factories);
    const replica = vi.fn(() => h.db as Knex);
    const store = new CertificateUsageStore(poolStoreConnection(h.db, replica));

    // Action
    await store.countInternalCas(pki.root.id);

    // Assert
    expect(replica).toHaveBeenCalled();
  });
});
