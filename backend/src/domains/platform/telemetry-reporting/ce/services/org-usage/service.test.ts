import { describe, expect, test, vi } from "vitest";

import type { TGatewayUsageCounts } from "../../models/gateway-org-usage";
import type { TPamUsageCounts } from "../../models/pam-org-usage";
import { buildTelemetryReporting } from "../../testing/build-telemetry-reporting";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const PAM_LIST = "telemetry-pam-org-usage-reported-orgs";
const GATEWAY_LIST = "telemetry-gateway-org-usage-reported-orgs";

const NO_PAM: TPamUsageCounts = {
  accounts: 0,
  accountsByType: { postgres: 0, "windows-ad": 0 },
  rotatingAccounts: 0,
  accountsWithSessionsLast30Days: 0,
  usersWithSessionsLast30Days: 0,
  identitiesWithSessionsLast30Days: 0,
  memberUsers: 0,
  memberIdentities: 0
};

const pam = (rootOrgId: string, overrides: Partial<TPamUsageCounts> = {}) => ({ rootOrgId, ...NO_PAM, ...overrides });

const gateways = (rootOrgId: string, overrides: Partial<TGatewayUsageCounts> = {}) => ({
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

const setup = async ({
  pamUsage = [],
  gatewayUsage = [],
  stored = {}
}: {
  pamUsage?: ReturnType<typeof pam>[];
  gatewayUsage?: ReturnType<typeof gateways>[];
  stored?: Record<string, string[]>;
} = {}) => {
  const built = buildTelemetryReporting({
    pamOrgUsageService: { getUsageByRootOrg: async () => pamUsage, getEmptyUsage: () => NO_PAM },
    gatewayReadService: { getUsageByRootOrg: async () => gatewayUsage },
    certManagerService: {
      getPkiUsageByRootOrg: async () => [
        { rootOrgId: "org-1", cas: 3, internalCas: 2, activeCertificates: 9, wildcardCertificates: 1 }
      ]
    } as never
  });
  await Promise.all(Object.entries(stored).map(([key, orgIds]) => built.keyStore.setItem(key, JSON.stringify(orgIds))));
  const setItem = vi.spyOn(built.keyStore, "setItem");
  const savedLists = (key: string) =>
    setItem.mock.calls
      .filter(([savedKey]) => savedKey === key)
      .map(([, value]) => JSON.parse(String(value)) as string[]);
  return { ...built.module, ...built, savedLists, sent: built.clients.groupBatches.groups };
};

const countedAt = expect.any(String) as unknown;

describe("OrgUsageService.reportPam", () => {
  test("should write each root org's counts, zero for account types it has none of", async () => {
    // Setup
    const { module, sent } = await setup({
      pamUsage: [
        pam("org-1", {
          accounts: 2,
          accountsByType: { postgres: 0, "windows-ad": 2 },
          rotatingAccounts: 1,
          accountsWithSessionsLast30Days: 4,
          usersWithSessionsLast30Days: 3,
          identitiesWithSessionsLast30Days: 5,
          memberUsers: 7,
          memberIdentities: 6
        })
      ]
    });

    // Action
    await module.orgUsageService.reportPam();

    // Assert
    expect(sent).toEqual([
      {
        organizationId: "org-1",
        properties: {
          pam_accounts: 2,
          pam_accounts_postgres: 0,
          pam_accounts_windows_ad: 2,
          pam_accounts_rotating: 1,
          pam_accounts_with_sessions_30d: 4,
          pam_member_users: 7,
          pam_member_identities: 6,
          pam_users_with_sessions_30d: 3,
          pam_identities_with_sessions_30d: 5,
          pam_usage_counted_at: countedAt
        }
      }
    ]);
  });

  test("should zero an org reported last run that has no PAM accounts now, then forget it", async () => {
    // Setup
    const { module, sent, savedLists } = await setup({
      pamUsage: [pam("org-1", { accounts: 1 }), pam("org-2", { accounts: 1 })],
      stored: { [PAM_LIST]: ["org-1", "dropped"] }
    });

    // Action
    await module.orgUsageService.reportPam();

    // Assert
    expect(sent.map(({ organizationId }) => organizationId)).toEqual(["org-1", "org-2", "dropped"]);
    expect(sent[2].properties).toMatchObject({ pam_accounts: 0, pam_accounts_postgres: 0, pam_member_users: 0 });
    expect(savedLists(PAM_LIST)).toEqual([
      ["org-1", "dropped", "org-2"],
      ["org-1", "org-2"]
    ]);
  });

  test("should keep every org tracked when PostHog refuses a batch", async () => {
    // Setup
    const { module, clients, savedLists } = await setup({
      pamUsage: [pam("org-1")],
      stored: { [PAM_LIST]: ["dropped"] }
    });
    clients.groupBatches.flushError = new Error("PostHog refused the batch");

    // Action
    const result = module.orgUsageService.reportPam();

    // Assert
    await expect(result).rejects.toThrow("PostHog refused the batch");
    expect(savedLists(PAM_LIST)).toEqual([["dropped", "org-1"]]);
  });

  test("should send in batches of 1000", async () => {
    // Setup
    const { module, clients } = await setup({ pamUsage: Array.from({ length: 1001 }, (_, i) => pam(`org-${i}`)) });

    // Action
    await module.orgUsageService.reportPam();

    // Assert
    expect(clients.groupBatches.flushedGroupCounts).toEqual([1000, 1]);
  });
});

describe("OrgUsageService.reportGateways", () => {
  test("should write gateway counts and zero dropped orgs, tracked apart from PAM", async () => {
    // Setup
    const { module, sent, savedLists } = await setup({
      gatewayUsage: [
        gateways("org-1", {
          gateways: 4,
          reachableGateways: 3,
          directOnlyGateways: 1,
          relayOnlyGateways: 2,
          directAndRelayGateways: 5,
          gatewaysWithUnreportedCliVersion: 6,
          gatewaysWithUnknownCliVersion: 7,
          newestCliVersion: "0.45.14"
        })
      ],
      stored: { [GATEWAY_LIST]: ["dropped"], [PAM_LIST]: ["pam-only"] }
    });

    // Action
    await module.orgUsageService.reportGateways();

    // Assert
    expect(sent).toEqual([
      {
        organizationId: "org-1",
        properties: {
          gateways: 4,
          gateways_reachable: 3,
          gateways_direct_only: 1,
          gateways_relay_only: 2,
          gateways_direct_and_relay: 5,
          gateways_cli_version_unreported: 6,
          gateways_cli_version_unknown: 7,
          gateway_cli_version_oldest: "0.43.131",
          gateway_cli_version_newest: "0.45.14",
          gateway_usage_counted_at: countedAt
        }
      },
      {
        organizationId: "dropped",
        properties: expect.objectContaining({ gateways: 0, gateway_cli_version_oldest: null }) as unknown
      }
    ]);
    expect(savedLists(GATEWAY_LIST).at(-1)).toEqual(["org-1"]);
    expect(savedLists(PAM_LIST)).toEqual([]);
  });
});

describe("OrgUsageService.reportPki", () => {
  test("should write PKI counts through the shared client", async () => {
    // Setup
    const { module, clients } = await setup();

    // Action
    await module.orgUsageService.reportPki();

    // Assert
    expect(clients.shared.groups).toEqual([
      {
        organizationId: "org-1",
        properties: {
          pki_active_certificates: 9,
          pki_wildcard_certificates: 1,
          pki_internal_cas: 2,
          pki_cas: 3,
          pki_usage_counted_at: countedAt
        }
      }
    ]);
  });
});
