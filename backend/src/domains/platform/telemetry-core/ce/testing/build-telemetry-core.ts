import type { TDomainCron } from "@app/domains/lib/jobs";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";

import { TelemetryCoreModule, type TTelemetryCoreConfig, type TTelemetryCoreDeps } from "../module";

type TOverrides = Partial<Omit<TTelemetryCoreDeps, "config" | "cronJob">> & { config?: Partial<TTelemetryCoreConfig> };

export const buildTelemetryCore = ({ config, ...deps }: TOverrides = {}) => {
  const crons: Parameters<TDomainCron["register"]>[0][] = [];
  const module = new TelemetryCoreModule({
    keyStore: new InMemoryKeyStore(),
    cronJob: { register: (job) => crons.push(job) } as TDomainCron,
    licenseService: new FakeLicenseService(),
    instanceConfigService: new FakeInstanceConfigService(),
    organizationsService: new FakeOrganizationsService(),
    emailDomainService: { listVerifiedDomains: async () => [] },
    currentOrgName: () => undefined,
    config: {
      isTelemetryEnabled: true,
      isProductionMode: true,
      isInfisicalCloud: true,
      isDedicated: false,
      region: "us",
      postHog: { apiKey: "phc_test", host: "https://posthog.test" },
      hubSpot: {},
      ...config
    },
    ...deps
  });
  return { module, crons };
};
