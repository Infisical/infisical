import zlib from "node:zlib";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { TPamRootOrgUsage } from "@app/ee/services/pam-account/pam-account-dal";
import { PamAccountType } from "@app/ee/services/pam/pam-enums";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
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
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

// eslint-disable-next-line import/first
import { telemetryQueueServiceFactory } from "./telemetry-queue";

const ROOT_ORG_ID = "6b3c0e2a-8d4f-4a51-9c6e-2f1d7a8b9c0d";

type TSentMessage = { event: string; properties: { $group_key: string; $group_set: Record<string, unknown> } };

// posthog-node itself, with only its HTTP call replaced, so a release that stops flush() from waiting for queued
// group updates fails here.
describe("org usage jobs with the real PostHog client", () => {
  let status = 200;
  let batches: TSentMessage[][] = [];

  beforeEach(() => {
    status = 200;
    batches = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, options: { body: string | Uint8Array; headers?: Record<string, string> }) => {
        const body =
          options.headers?.["Content-Encoding"] === "gzip"
            ? zlib.gunzipSync(options.body as Uint8Array).toString()
            : String(options.body);
        if (status === 200) batches.push((JSON.parse(body) as { batch: TSentMessage[] }).batch);
        return new Response(JSON.stringify({ status: status === 200 ? 1 : 0 }), { status });
      })
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const runPamJob = () => {
    let handler: (() => Promise<void>) | undefined;
    const keyStore = {
      getItem: vi.fn(async () => null),
      deleteItem: vi.fn(),
      setItemWithExpiry: vi.fn<TKeyStoreFactory["setItemWithExpiry"]>(async () => "OK")
    };
    const usage: TPamRootOrgUsage = {
      rootOrgId: ROOT_ORG_ID,
      accounts: 1,
      accountsByType: { [PamAccountType.Postgres]: 1 },
      rotatingAccounts: 0,
      accountsWithSessionsLast30Days: 0,
      usersWithSessionsLast30Days: 0,
      identitiesWithSessionsLast30Days: 0
    };

    telemetryQueueServiceFactory({
      instanceConfigService: {} as never,
      cronJob: {
        register: ({ name, handler: registered }: { name: string; handler: () => Promise<void> }) => {
          if (name === CronJobName.TelemetryPamOrgUsage) handler = registered;
        }
      } as unknown as TCronJobFactory,
      keyStore,
      telemetryDAL: {} as never,
      certManagerService: {} as never,
      pamAccountDAL: { getUsageByRootOrg: async () => [usage] },
      gatewayV2DAL: { getUsageByRootOrg: async () => [] },
      projectsService: { countProjectIdentitiesByKind: async () => ({ users: 1, identities: 0 }) },
      telemetryService: { processAggregatedEvents: vi.fn(), setOrgGroupProperties: vi.fn() }
    }).startPamOrgUsageJob();

    return { result: handler!(), keyStore };
  };

  test("delivers a single org's snapshot on the job's flush", async () => {
    const { result, keyStore } = runPamJob();
    await result;

    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(1);
    const [{ event, properties }] = batches[0];
    expect(event).toBe("$groupidentify");
    expect(properties.$group_key).toBe(ROOT_ORG_ID);
    expect(properties.$group_set).toMatchObject({ pam_accounts: 1, pam_member_users: 1 });
    expect(keyStore.setItemWithExpiry).toHaveBeenLastCalledWith(
      KeyStorePrefixes.TelemetryPamOrgUsageReportedOrgs,
      expect.any(Number),
      JSON.stringify([ROOT_ORG_ID])
    );
  });

  test("fails the run when PostHog refuses the batch", async () => {
    status = 400;

    const { result, keyStore } = runPamJob();

    await expect(result).rejects.toThrow("status=400");
    // Only the list saved before sending, which keeps the org tracked.
    expect(keyStore.setItemWithExpiry).toHaveBeenCalledTimes(1);
  });
});
