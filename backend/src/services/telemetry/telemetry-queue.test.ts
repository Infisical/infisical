import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { TGatewayRootOrgUsage } from "@app/domains/platform/gateway/ce/module";
import { TPamRootOrgUsage } from "@app/ee/services/pam-account/pam-account-dal";
import { PamAccountType } from "@app/ee/services/pam/pam-enums";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";

type TGroupIdentify = { groupType: string; groupKey: string; properties: Record<string, unknown> };

const { mockConfig, postHogClients } = vi.hoisted(() => ({
  mockConfig: { INFISICAL_CLOUD: true },
  postHogClients: [] as {
    options: Record<string, unknown>;
    flushes: TGroupIdentify[][];
    pending: TGroupIdentify[];
  }[]
}));

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({
    isProductionMode: true,
    TELEMETRY_ENABLED: true,
    POSTHOG_PROJECT_API_KEY: "phc_test",
    POSTHOG_HOST: "https://posthog.test",
    INFISICAL_CLOUD: mockConfig.INFISICAL_CLOUD
  })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock("posthog-node", () => ({
  PostHog: vi.fn(function MockPostHog(_apiKey: string, options: Record<string, unknown>) {
    const client = { options, flushes: [] as TGroupIdentify[][], pending: [] as TGroupIdentify[] };
    postHogClients.push(client);
    return {
      capture: vi.fn(),
      groupIdentify: (message: TGroupIdentify) => {
        client.pending.push(message);
      },
      flush: async () => {
        client.flushes.push(client.pending);
        client.pending = [];
      }
    };
  })
}));

// eslint-disable-next-line import/first
import { telemetryQueueServiceFactory } from "./telemetry-queue";

const ROOT_ORG_ID = "6b3c0e2a-8d4f-4a51-9c6e-2f1d7a8b9c0d";
const OTHER_ROOT_ORG_ID = "1f2e3d4c-5b6a-4789-8a9b-0c1d2e3f4a5b";
const DROPPED_ROOT_ORG_ID = "9a8b7c6d-5e4f-4321-8fed-cba987654321";

const pamUsage = (rootOrgId: string, overrides: Partial<TPamRootOrgUsage> = {}): TPamRootOrgUsage => ({
  rootOrgId,
  accounts: 1,
  accountsByType: { [PamAccountType.Postgres]: 1 },
  rotatingAccounts: 0,
  accountsWithSessionsLast30Days: 0,
  usersWithSessionsLast30Days: 0,
  identitiesWithSessionsLast30Days: 0,
  ...overrides
});

const gatewayUsage = (rootOrgId: string, overrides: Partial<TGatewayRootOrgUsage> = {}): TGatewayRootOrgUsage => ({
  rootOrgId,
  gateways: 1,
  reachableGateways: 1,
  directOnlyGateways: 0,
  relayOnlyGateways: 1,
  directAndRelayGateways: 0,
  gatewaysWithUnreportedCliVersion: 0,
  gatewaysWithUnknownCliVersion: 0,
  oldestCliVersion: "0.43.131",
  newestCliVersion: "0.43.131",
  ...overrides
});

const setup = ({
  pam = [pamUsage(ROOT_ORG_ID)],
  gateways = [gatewayUsage(ROOT_ORG_ID)],
  stored = {}
}: {
  pam?: TPamRootOrgUsage[];
  gateways?: TGatewayRootOrgUsage[];
  stored?: Record<string, string>;
} = {}) => {
  const handlers = new Map<string, () => Promise<void>>();
  const cronJob = {
    register: vi.fn(({ name, handler }: { name: string; handler: () => Promise<void> }) => {
      handlers.set(name, handler);
    })
  } as unknown as TCronJobFactory;
  const keyStore = {
    // A replica that hasn't caught up, so a test only sees the stored list when the job reads the primary.
    getItem: vi.fn(async () => null),
    getItemPrimary: vi.fn(async (key: string) => stored[key] ?? null),
    deleteItem: vi.fn(),
    setItem: vi.fn<TKeyStoreFactory["setItem"]>(async () => "OK")
  };
  const setOrgGroupProperties = vi.fn(async () => undefined);
  const processAggregatedEvents = vi.fn<(options?: { deadlineAt?: number }) => Promise<void>>(async () => undefined);

  const queue = telemetryQueueServiceFactory({
    instanceConfigService: {} as never,
    cronJob,
    keyStore,
    telemetryDAL: {} as never,
    certManagerService: {} as never,
    pamAccountDAL: { getUsageByRootOrg: vi.fn(async () => pam) },
    gatewayReadService: { getUsageByRootOrg: vi.fn(async () => gateways) },
    projectsService: {
      countProjectIdentitiesByKind: vi.fn(async (_type, orgId?: string) =>
        orgId === ROOT_ORG_ID ? { users: 7, identities: 2 } : { users: 0, identities: 0 }
      )
    },
    telemetryService: { processAggregatedEvents, setOrgGroupProperties }
  });
  queue.startAggregatedEventsJob();
  queue.startPamOrgUsageJob();
  queue.startGatewayOrgUsageJob();

  const run = async (jobName: string) => {
    const clientsBefore = postHogClients.length;
    const handler = handlers.get(jobName);
    if (!handler) throw new Error(`${jobName} was not registered`);
    const result = handler();
    return { result, clients: () => postHogClients.slice(clientsBefore) };
  };

  const sent = (jobName: string) => async () => {
    const { result, clients } = await run(jobName);
    await result;
    return clients().flatMap((client) => client.flushes.flat());
  };

  const savedOrgIds = (key: string) =>
    keyStore.setItem.mock.calls
      .filter(([savedKey]) => savedKey === key)
      .map(([, value]) => JSON.parse(String(value)) as string[]);

  return {
    handlers,
    keyStore,
    setOrgGroupProperties,
    processAggregatedEvents,
    runPam: sent(CronJobName.TelemetryPamOrgUsage),
    runGateway: sent(CronJobName.TelemetryGatewayOrgUsage),
    run,
    savedOrgIds
  };
};

