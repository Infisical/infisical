import { describe, expect, test, vi } from "vitest";

import { TPamRootOrgUsage } from "@app/ee/services/pam-account/pam-account-dal";
import { PamAccountType } from "@app/ee/services/pam/pam-enums";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({
    isProductionMode: true,
    TELEMETRY_ENABLED: true,
    POSTHOG_PROJECT_API_KEY: "phc_test",
    POSTHOG_HOST: "https://posthog.test",
    INFISICAL_CLOUD: true
  })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock("posthog-node", () => ({
  PostHog: vi.fn(() => ({ capture: vi.fn() }))
}));

// eslint-disable-next-line import/first
import { telemetryQueueServiceFactory } from "./telemetry-queue";

const ROOT_ORG_ID = "6b3c0e2a-8d4f-4a51-9c6e-2f1d7a8b9c0d";
const EMPTY_ROOT_ORG_ID = "1f2e3d4c-5b6a-4789-8a9b-0c1d2e3f4a5b";

type TOrgGroupProperties = { organizationId: string; properties: Record<string, unknown> }[];

const runPamOrgUsageJob = async () => {
  const handlers = new Map<string, () => Promise<void>>();
  const cronJob = {
    register: vi.fn(({ name, handler }: { name: string; handler: () => Promise<void> }) => {
      handlers.set(name, handler);
    })
  } as unknown as TCronJobFactory;
  const setOrgGroupProperties = vi.fn<(orgs: TOrgGroupProperties) => Promise<void>>(async () => undefined);

  const queue = telemetryQueueServiceFactory({
    instanceConfigService: {} as never,
    cronJob,
    keyStore: {} as never,
    telemetryDAL: {} as never,
    certManagerService: {} as never,
    pamAccountDAL: {
      getUsageByRootOrg: vi.fn(async (): Promise<TPamRootOrgUsage[]> => [
        {
          rootOrgId: ROOT_ORG_ID,
          accounts: 5,
          accountsByType: { [PamAccountType.Postgres]: 3, [PamAccountType.WindowsAd]: 2 },
          rotatingAccounts: 2,
          accountsWithSessionsLast30Days: 4
        },
        {
          rootOrgId: EMPTY_ROOT_ORG_ID,
          accounts: 0,
          accountsByType: {},
          rotatingAccounts: 0,
          accountsWithSessionsLast30Days: 0
        }
      ])
    },
    telemetryService: { processAggregatedEvents: vi.fn(), setOrgGroupProperties }
  });

  queue.startPamOrgUsageJob();
  await handlers.get(CronJobName.TelemetryPamOrgUsage)?.();

  return setOrgGroupProperties.mock.calls[0][0];
};

describe("PAM org usage telemetry job", () => {
  test("writes each root org's counts to its organization group under stable property names", async () => {
    const [root] = await runPamOrgUsageJob();

    expect(root.organizationId).toBe(ROOT_ORG_ID);
    expect(root.properties).toMatchObject({
      pam_accounts: 5,
      pam_accounts_postgres: 3,
      pam_accounts_windows_ad: 2,
      pam_accounts_ssh: 0,
      pam_accounts_rotating: 2,
      pam_accounts_with_sessions_30d: 4
    });
    expect(root.properties.pam_usage_counted_at).toEqual(expect.any(String));
  });

  // A type or org that drops to zero must overwrite its last count, since group properties persist in PostHog.
  test("writes zero for every account type, including for an org with no accounts", async () => {
    const [, empty] = await runPamOrgUsageJob();

    expect(empty.organizationId).toBe(EMPTY_ROOT_ORG_ID);
    expect(empty.properties.pam_accounts).toBe(0);
    for (const type of Object.values(PamAccountType)) {
      expect(empty.properties[`pam_accounts_${type.replaceAll("-", "_")}`]).toBe(0);
    }
  });
});
