import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";

import { PamDiscoveryRunTrigger } from "./pam-discovery-enums";
import { pamDiscoverySourceServiceFactory } from "./pam-discovery-source-service";

const config = vi.hoisted(() => ({ isCloud: true }));
const scanResult = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));

vi.mock("@app/lib/config/env", () => ({ getConfig: () => config }));
vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock("./pam-discovery-factory", () => ({
  PAM_DISCOVERY_FACTORY_MAP: new Proxy({}, { get: () => () => ({ scan: async () => scanResult.value }) })
}));

const ORG_ID = "org-1";
const SOURCE_ID = "source-1";

const discovered = (fingerprint: string) => ({ fingerprint, accountType: "postgres", name: fingerprint, details: {} });
const dependency = (fingerprint: string, name: string) => ({
  fingerprint,
  machine: "host-1",
  type: "windows-service",
  name,
  data: {}
});

const setup = ({
  plan,
  stored,
  accounts,
  dependencies = [],
  storedDependencies = [],
  machineErrors = []
}: {
  plan: Record<string, number | null | undefined>;
  stored: string[];
  accounts: ReturnType<typeof discovered>[];
  dependencies?: ReturnType<typeof dependency>[];
  storedDependencies?: (ReturnType<typeof dependency> & { discoveredAccountId?: string })[];
  machineErrors?: { machine: string; error: string }[];
}) => {
  scanResult.value = {
    accounts,
    machineErrors: [...machineErrors],
    dependencies,
    scannedDependencyMachines: dependencies.length ? ["host-1"] : [],
    scannedAccountMachines: []
  };
  const links = [...stored, ...accounts.map((a) => a.fingerprint)].map((fingerprint) => ({
    id: `id-${fingerprint}`,
    fingerprint,
    importedAccountId: null,
    accountType: "postgres"
  }));
  const pamDiscoveredAccountDAL = {
    findFingerprintLinks: vi
      .fn()
      .mockResolvedValueOnce(stored.map((fingerprint) => ({ id: `id-${fingerprint}`, fingerprint })))
      .mockResolvedValue(links),
    transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb({})),
    upsertByFingerprint: vi
      .fn<(sourceId: string, fingerprint: string, data: unknown) => Promise<{ isNew: boolean }>>()
      .mockResolvedValue({ isNew: true }),
    markStale: vi.fn(),
    deleteByIds: vi.fn()
  };
  const pamAccountDependencyDAL = {
    transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb({})),
    find: vi.fn(async () => storedDependencies),
    upsertByIdentity: vi.fn(async () => ({ id: "dep", isNew: true })),
    deleteStaleForSource: vi.fn()
  };
  const pamDiscoverySourceRunDAL = { create: vi.fn(async () => ({ id: "run-1" })), updateById: vi.fn() };
  const service = pamDiscoverySourceServiceFactory({
    pamDiscoverySourceDAL: {
      updateById: vi.fn(),
      findById: vi.fn(async () => ({
        id: SOURCE_ID,
        projectId: "project-1",
        discoveryType: "postgres",
        credentialAccountId: "cred-1",
        discoveryConfiguration: {},
        gatewayId: "gw-1"
      }))
    },
    projectDAL: { findById: vi.fn(async () => ({ id: "project-1", orgId: ORG_ID })) },
    pamDiscoverySourceRunDAL,
    pamDiscoveredAccountDAL,
    pamAccountDependencyDAL,
    pamAccountDAL: {
      findByIdWithDetails: vi.fn(async () => ({
        id: "cred-1",
        accountType: "postgres",
        encryptedConnectionDetails: Buffer.from("{}"),
        encryptedCredentials: Buffer.from("{}")
      }))
    },
    kmsDataKeyService: {
      createCipherPairWithDataKey: vi.fn(async () => ({
        encryptor: () => ({ cipherTextBlob: Buffer.from("x") }),
        decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
      }))
    },
    gatewayPoolService: { resolveEffectiveGatewayId: vi.fn(async () => "gw-1") },
    auditLogService: { createAuditLog: vi.fn() },
    licenseService: new FakeLicenseService().setPlan(ORG_ID, plan)
  } as never);
  return {
    run: () => service.runScan(SOURCE_ID, PamDiscoveryRunTrigger.Manual),
    pamDiscoveredAccountDAL,
    pamAccountDependencyDAL,
    pamDiscoverySourceRunDAL
  };
};

const storedMachineErrors = (runDAL: { updateById: ReturnType<typeof vi.fn> }) => {
  const update = runDAL.updateById.mock.calls[0][1] as { machineErrors: string | null };
  return JSON.parse(update.machineErrors ?? "[]") as { machine: string; error: string }[];
};