beforeEach(() => {
  mockConfig.INFISICAL_CLOUD = true;
  postHogClients.length = 0;
});

describe("aggregated events telemetry job", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const deadlineOfRunStartedAt = async (startedAt: string) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(startedAt));
    const { run, processAggregatedEvents } = setup();
    await (
      await run(CronJobName.TelemetryAggregatedEvents)
    ).result;
    return new Date(processAggregatedEvents.mock.calls[0][0]?.deadlineAt ?? 0).toISOString();
  };

  test("gives a run that starts on time seven minutes to drain, short of the handler timeout", async () => {
    expect(await deadlineOfRunStartedAt("2026-01-01T00:01:00.000Z")).toBe("2026-01-01T00:08:00.000Z");
  });

  // A retry starts late and has to be done before the next fire.
  test("stops a run that starts late ahead of the next fire", async () => {
    expect(await deadlineOfRunStartedAt("2026-01-01T00:06:00.000Z")).toBe("2026-01-01T00:09:45.000Z");
  });
});

describe("PAM org usage telemetry job", () => {
  test("writes each root org's counts and PAM seats to its organization group", async () => {
    const { runPam } = setup({
      pam: [
        pamUsage(ROOT_ORG_ID, {
          accounts: 5,
          accountsByType: { [PamAccountType.Postgres]: 3, [PamAccountType.WindowsAd]: 2 },
          rotatingAccounts: 2,
          accountsWithSessionsLast30Days: 4,
          usersWithSessionsLast30Days: 3,
          identitiesWithSessionsLast30Days: 1
        })
      ]
    });

    const [root] = await runPam();

    expect(root).toMatchObject({ groupType: "organization", groupKey: ROOT_ORG_ID });
    expect(root.properties).toMatchObject({
      pam_accounts: 5,
      pam_accounts_postgres: 3,
      pam_accounts_windows_ad: 2,
      pam_accounts_ssh: 0,
      pam_accounts_rotating: 2,
      pam_accounts_with_sessions_30d: 4,
      pam_member_users: 7,
      pam_member_identities: 2,
      pam_users_with_sessions_30d: 3,
      pam_identities_with_sessions_30d: 1
    });
    expect(root.properties.pam_usage_counted_at).toEqual(expect.any(String));
  });

  // A type an org stops using must overwrite its last count, since group properties persist in PostHog.
  test("writes zero for every account type the org has no accounts of", async () => {
    const { runPam } = setup();

    const [root] = await runPam();

    for (const type of Object.values(PamAccountType).filter((t) => t !== PamAccountType.Postgres)) {
      expect(root.properties[`pam_accounts_${type.replaceAll("-", "_")}`]).toBe(0);
    }
  });

  test("zeroes a root org reported last run that has no PAM accounts now, then forgets it", async () => {
    const { runPam, savedOrgIds } = setup({
      pam: [pamUsage(ROOT_ORG_ID), pamUsage(OTHER_ROOT_ORG_ID)],
      stored: {
        [KeyStorePrefixes.TelemetryPamOrgUsageReportedOrgs]: JSON.stringify([ROOT_ORG_ID, DROPPED_ROOT_ORG_ID])
      }
    });

    const sent = await runPam();

    expect(sent.map(({ groupKey }) => groupKey)).toEqual([ROOT_ORG_ID, OTHER_ROOT_ORG_ID, DROPPED_ROOT_ORG_ID]);
    expect(sent[2].properties).toMatchObject({
      pam_accounts: 0,
      pam_accounts_postgres: 0,
      pam_accounts_rotating: 0,
      pam_member_users: 0,
      pam_users_with_sessions_30d: 0
    });
    expect(savedOrgIds(KeyStorePrefixes.TelemetryPamOrgUsageReportedOrgs)).toEqual([
      [ROOT_ORG_ID, DROPPED_ROOT_ORG_ID, OTHER_ROOT_ORG_ID],
      [ROOT_ORG_ID, OTHER_ROOT_ORG_ID]
    ]);
  });

  test("keeps every org tracked when PostHog refuses a batch, so the next run can still zero them", async () => {
    const { run, savedOrgIds } = setup({
      stored: { [KeyStorePrefixes.TelemetryPamOrgUsageReportedOrgs]: JSON.stringify([DROPPED_ROOT_ORG_ID]) }
    });
    const PostHogMock = (await import("posthog-node")).PostHog as unknown as ReturnType<typeof vi.fn>;
    PostHogMock.mockImplementationOnce(function MockPostHog(_apiKey: string, options: Record<string, unknown>) {
      postHogClients.push({ options, flushes: [], pending: [] });
      return {
        groupIdentify: vi.fn(),
        flush: async () => {
          throw new Error("PostHog refused the batch");
        }
      };
    });

    const { result } = await run(CronJobName.TelemetryPamOrgUsage);

    await expect(result).rejects.toThrow("PostHog refused the batch");
    expect(savedOrgIds(KeyStorePrefixes.TelemetryPamOrgUsageReportedOrgs)).toEqual([
      [DROPPED_ROOT_ORG_ID, ROOT_ORG_ID]
    ]);
  });

  test("sends through its own client that only sends on flush, in batches of 1000", async () => {
    const orgIds = Array.from({ length: 1001 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    const { run, setOrgGroupProperties } = setup({ pam: orgIds.map((orgId) => pamUsage(orgId)) });

    const { result, clients } = await run(CronJobName.TelemetryPamOrgUsage);
    await result;

    const [client] = clients();
    expect(client.options).toMatchObject({ flushInterval: 0, flushAt: 1001, maxQueueSize: 1001 });
    expect(client.flushes.map((batch) => batch.length)).toEqual([1000, 1]);
    expect(setOrgGroupProperties).not.toHaveBeenCalled();
  });

  test("is not registered outside Infisical Cloud", async () => {
    mockConfig.INFISICAL_CLOUD = false;
    const { handlers } = setup();

    expect(handlers.has(CronJobName.TelemetryPamOrgUsage)).toBe(false);
    expect(handlers.has(CronJobName.TelemetryGatewayOrgUsage)).toBe(false);
  });
});

describe("Gateway org usage telemetry job", () => {
  test("writes each root org's gateway counts and CLI versions to its organization group", async () => {
    const { runGateway } = setup({
      gateways: [
        gatewayUsage(ROOT_ORG_ID, {
          gateways: 4,
          reachableGateways: 3,
          directOnlyGateways: 1,
          relayOnlyGateways: 2,
          directAndRelayGateways: 1,
          gatewaysWithUnreportedCliVersion: 1,
          gatewaysWithUnknownCliVersion: 1,
          oldestCliVersion: "0.43.131",
          newestCliVersion: "0.45.14"
        })
      ]
    });

    const [root] = await runGateway();

    expect(root).toMatchObject({ groupType: "organization", groupKey: ROOT_ORG_ID });
    expect(root.properties).toMatchObject({
      gateways: 4,
      gateways_reachable: 3,
      gateways_direct_only: 1,
      gateways_relay_only: 2,
      gateways_direct_and_relay: 1,
      gateways_cli_version_unreported: 1,
      gateways_cli_version_unknown: 1,
      gateway_cli_version_oldest: "0.43.131",
      gateway_cli_version_newest: "0.45.14"
    });
    expect(root.properties.gateway_usage_counted_at).toEqual(expect.any(String));
  });

  test("zeroes a root org whose gateways are all gone, tracked apart from PAM", async () => {
    const { runGateway, savedOrgIds } = setup({
      stored: {
        [KeyStorePrefixes.TelemetryGatewayOrgUsageReportedOrgs]: JSON.stringify([DROPPED_ROOT_ORG_ID]),
        [KeyStorePrefixes.TelemetryPamOrgUsageReportedOrgs]: JSON.stringify([OTHER_ROOT_ORG_ID])
      }
    });

    const sent = await runGateway();

    expect(sent.map(({ groupKey }) => groupKey)).toEqual([ROOT_ORG_ID, DROPPED_ROOT_ORG_ID]);
    expect(sent[1].properties).toMatchObject({
      gateways: 0,
      gateways_reachable: 0,
      gateway_cli_version_oldest: null,
      gateway_cli_version_newest: null
    });
    expect(savedOrgIds(KeyStorePrefixes.TelemetryGatewayOrgUsageReportedOrgs).at(-1)).toEqual([ROOT_ORG_ID]);
  });
});
