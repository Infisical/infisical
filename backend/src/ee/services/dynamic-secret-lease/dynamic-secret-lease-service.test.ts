import { beforeEach, describe, expect, test, vi } from "vitest";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { FolderGrants } from "@app/domains/secrets-manager/secrets/ce/module";
import { ActorType, AuthMethod } from "@app/lib/auth/actor-types";
import {
  recordDynamicSecretRevocationOutcomeMetric,
  recordDynamicSecretStatusChangeMetric,
  recordDynamicSecretUnrecordedCredentialMetric
} from "@app/lib/telemetry/metrics";

import { DynamicSecretProviders } from "../dynamic-secret/providers/models";
import { dynamicSecretLeaseServiceFactory } from "./dynamic-secret-lease-service";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: () => ({ MAX_LEASE_LIMIT: 100 })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock("@app/lib/telemetry/metrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/telemetry/metrics")>()),
  recordDynamicSecretRevocationOutcomeMetric: vi.fn(),
  recordDynamicSecretStatusChangeMetric: vi.fn(),
  recordDynamicSecretUnrecordedCredentialMetric: vi.fn()
}));

const PROVIDER = DynamicSecretProviders.SqlDatabase;

const dynamicSecretCfg = {
  id: "dynamic-secret-1",
  type: PROVIDER,
  folderId: "folder-1",
  encryptedInput: Buffer.from("{}"),
  defaultTTL: "1h",
  maxTTL: null,
  usernameTemplate: null,
  metadata: []
};

const ALL_PERMISSIONS = [{ action: "manage", subject: "all" }];

const createService = ({
  revocationFailing = false,
  leaseConfig = {} as Record<string, unknown>,
  rules = ALL_PERMISSIONS as { action: string | string[]; subject: string }[],
  ownConnection = undefined as { id: string } | undefined,
  leases = [] as { id: string; config: unknown }[]
} = {}) => {
  const cfg = { ...dynamicSecretCfg, revocationFailing };
  const provider = {
    create: vi.fn(async () => ({ entityId: "entity-1", data: {} })),
    revoke: vi.fn(async () => ({ entityId: "entity-1" }))
  };
  const dynamicSecretLeaseDAL = {
    countLeasesForDynamicSecret: vi.fn(async () => 0),
    create: vi.fn(async () => ({ id: "lease-1" })),
    findById: vi.fn(async () => ({
      id: "lease-1",
      dynamicSecretId: dynamicSecretCfg.id,
      externalEntityId: "entity-1",
      config: leaseConfig,
      encryptedLeaseData: null,
      dynamicSecret: cfg
    })),
    updateById: vi.fn(async () => ({})),
    deleteById: vi.fn(async () => ({})),
    find: vi.fn(async () => leases)
  };
  const dynamicSecretOAuthConnectionDAL = { findOne: vi.fn(async () => ownConnection) };

  const service = dynamicSecretLeaseServiceFactory({
    dynamicSecretLeaseDAL: dynamicSecretLeaseDAL as never,
    dynamicSecretDAL: {
      findOne: vi.fn(async () => ({ ...cfg })),
      update: vi.fn(async (filter: { revocationFailing: boolean }, data: { revocationFailing: boolean }) => {
        if (filter.revocationFailing !== cfg.revocationFailing) return [];
        return [Object.assign(cfg, data)];
      })
    } as never,
    dynamicSecretProviders: { [PROVIDER]: provider } as never,
    dynamicSecretQueueService: {
      setLeaseRevocation: vi.fn(async () => undefined),
      unsetLeaseRevocation: vi.fn(async () => undefined),
      queueFailedRevocation: vi.fn(async () => undefined)
    } as never,
    licenseService: new FakeLicenseService().setPlan("org-1", { dynamicSecret: true }),
    folderDAL: { findBySecretPath: vi.fn(async () => ({ id: "folder-1", envId: "env-1" })) } as never,
    secretsPermissionService: {
      getSecretsPermission: vi.fn(async () => ({
        permission: Permission.fromRules({ rules: rules as never }),
        folderGrants: FolderGrants.none()
      }))
    } as never,
    projectDAL: { findProjectBySlug: vi.fn(async () => ({ id: "project-1" })) } as never,
    kmsDataKeyService: {
      createCipherPairWithDataKey: vi.fn(async () => ({
        encryptor: () => ({ cipherTextBlob: Buffer.from("") }),
        decryptor: () => Buffer.from("{}")
      }))
    } as never,
    userDAL: { findById: vi.fn(async () => undefined) } as never,
    machineIdentityService: { findById: vi.fn(async () => null) } as never,
    secretValidationRuleService: { findConstraintsForGeneratedSecret: vi.fn(async () => ({ ruleNames: [] })) } as never,
    dynamicSecretOAuthConnectionDAL: dynamicSecretOAuthConnectionDAL as never
  });

  return { service, provider, dynamicSecretLeaseDAL, dynamicSecretOAuthConnectionDAL, cfg };
};

