import { TDomainQueue } from "@app/domains/lib/jobs";
import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { Meter } from "../models/meter";
import { LicenseModule } from "../module";
import { TProductUsageCounters } from "../services/dependencies";
import { FakeLicenseServer } from "./fake-license-server";
import { FakeUsageCounter } from "./fake-usage-counter";

export const ROOT = { id: "11111111-1111-4111-8111-111111111111" };
export const SUB_ORG_ID = "22222222-2222-4222-8222-222222222222";
export const OTHER_ROOT = { id: "33333333-3333-4333-8333-333333333333" };

export type TBuildLicenseOptions = {
  licenseServer?: FakeLicenseServer;
  // Product counters a test exercises; every other product meter counts zero.
  counters?: Partial<TProductUsageCounters>;
  // The key store's clock, for tests that let entries expire.
  now?: () => number;
  organizations?: Partial<FakeOrganizationsService>;
};

export const zeroProductCounters = (): TProductUsageCounters => ({
  secret_identities: new FakeUsageCounter(Meter.SecretIdentities),
  pam_identities: new FakeUsageCounter(Meter.PamIdentities),
  internal_cas: new FakeUsageCounter(Meter.InternalCas),
  active_certs: new FakeUsageCounter(Meter.ActiveCerts),
  wildcard_certs: new FakeUsageCounter(Meter.WildcardCerts)
});

// resolveRootOrgId reads findRootOrgId, so overriding findRootOrgId changes both.
const buildOrganizations = (overrides: Partial<FakeOrganizationsService> = {}) => {
  const organizations = new FakeOrganizationsService()
    .setRoot(ROOT.id, ROOT.id)
    .setRoot(SUB_ORG_ID, ROOT.id)
    .setRoot(OTHER_ROOT.id, OTHER_ROOT.id);
  return Object.assign(organizations, overrides);
};

export const buildLicense = async ({
  licenseServer = new FakeLicenseServer(),
  counters = {},
  now,
  organizations
}: TBuildLicenseOptions = {}) => {
  const keyStore = new InMemoryKeyStore(now);
  const queue = new FakeQueue();
  const registeredCrons: string[] = [];
  const cronHandlers = new Map<string, () => Promise<void>>();
  const module = await LicenseModule.create({
    keyStore,
    queueService: queue as unknown as TDomainQueue,
    cronJob: {
      register: (job) => {
        registeredCrons.push(`${job.name}:${String(job.enabled)}`);
        cronHandlers.set(job.name, async () => {
          await job.handler();
        });
      }
    },
    isProductionMode: false,
    startLocalRefresh: () => ({ stop: () => undefined }) as never,
    licensePolicyService: licenseServer,
    licenseServer,
    now
  });
  module.register({
    orgDirectory: buildOrganizations(organizations),
    usageCounters: { ...zeroProductCounters(), ...counters }
  });
  module.start();
  return {
    module,
    licenseService: module.licenseService,
    usageMeteringService: module.usageMeteringService,
    licenseServer,
    keyStore,
    queue,
    registeredCrons,
    cronHandlers
  };
};
