import { TDomainQueue } from "@app/domains/lib/jobs";
import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { Meter } from "../models/meter";
import { LicenseModule } from "../module";
import { TProductUsageCounter, TProductUsageCounters, TUsageCounter } from "../services/dependencies";
import { FakeLicenseServer } from "./fake-license-server";

export const ROOT = { id: "11111111-1111-4111-8111-111111111111" };
export const SUB_ORG_ID = "22222222-2222-4222-8222-222222222222";
export const OTHER_ROOT = { id: "33333333-3333-4333-8333-333333333333" };

export type TBuildLicenseOptions = {
  licenseServer?: FakeLicenseServer;
  // Counters for the product meters a test cares about; every other product meter counts 0.
  counters?: TUsageCounter[];
  // Leave the product counters unregistered and the module unstarted, as createDomains has them before it registers.
  skipRegistration?: boolean;
  // The key store's clock, for tests that let entries expire.
  now?: () => number;
  organizations?: Partial<FakeOrganizationsService>;
};

// resolveRootOrgId reads findRootOrgId, so overriding findRootOrgId changes both.
const buildOrganizations = (overrides: Partial<FakeOrganizationsService> = {}) => {
  const organizations = new FakeOrganizationsService()
    .setRoot(ROOT.id, ROOT.id)
    .setRoot(SUB_ORG_ID, ROOT.id)
    .setRoot(OTHER_ROOT.id, OTHER_ROOT.id);
  return Object.assign(organizations, overrides);
};

const zeroCounter: TProductUsageCounter = {
  count: async () => 0,
  breakdown: async () => ({ total: 0, users: 0, rows: [] })
};

export const productCounters = (counters: TUsageCounter[]): TProductUsageCounters => {
  const all: Record<string, TProductUsageCounter> = Object.fromEntries(
    Meter.all()
      .filter((meter) => meter.source === "count" && meter !== Meter.Identities && meter !== Meter.UserIdentities)
      .map((meter) => [meter.key, zeroCounter])
  );
  counters.forEach((counter) => {
    all[counter.meter.key] = { count: (orgId) => counter.count(orgId), breakdown: (orgId) => counter.breakdown(orgId) };
  });
  return all as TProductUsageCounters;
};

export const buildLicense = async ({
  licenseServer = new FakeLicenseServer(),
  counters = [],
  skipRegistration = false,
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
    organizationsService: buildOrganizations(organizations),
    now
  });
  if (!skipRegistration) {
    module.registerUsageCounters(productCounters(counters));
    module.start();
  }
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