const actor = {
  actor: {
    principal: { type: ActorType.USER, id: "user-1", authMethod: AuthMethod.EMAIL },
    org: { id: "org-1" }
  } as unknown as TActorContext,
  projectSlug: "project",
  environmentSlug: "dev",
  path: "/"
};

const outcomeCalls = () => vi.mocked(recordDynamicSecretRevocationOutcomeMetric).mock.calls.map(([params]) => params);

describe("dynamic secret lease service metrics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("manual revocation", () => {
    test("records a success", async () => {
      const { service } = createService();

      await service.revokeLease({ ...actor, leaseId: "lease-1" });

      expect(outcomeCalls()).toEqual([
        { provider: PROVIDER, trigger: "manual", outcome: "success", attemptsExhausted: true }
      ]);
    });

    test("records a failure", async () => {
      const { service, provider } = createService();
      provider.revoke.mockRejectedValueOnce(new Error("connection refused"));

      await service.revokeLease({ ...actor, leaseId: "lease-1" });

      expect(outcomeCalls()).toEqual([
        { provider: PROVIDER, trigger: "manual", outcome: "failure", attemptsExhausted: true }
      ]);
    });

    test("records nothing when a forced revoke swallows the error", async () => {
      const { service, provider } = createService();
      provider.revoke.mockRejectedValueOnce(new Error("connection refused"));

      await service.revokeLease({ ...actor, leaseId: "lease-1", isForced: true });

      expect(outcomeCalls()).toEqual([]);
    });

    test("clears a failing config's flag and records the recovery when a manual revoke succeeds", async () => {
      const { service, cfg } = createService({ revocationFailing: true });

      await service.revokeLease({ ...actor, leaseId: "lease-1" });

      expect(cfg.revocationFailing).toBe(false);
      expect(vi.mocked(recordDynamicSecretStatusChangeMetric).mock.calls).toEqual([
        [{ provider: PROVIDER, newStatus: "healthy" }]
      ]);
    });

    test("leaves a failing config's flag when a forced revoke swallowed the upstream error", async () => {
      const { service, provider, cfg } = createService({ revocationFailing: true });
      provider.revoke.mockRejectedValueOnce(new Error("connection refused"));

      await service.revokeLease({ ...actor, leaseId: "lease-1", isForced: true });

      expect(cfg.revocationFailing).toBe(true);
      expect(vi.mocked(recordDynamicSecretStatusChangeMetric)).not.toHaveBeenCalled();
    });

    test("records a forced revoke that succeeded upstream", async () => {
      const { service } = createService();

      await service.revokeLease({ ...actor, leaseId: "lease-1", isForced: true });

      expect(outcomeCalls()).toEqual([
        { provider: PROVIDER, trigger: "manual", outcome: "success", attemptsExhausted: true }
      ]);
    });
  });

  describe("lease creation cleanup", () => {
    test("counts a credential left upstream when its lease and cleanup both fail", async () => {
      const { service, provider, dynamicSecretLeaseDAL } = createService();
      dynamicSecretLeaseDAL.create.mockRejectedValueOnce(new Error("insert failed"));
      provider.revoke.mockRejectedValueOnce(new Error("connection refused"));

      await expect(service.create({ ...actor, name: "db" })).rejects.toThrow("insert failed");

      expect(vi.mocked(recordDynamicSecretUnrecordedCredentialMetric)).toHaveBeenCalledWith({ provider: PROVIDER });
    });

    test("does not count a credential the cleanup revoked", async () => {
      const { service, dynamicSecretLeaseDAL } = createService();
      dynamicSecretLeaseDAL.create.mockRejectedValueOnce(new Error("insert failed"));

      await expect(service.create({ ...actor, name: "db" })).rejects.toThrow("insert failed");

      expect(vi.mocked(recordDynamicSecretUnrecordedCredentialMetric)).not.toHaveBeenCalled();
    });
  });
});