describe("PAM discovery scan caps", () => {
  beforeEach(() => {
    config.isCloud = true;
  });

  test("refreshes stored accounts and stores new ones only up to the cap", async () => {
    const { run, pamDiscoveredAccountDAL, pamDiscoverySourceRunDAL } = setup({
      plan: { pamDiscoveredAccountsPerSourceLimit: 3 },
      stored: ["a", "b"],
      accounts: ["a", "b", "c", "d", "e"].map(discovered)
    });
    await run();
    const upserted = pamDiscoveredAccountDAL.upsertByFingerprint.mock.calls.map((call) => call[1]);
    expect(upserted).toEqual(["a", "b", "c"]);
    const errors = storedMachineErrors(pamDiscoverySourceRunDAL);
    expect(errors).toHaveLength(1);
    expect(errors[0].error).toContain("2 newly found accounts were not stored");
  });

  test("stores every account when the plan sets no cap", async () => {
    const { run, pamDiscoveredAccountDAL } = setup({
      plan: {},
      stored: [],
      accounts: ["a", "b", "c"].map(discovered)
    });
    await run();
    expect(pamDiscoveredAccountDAL.upsertByFingerprint).toHaveBeenCalledTimes(3);
  });

  test("keeps at most the cap of dependencies per account", async () => {
    const { run, pamAccountDependencyDAL, pamDiscoverySourceRunDAL } = setup({
      plan: { pamDependenciesPerAccountLimit: 2 },
      stored: [],
      accounts: [discovered("a")],
      dependencies: [dependency("a", "svc-1"), dependency("a", "svc-2"), dependency("a", "svc-3")]
    });
    await run();
    expect(pamAccountDependencyDAL.upsertByIdentity).toHaveBeenCalledTimes(2);
    const errors = storedMachineErrors(pamDiscoverySourceRunDAL);
    expect(errors).toHaveLength(1);
    expect(errors[0].error).toContain("1 dependencies were not stored");
  });

  test("never caps self-hosted scans", async () => {
    config.isCloud = false;
    const { run, pamDiscoveredAccountDAL } = setup({
      plan: { pamDiscoveredAccountsPerSourceLimit: 1 },
      stored: [],
      accounts: ["a", "b", "c"].map(discovered)
    });
    await run();
    expect(pamDiscoveredAccountDAL.upsertByFingerprint).toHaveBeenCalledTimes(3);
  });

  test("refreshes stored dependencies even when the account is already at its cap", async () => {
    const { run, pamAccountDependencyDAL, pamDiscoverySourceRunDAL } = setup({
      plan: { pamDependenciesPerAccountLimit: 2 },
      stored: [],
      accounts: [discovered("a")],
      storedDependencies: [dependency("a", "svc-1"), dependency("a", "svc-2")],
      dependencies: [dependency("a", "svc-1"), dependency("a", "svc-2"), dependency("a", "svc-3")]
    });
    await run();
    expect(pamAccountDependencyDAL.upsertByIdentity).toHaveBeenCalledTimes(2);
    expect(pamAccountDependencyDAL.deleteStaleForSource).toHaveBeenCalled();
    expect(storedMachineErrors(pamDiscoverySourceRunDAL)[0].error).toContain("1 dependencies were not stored");
  });

  test("replaces a dependency the scan prunes when the account is at its cap", async () => {
    const { run, pamAccountDependencyDAL, pamDiscoverySourceRunDAL } = setup({
      plan: { pamDependenciesPerAccountLimit: 1 },
      stored: ["a"],
      accounts: [discovered("a")],
      storedDependencies: [{ ...dependency("a", "svc-old"), discoveredAccountId: "id-a" }],
      dependencies: [dependency("a", "svc-new")]
    });
    await run();
    expect(pamAccountDependencyDAL.upsertByIdentity).toHaveBeenCalledWith(expect.objectContaining({ name: "svc-new" }));
    expect(storedMachineErrors(pamDiscoverySourceRunDAL)).toHaveLength(0);
  });

  test("keeps the limit notice when the scan also has hundreds of machine errors", async () => {
    const { run, pamDiscoverySourceRunDAL } = setup({
      plan: { pamDiscoveredAccountsPerSourceLimit: 1 },
      stored: [],
      accounts: ["a", "b"].map(discovered),
      machineErrors: Array.from({ length: 600 }, (_, i) => ({ machine: `host-${i}`, error: "unreachable" }))
    });
    await run();
    const errors = storedMachineErrors(pamDiscoverySourceRunDAL);
    expect(errors[0].machine).toBe("Discovery limit");
    expect(errors[0].error).toContain("1 newly found accounts were not stored");
  });
});
