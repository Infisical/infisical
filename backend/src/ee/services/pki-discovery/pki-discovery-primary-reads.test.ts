import { Knex } from "knex";

import { TDbClient } from "@app/db";
import { recordDalQueries } from "@app/lib/knex/record-dal-queries.test-utils";

import { pkiCertificateInstallationDALFactory } from "./pki-certificate-installation-dal";
import { pkiDiscoveryConfigDALFactory } from "./pki-discovery-config-dal";
import { pkiDiscoveryScanHistoryDALFactory } from "./pki-discovery-scan-history-dal";

// Any use of the pool instead of the handle a read was given, for the row itself or for a name or count beside it.
const anotherNode = (() => {
  throw new Error("read from another node");
}) as unknown as TDbClient;
Object.assign(anotherNode, { replicaNode: anotherNode });

const configs = pkiDiscoveryConfigDALFactory(anotherNode);
const history = pkiDiscoveryScanHistoryDALFactory(anotherNode);
const installations = pkiCertificateInstallationDALFactory(anotherNode);

describe("a read that scan-state or rescan-state triggers stays on the node it is given", () => {
  test.each<[string, (tx: Knex) => Promise<unknown>]>([
    ["the job list, with its certificate and installation counts", (tx) => configs.findByProjectId("project", { tx })],
    ["the job list's total", (tx) => configs.countByProjectId("project", { tx })],
    ["the job, with its installation count", (tx) => configs.findByIdWithInstallationCounts("job", tx)],
    ["when the jobs last scanned", (tx) => configs.findScanTimes(["job"], tx)],
    ["the scans in flight", (tx) => configs.findInFlightScans("project", tx)],
    ["the latest scan", (tx) => history.findLatestByDiscoveryId("job", tx)],
    ["the scan history", (tx) => history.findByDiscoveryId("job", { tx })],
    ["the scan history's total", (tx) => history.countByDiscoveryId("job", tx)],
    [
      "the installation list, with its certificate names, counts and job name",
      (tx) => installations.findByProjectId("project", { tx })
    ],
    ["the installation list's total", (tx) => installations.countByProjectId("project", { tx })],
    [
      "an installation, with its certificates and job name",
      (tx) => installations.findByIdWithCertificates("installation", { tx })
    ]
  ])("%s", async (_read, read) => {
    const primary = recordDalQueries([]);

    await read(primary.db as unknown as Knex);

    expect(primary.queries.length).toBeGreaterThan(0);
  });
});
