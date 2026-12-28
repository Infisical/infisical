import { randomUUID } from "node:crypto";

import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { TDeliveredTarget } from "@app/domains/platform/alerting/ce/module";

import { certManagerCertificateAlertDALFactory } from "./cert-manager-certificate-alert-dal";

const DAY_MS = 24 * 60 * 60 * 1000;

const h = setupIntegration();

// Certificates expiring 1 to 5 days from now, so the soonest-expiry order is the insertion order.
const CERTIFICATE_KEYS = ["bothChannels", "oneChannel", "beforeWindow", "oneFailed", "neverAlerted"] as const;
type TCertificateKey = (typeof CERTIFICATE_KEYS)[number];

const seedCertificates = async (projectId: string, now: Date) => {
  const tag = randomUUID().slice(0, 8);
  const ids = {} as Record<TCertificateKey, string>;
  for (const [index, key] of CERTIFICATE_KEYS.entries()) {
    // eslint-disable-next-line no-await-in-loop
    const [certificate] = await h
      .db(TableName.Certificate)
      .insert({
        projectId,
        status: "active",
        serialNumber: `${tag}-${key}`,
        friendlyName: `it-${tag}`,
        commonName: `it-${tag}-${key}.example.com`,
        notBefore: now,
        notAfter: new Date(now.getTime() + (index + 1) * DAY_MS)
      })
      .returning("id");
    ids[key] = certificate.id as string;
  }
  return ids;
};

const delivered = (
  targetId: string,
  lastDeliveredAt: Date,
  deliveredOnEveryChannelSince: boolean
): TDeliveredTarget => ({
  targetId,
  lastDeliveredAt,
  deliveredOnEveryChannelSince
});

const setup = async () => {
  const tenant = await h.newTenant();
  const now = new Date();
  const ids = await seedCertificates(tenant.project.id, now);
  const dal = certManagerCertificateAlertDALFactory(h.db);
  const lookups: string[][] = [];
  const scan = (deliveredTargets: TDeliveredTarget[], pageSize?: number) =>
    dal.findExpiringCertificates({
      projectId: tenant.project.id,
      alertBeforeInterval: "30 days",
      leadInterval: "1 day",
      asOf: now,
      pageSize,
      listDelivered: async (certificateIds) => {
        lookups.push(certificateIds);
        return deliveredTargets.filter((target) => certificateIds.includes(target.targetId));
      }
    });
  return { ids, now, scan, lookups };
};
// The facts Alerting's listDeliveredTargets returns for both channels of the alert in the legacy e2e spec: the
// certificate delivered on both an hour ago is inside the window, the one delivered on both two days ago is not, and the
// ones delivered on one channel, or failed on the other, are not delivered on every channel.
const factsForBothChannels = (ids: Record<TCertificateKey, string>, now: Date) => [
  delivered(ids.bothChannels, new Date(now.getTime() - 60 * 60 * 1000), true),
  delivered(ids.beforeWindow, new Date(now.getTime() - 2 * DAY_MS), false)
];

describe("certManagerCertificateAlertDAL.findExpiringCertificates", () => {
  test("should return every due certificate when the alert has delivered nothing yet", async () => {
    // Setup
    const { ids, scan } = await setup();

    // Action
    const found = await scan([]);

    // Assert
    expect(found.map((row) => row.id)).toEqual(CERTIFICATE_KEYS.map((key) => ids[key]));
  });

  test("should drop a certificate only when every channel delivered it inside the window", async () => {
    // Setup
    const { ids, now, scan } = await setup();

    // Action
    const found = await scan(factsForBothChannels(ids, now));

    // Assert
    expect(found.map((row) => row.id).sort()).toEqual(
      [ids.oneChannel, ids.beforeWindow, ids.oneFailed, ids.neverAlerted].sort()
    );
  });

  test("should put certificates still owed to a channel before ones every channel delivered outside the window", async () => {
    // Setup
    const { ids, now, scan } = await setup();

    // Action
    const found = await scan(factsForBothChannels(ids, now));

    // Assert
    expect(found.map((row) => row.id)).toEqual([ids.oneChannel, ids.oneFailed, ids.neverAlerted, ids.beforeWindow]);
  });

  test("should order certificates delivered outside the window least recently delivered first", async () => {
    // Setup
    const { ids, now, scan } = await setup();
    const facts = [
      delivered(ids.bothChannels, new Date(now.getTime() - 3 * DAY_MS), false),
      delivered(ids.oneChannel, new Date(now.getTime() - 5 * DAY_MS), false),
      delivered(ids.beforeWindow, new Date(now.getTime() - 4 * DAY_MS), false)
    ];

    // Action
    const found = await scan(facts);

    // Assert
    expect(found.map((row) => row.id)).toEqual([
      ids.oneFailed,
      ids.neverAlerted,
      ids.oneChannel,
      ids.beforeWindow,
      ids.bothChannels
    ]);
  });

  test("should count only the channels asked about, so a channel outside the enabled set does not exclude", async () => {
    // Setup: with only the first channel enabled, every certificate delivered there an hour ago is inside the window.
    const { ids, now, scan } = await setup();
    const recent = new Date(now.getTime() - 60 * 60 * 1000);
    const facts = [
      delivered(ids.bothChannels, recent, true),
      delivered(ids.oneChannel, recent, true),
      delivered(ids.oneFailed, recent, true),
      delivered(ids.beforeWindow, new Date(now.getTime() - 2 * DAY_MS), false)
    ];

    // Action
    const found = await scan(facts);

    // Assert
    expect(found.map((row) => row.id)).toEqual([ids.neverAlerted, ids.beforeWindow]);
  });

  test("should choose the same certificates in the same order when the due ones span several pages", async () => {
    // Setup
    const { ids, now, scan, lookups } = await setup();
    const facts = [
      delivered(ids.bothChannels, new Date(now.getTime() - 3 * DAY_MS), false),
      delivered(ids.oneChannel, new Date(now.getTime() - 60 * 60 * 1000), true),
      delivered(ids.beforeWindow, new Date(now.getTime() - 4 * DAY_MS), false)
    ];
    const inOnePage = (await scan(facts)).map((row) => row.id);
    lookups.length = 0;

    // Action
    const found = await scan(facts, 2);

    // Assert
    expect(found.map((row) => row.id)).toEqual(inOnePage);
    expect(inOnePage).toEqual([ids.oneFailed, ids.neverAlerted, ids.beforeWindow, ids.bothChannels]);
    expect(lookups).toEqual([
      [ids.bothChannels, ids.oneChannel],
      [ids.beforeWindow, ids.oneFailed],
      [ids.neverAlerted]
    ]);
  });

  test("should leave out a delivered certificate that is no longer due", async () => {
    // Setup
    const { ids, now, scan } = await setup();
    await h.db(TableName.Certificate).where({ id: ids.beforeWindow }).update({ status: "revoked" });

    // Action
    const found = await scan(factsForBothChannels(ids, now));

    // Assert
    expect(found.map((row) => row.id)).not.toContain(ids.beforeWindow);
    expect(found).toHaveLength(3);
  });
});