describe("leases that hold a user's OAuth token", () => {
  const LEASE_ONLY = [{ action: ["read-root-credential", "lease"], subject: "dynamic-secrets" }];
  const leases = [
    { id: "own-lease", config: { connectionId: "own-connection" } },
    { id: "other-lease", config: { connectionId: "other-connection" } }
  ];

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("someone who can't manage user credentials lists only the leases from their own connection", async () => {
    const { service } = createService({
      rules: LEASE_ONLY,
      ownConnection: { id: "own-connection" },
      leases
    });

    const { leases: listed } = await service.listLeases({ ...actor, name: "db" });

    expect(listed.map(({ id }) => id)).toEqual(["own-lease"]);
  });

  test("someone without a connection lists no leases", async () => {
    const { service } = createService({ rules: LEASE_ONLY, leases });

    const { leases: listed } = await service.listLeases({ ...actor, name: "db" });

    expect(listed).toEqual([]);
  });

  test("someone who manages user credentials lists every lease", async () => {
    const { service, dynamicSecretOAuthConnectionDAL } = createService({ leases });

    const { leases: listed } = await service.listLeases({ ...actor, name: "db" });

    expect(listed.map(({ id }) => id)).toEqual(["own-lease", "other-lease"]);
    expect(dynamicSecretOAuthConnectionDAL.findOne).not.toHaveBeenCalled();
  });

  test("someone who can't manage user credentials can't read, renew or revoke another user's lease", async () => {
    const { service, provider } = createService({
      rules: LEASE_ONLY,
      ownConnection: { id: "own-connection" },
      leaseConfig: { connectionId: "other-connection" }
    });
    const request = { ...actor, leaseId: "lease-1" };

    await expect(service.getLeaseDetails(request)).rejects.toThrow("Dynamic secret lease with ID 'lease-1' not found");
    await expect(service.renewLease({ ...request, ttl: "1h" })).rejects.toThrow(
      "Dynamic secret lease with ID 'lease-1' not found"
    );
    await expect(service.revokeLease(request)).rejects.toThrow("Dynamic secret lease with ID 'lease-1' not found");
    expect(provider.revoke).not.toHaveBeenCalled();
  });

  test("someone who can't manage user credentials can revoke their own lease", async () => {
    const { service, provider } = createService({
      rules: LEASE_ONLY,
      ownConnection: { id: "own-connection" },
      leaseConfig: { connectionId: "own-connection" }
    });

    await service.revokeLease({ ...actor, leaseId: "lease-1" });

    expect(provider.revoke).toHaveBeenCalled();
  });

  test("anyone who can lease keeps seeing every lease that holds no user's token", async () => {
    const { service, dynamicSecretOAuthConnectionDAL } = createService({
      rules: LEASE_ONLY,
      leases: [
        { id: "lease-a", config: null },
        { id: "lease-b", config: {} }
      ]
    });

    const { leases: listed } = await service.listLeases({ ...actor, name: "db" });

    expect(listed).toHaveLength(2);
    expect(dynamicSecretOAuthConnectionDAL.findOne).not.toHaveBeenCalled();
  });

  test("a caller can't mark a lease as holding a user's token", async () => {
    const { service, provider, dynamicSecretLeaseDAL } = createService();

    await service.create({ ...actor, name: "db", config: { connectionId: "someone-else", namespace: "team-a" } });

    expect(provider.create).toHaveBeenCalledWith(
      expect.objectContaining({ config: { connectionId: undefined, namespace: "team-a" } })
    );
    expect(dynamicSecretLeaseDAL.create).toHaveBeenCalledWith(
      expect.objectContaining({ config: { connectionId: undefined, namespace: "team-a" } })
    );
  });
});
