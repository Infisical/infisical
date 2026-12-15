import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { TTransaction } from "@app/domains/lib/transactions";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionAppConnectionActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";

import { CREDENTIAL_ROTATION_PROVIDERS } from "../../clients/credential-rotation/credential-rotation-providers";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  AppConnectionCredentialRotationStatus,
  AppConnectionCredentialRotationStrategy
} from "../../models/credential-rotation/app-connection-credential-rotation-enums";
import { LdapConnectionMethod, LdapProvider } from "../../models/providers/ldap/ldap-connection-enums";
import { buildAppConnections } from "../../testing/build-app-connections";
import { TAppConnectionsStores } from "../dependencies";
import {
  createCredentialRotation,
  TUpdateAppConnectionCredentialRotationDTO,
  updateCredentialRotation
} from "../helpers/credential-rotation-changes";

const provider = {
  validateConnectionMethod: vi.fn(),
  issueInitialCredentials: vi.fn(),
  createCredential: vi.fn(),
  mergeCredentials: vi.fn(),
  revokeCredential: vi.fn()
};

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

vi.mock("../../clients/credential-rotation/ldap/provider", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../clients/credential-rotation/ldap/provider")>()),
  ldapCredentialRotationProviderFactory: () => provider
}));

const NOW = new Date("2026-12-14T10:00:00.000Z");
const ROTATION_TIMING = { isDevelopmentMode: false, isTestMode: false };
const STORED_CREDENTIALS = {
  provider: LdapProvider.ActiveDirectory,
  url: "ldaps://example.com",
  dn: "CN=svc,DC=example,DC=com",
  password: "current"
};
const STRATEGY_CONFIG = { dn: "CN=svc,DC=example,DC=com" };

// The fake KMS stores plaintext, so a test reads and writes encrypted columns as JSON.
const encrypted = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
const decrypted = (value: Buffer | null | undefined) =>
  value ? (JSON.parse(value.toString()) as Record<string, unknown>) : value;

const build = ({
  credentials = STORED_CREDENTIALS,
  ...buildOptions
}: { credentials?: object } & Pick<
  Parameters<typeof buildAppConnections>[0] & object,
  "orgPermission" | "providers"
> = {}) => {
  const lock = { release: vi.fn().mockResolvedValue(undefined) };
  const acquireLock = vi.fn().mockResolvedValue(lock);
  const queue = vi.fn().mockResolvedValue(undefined);
  const built = buildAppConnections({
    ...buildOptions,
    gateway: { gatewayConnectionService: {} as never, gatewayRoutingService: {} as never },
    keyStore: { acquireLock },
    queueService: { queue, start: vi.fn(), upsertJobScheduler: vi.fn() }
  });
  const connection = built.state.seed({
    app: AppConnectionProvider.LDAP,
    orgId: "org-1",
    method: LdapConnectionMethod.SimpleBind,
    encryptedCredentials: encrypted(credentials)
  });

  const seedRotation = (overrides: Record<string, unknown> = {}) => {
    const rotation = {
      id: "rotation-1",
      connectionId: connection.id,
      strategy: AppConnectionCredentialRotationStrategy.LdapPassword,
      encryptedStrategyConfig: encrypted(STRATEGY_CONFIG),
      rotationInterval: 7,
      rotateAtUtc: { hours: 3, minutes: 0 },
      rotationStatus: AppConnectionCredentialRotationStatus.Success,
      lastRotationAttemptedAt: new Date("2026-12-10T05:00:00.000Z"),
      lastRotatedAt: new Date("2026-12-10T05:00:00.000Z"),
      encryptedLastRotationMessage: null,
      lastRotationJobId: null,
      nextRotationAt: new Date("2026-12-17T03:00:00.000Z"),
      activeIndex: 0,
      encryptedGeneratedCredentials: encrypted([{ password: "current" }, { password: "previous" }]),
      createdAt: NOW,
      updatedAt: NOW,
      ...overrides
    };
    built.state.rotations.set(rotation.id, rotation as never);
    built.state.connections.set(connection.id, {
      ...built.state.connections.get(connection.id)!,
      isAutoRotationEnabled: rotation.nextRotationAt !== null
    });
    return rotation;
  };

  const storedRotation = () => [...built.state.rotations.values()][0];
  const storedConnection = () => built.state.connections.get(connection.id)!;

  const changeDeps = (stores: TAppConnectionsStores, tx: TTransaction) => ({
    stores,
    dataKeyService: built.kmsDataKeyService.within(tx),
    rotationProviders: CREDENTIAL_ROTATION_PROVIDERS,
    providerServices: { gatewayConnectionService: {} as never, gatewayRoutingService: {} as never },
    timing: ROTATION_TIMING
  });
  const createRotation = (rotationInterval = 30, rotateAtUtc = { hours: 0, minutes: 0 }) =>
    built.transactionRunner.run(({ stores, tx }) =>
      createCredentialRotation(changeDeps(stores, tx), { connectionId: connection.id, rotationInterval, rotateAtUtc })
    );
  const updateRotation = (change: Omit<TUpdateAppConnectionCredentialRotationDTO, "connectionId">) =>
    built.transactionRunner.run(({ stores }) =>
      updateCredentialRotation(stores, { connectionId: connection.id, ...change }, ROTATION_TIMING)
    );
  const rotate = (
    options: { shouldSendNotification?: boolean; isFinalAttempt?: boolean; isManualRotation?: boolean } = {}
  ) =>
    built.credentialRotationService.rotateCredentials("rotation-1", {
      jobId: "job-1",
      shouldSendNotification: true,
      isFinalAttempt: true,
      ...options
    });

  return {
    ...built,
    connection,
    lock,
    acquireLock,
    queue,
    seedRotation,
    storedRotation,
    storedConnection,
    createRotation,
    updateRotation,
    rotate
  };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  Object.values(provider).forEach((fn) => fn.mockReset());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createRotation", () => {
  test("writes nothing when the provider fails to issue credentials", async () => {
    provider.issueInitialCredentials.mockRejectedValue(new Error("LDAP bind failed"));
    const { storedConnection, state, createRotation } = build();

    await expect(createRotation()).rejects.toThrow("LDAP bind failed");

    expect(decrypted(storedConnection().encryptedCredentials)).toEqual(STORED_CREDENTIALS);
    expect(state.rotations.size).toBe(0);
  });

  test("stores the issued credentials and the schedule, and leaves revocation to the caller", async () => {
    const postCommitCallback = vi.fn();
    const updatedCredentials = { ...STORED_CREDENTIALS, password: "new" };
    provider.issueInitialCredentials.mockResolvedValue({
      strategyConfig: STRATEGY_CONFIG,
      generatedCredentials: [{ password: "new" }, null],
      updatedCredentials,
      postCommitCallback
    });
    const { storedConnection, storedRotation, connection, createRotation } = build();

    const result = await createRotation();

    expect(provider.issueInitialCredentials).toHaveBeenCalledWith(STORED_CREDENTIALS, 30);
    expect(decrypted(storedConnection().encryptedCredentials)).toEqual(updatedCredentials);
    const rotation = storedRotation()!;
    expect(rotation).toMatchObject({
      connectionId: connection.id,
      strategy: AppConnectionCredentialRotationStrategy.LdapPassword,
      rotationInterval: 30,
      rotateAtUtc: { hours: 0, minutes: 0 },
      rotationStatus: AppConnectionCredentialRotationStatus.Success,
      lastRotatedAt: NOW,
      lastRotationAttemptedAt: NOW,
      activeIndex: 0,
      // Created after today's 00:00, so the first rotation skips a day.
      nextRotationAt: new Date("2027-01-14T00:00:00.000Z")
    });
    expect(decrypted(rotation.encryptedStrategyConfig)).toEqual(STRATEGY_CONFIG);
    expect(decrypted(rotation.encryptedGeneratedCredentials)).toEqual([{ password: "new" }, null]);
    expect(result.postCommitCallback).toBe(postCommitCallback);
    expect(postCommitCallback).not.toHaveBeenCalled();
  });

  test("refuses a connection that already has a rotation", async () => {
    const { seedRotation, createRotation } = build();
    seedRotation();

    await expect(createRotation()).rejects.toThrow("Credential rotation is already configured for this connection");
    expect(provider.issueInitialCredentials).not.toHaveBeenCalled();
  });

  test("refuses a connection no strategy rotates", async () => {
    const { state, connection, createRotation } = build();
    state.connections.set(connection.id, {
      ...state.connections.get(connection.id)!,
      app: AppConnectionProvider.GitHub
    });

    await expect(createRotation()).rejects.toThrow(
      `Credential rotation is not supported for ${AppConnectionProvider.GitHub} connections with ${LdapConnectionMethod.SimpleBind} method`
    );
  });
});

describe("updateRotation", () => {
  test("refuses a connection without a rotation", async () => {
    const { updateRotation } = build();

    await expect(updateRotation({ isAutoRotationEnabled: false })).rejects.toThrow(
      "Credential rotation is not configured for this connection"
    );
  });

  test("pausing keeps the schedule and stops the next run", async () => {
    const { seedRotation, storedRotation, storedConnection, updateRotation } = build();
    seedRotation();

    await updateRotation({ isAutoRotationEnabled: false, rotationInterval: 99 });

    expect(storedConnection().isAutoRotationEnabled).toBe(false);
    expect(storedRotation()).toMatchObject({
      nextRotationAt: null,
      rotationInterval: 7,
      rotateAtUtc: { hours: 3, minutes: 0 }
    });
  });

  test("resuming a paused rotation schedules it from the last rotation", async () => {
    const { seedRotation, storedRotation, storedConnection, updateRotation } = build();
    seedRotation({ nextRotationAt: null });

    await updateRotation({ isAutoRotationEnabled: true });

    expect(storedConnection().isAutoRotationEnabled).toBe(true);
    expect(storedRotation()).toMatchObject({
      rotationInterval: 7,
      rotateAtUtc: { hours: 3, minutes: 0 },
      nextRotationAt: new Date("2026-12-17T03:00:00.000Z")
    });
  });

  test("resuming with a new schedule stores it and schedules from it", async () => {
    const { seedRotation, storedRotation, updateRotation } = build();
    seedRotation({ nextRotationAt: null });

    await updateRotation({ isAutoRotationEnabled: true, rotationInterval: 14, rotateAtUtc: { hours: 6, minutes: 30 } });

    expect(storedRotation()).toMatchObject({
      rotationInterval: 14,
      rotateAtUtc: { hours: 6, minutes: 30 },
      nextRotationAt: new Date("2026-12-24T06:30:00.000Z")
    });
  });

  test("resuming a rotation that never ran schedules it from now", async () => {
    const { seedRotation, storedRotation, updateRotation } = build();
    seedRotation({ nextRotationAt: null, lastRotatedAt: null });

    await updateRotation({ isAutoRotationEnabled: true });

    expect(storedRotation()?.nextRotationAt).toEqual(new Date("2026-12-21T03:00:00.000Z"));
  });

  test("changing the schedule of a running rotation reschedules it from the last rotation", async () => {
    const { seedRotation, storedRotation, storedConnection, updateRotation } = build();
    seedRotation();

    await updateRotation({ rotationInterval: 30 });

    expect(storedConnection().isAutoRotationEnabled).toBe(true);
    expect(storedRotation()).toMatchObject({
      rotationInterval: 30,
      rotateAtUtc: { hours: 3, minutes: 0 },
      nextRotationAt: new Date("2027-01-09T03:00:00.000Z")
    });
  });

  test("changing the schedule of a rotation that never ran keeps its next run", async () => {
    const { seedRotation, storedRotation, updateRotation } = build();
    seedRotation({ lastRotatedAt: null });

    await updateRotation({ rotateAtUtc: { hours: 8, minutes: 15 } });

    expect(storedRotation()).toMatchObject({
      rotateAtUtc: { hours: 8, minutes: 15 },
      nextRotationAt: new Date("2026-12-17T03:00:00.000Z")
    });
  });

  test("enabling a running rotation with no other change only marks the connection", async () => {
    const { seedRotation, storedRotation, storedConnection, state, connection, updateRotation } = build();
    const seeded = seedRotation();
    state.connections.set(connection.id, { ...storedConnection(), isAutoRotationEnabled: false });

    await updateRotation({ isAutoRotationEnabled: true });

    expect(storedConnection().isAutoRotationEnabled).toBe(true);
    expect(storedRotation()).toMatchObject({
      rotationInterval: seeded.rotationInterval,
      nextRotationAt: seeded.nextRotationAt
    });
  });
});

describe("updateAppConnection rotation changes", () => {
  const actor = actorContext({ principal: userPrincipal(), org: actorOrg({ id: "org-1" }) });
  const editor = Permission.fromRules({
    rules: [{ action: OrgPermissionAppConnectionActions.Edit, subject: OrgPermissionSubjects.AppConnections }]
  });
  const NEW_CREDENTIALS = { ...STORED_CREDENTIALS, password: "replaced" };

  const buildForUpdate = () =>
    build({ orgPermission: editor, providers: { validateCredentials: async (config) => config.credentials } });

  const update = (built: ReturnType<typeof build>, change: Record<string, unknown>) =>
    built.appConnectionsService.updateAppConnection(
      AppConnectionProvider.LDAP,
      { connectionId: built.connection.id, ...change },
      actor
    );

  test("disabling pauses the rotation and keeps its schedule", async () => {
    const built = buildForUpdate();
    built.seedRotation();

    await update(built, { isAutoRotationEnabled: false });

    expect(built.storedConnection().isAutoRotationEnabled).toBe(false);
    expect(built.storedRotation()).toMatchObject({ nextRotationAt: null, rotationInterval: 7 });
  });

  test("a new schedule alone reschedules the rotation", async () => {
    const built = buildForUpdate();
    built.seedRotation();

    await update(built, { rotation: { rotationInterval: 30 } });

    expect(built.storedRotation()).toMatchObject({
      rotationInterval: 30,
      nextRotationAt: new Date("2027-01-09T03:00:00.000Z")
    });
  });

  test("new credentials restart the rotation on its previous schedule", async () => {
    const built = buildForUpdate();
    built.seedRotation({ nextRotationAt: null });

    await update(built, { credentials: NEW_CREDENTIALS });

    expect(decrypted(built.storedConnection().encryptedCredentials)).toEqual(NEW_CREDENTIALS);
    expect(built.storedConnection().isAutoRotationEnabled).toBe(true);
    expect(built.storedRotation()).toMatchObject({
      rotationInterval: 7,
      nextRotationAt: new Date("2026-12-17T03:00:00.000Z")
    });
  });

  test("new credentials with rotation disabled leave the rotation paused", async () => {
    const built = buildForUpdate();
    built.seedRotation();

    await update(built, { credentials: NEW_CREDENTIALS, isAutoRotationEnabled: false });

    expect(built.storedConnection().isAutoRotationEnabled).toBe(false);
    expect(built.storedRotation()?.nextRotationAt).toBeNull();
  });

  test("enabling on a connection without a rotation creates one and revokes the replaced credential after commit", async () => {
    const postCommitCallback = vi.fn();
    provider.issueInitialCredentials.mockResolvedValue({
      strategyConfig: STRATEGY_CONFIG,
      generatedCredentials: [{ password: "new" }, null],
      updatedCredentials: { ...STORED_CREDENTIALS, password: "new" },
      postCommitCallback
    });
    const built = buildForUpdate();

    await update(built, {
      isAutoRotationEnabled: true,
      rotation: { rotationInterval: 30, rotateAtUtc: { hours: 0, minutes: 0 } }
    });

    expect(built.storedConnection().isAutoRotationEnabled).toBe(true);
    expect(built.storedRotation()).toMatchObject({ rotationInterval: 30, rotateAtUtc: { hours: 0, minutes: 0 } });
    expect(postCommitCallback).toHaveBeenCalledTimes(1);
  });

  test("enabling on a connection without a rotation needs the whole schedule", async () => {
    const built = buildForUpdate();

    await expect(update(built, { isAutoRotationEnabled: true, rotation: { rotationInterval: 30 } })).rejects.toThrow(
      "Rotation interval and schedule are required when enabling rotation"
    );
    expect(built.state.rotations.size).toBe(0);
  });
});

describe("rotateCredentials", () => {
  test("refuses a rotation that does not exist", async () => {
    const { rotate } = build();

    await expect(rotate()).rejects.toThrow("Rotation rotation-1 not found");
  });

  test("issues the next credential, stores it, then revokes the one it replaced", async () => {
    const { seedRotation, storedRotation, storedConnection, lock, acquireLock, rotate } = build();
    seedRotation();
    provider.createCredential.mockResolvedValue({ password: "next" });
    provider.mergeCredentials.mockImplementation((current: object, next: { password: string }) => ({
      ...current,
      password: next.password
    }));
    provider.revokeCredential.mockImplementation(async () => {
      expect(decrypted(storedConnection().encryptedCredentials)?.password).toBe("next");
    });

    await rotate();

    expect(acquireLock).toHaveBeenCalledWith(["credential-rotation-lock-rotation-1"], 60_000);
    expect(provider.createCredential).toHaveBeenCalledWith(STRATEGY_CONFIG, STORED_CREDENTIALS, 7, 1);
    expect(decrypted(storedConnection().encryptedCredentials)).toEqual({ ...STORED_CREDENTIALS, password: "next" });
    const rotation = storedRotation()!;
    expect(rotation).toMatchObject({
      activeIndex: 1,
      rotationStatus: AppConnectionCredentialRotationStatus.Success,
      lastRotatedAt: NOW,
      lastRotationAttemptedAt: NOW,
      lastRotationJobId: "job-1",
      encryptedLastRotationMessage: null,
      nextRotationAt: new Date("2026-12-21T03:00:00.000Z")
    });
    expect(decrypted(rotation.encryptedGeneratedCredentials)).toEqual([{ password: "current" }, { password: "next" }]);
    expect(provider.revokeCredential).toHaveBeenCalledWith(
      { password: "previous" },
      STRATEGY_CONFIG,
      STORED_CREDENTIALS
    );
    expect(lock.release).toHaveBeenCalled();
  });

  test("a manual rotation after today's slot skips a day", async () => {
    const { seedRotation, storedRotation, rotate } = build();
    seedRotation();
    provider.createCredential.mockResolvedValue({ password: "next" });
    provider.mergeCredentials.mockImplementation((current: object) => current);

    await rotate({ isManualRotation: true });

    expect(storedRotation()?.nextRotationAt).toEqual(new Date("2026-12-22T03:00:00.000Z"));
  });

  test("revokes nothing when the slot it fills was empty", async () => {
    const { seedRotation, storedRotation, rotate } = build();
    seedRotation({ encryptedGeneratedCredentials: encrypted([{ password: "current" }, null]) });
    provider.createCredential.mockResolvedValue({ password: "next" });
    provider.mergeCredentials.mockImplementation((current: object) => current);

    await rotate();

    expect(provider.revokeCredential).not.toHaveBeenCalled();
    expect(storedRotation()?.rotationStatus).toBe(AppConnectionCredentialRotationStatus.Success);
  });

  test("still succeeds when revoking the replaced credential fails", async () => {
    const { seedRotation, storedRotation, queue, rotate } = build();
    seedRotation();
    provider.createCredential.mockResolvedValue({ password: "next" });
    provider.mergeCredentials.mockImplementation((current: object) => current);
    provider.revokeCredential.mockRejectedValue(new Error("already gone"));

    await rotate();

    expect(storedRotation()).toMatchObject({
      activeIndex: 1,
      rotationStatus: AppConnectionCredentialRotationStatus.Success
    });
    expect(queue).not.toHaveBeenCalled();
  });

  test("records a failure, keeps the current credentials, retries tomorrow and notifies on the last attempt", async () => {
    const { seedRotation, storedRotation, storedConnection, connection, lock, queue, rotate } = build();
    seedRotation();
    provider.createCredential.mockRejectedValue(new Error("LDAP refused the password"));

    await expect(rotate()).rejects.toThrow("LDAP refused the password");

    expect(decrypted(storedConnection().encryptedCredentials)).toEqual(STORED_CREDENTIALS);
    const rotation = storedRotation()!;
    expect(rotation).toMatchObject({
      activeIndex: 0,
      rotationStatus: AppConnectionCredentialRotationStatus.Failed,
      lastRotatedAt: new Date("2026-12-10T05:00:00.000Z"),
      lastRotationAttemptedAt: NOW,
      lastRotationJobId: "job-1",
      nextRotationAt: new Date("2026-12-15T03:00:00.000Z")
    });
    expect(rotation.encryptedLastRotationMessage?.toString()).toBe(
      "Infisical encountered an issue while rotating credentials: LDAP refused the password"
    );
    expect(lock.release).toHaveBeenCalled();
    expect(queue).toHaveBeenCalledTimes(1);
    expect(queue.mock.calls[0][2]).toEqual({
      connectionId: connection.id,
      connectionName: connection.name,
      orgId: "org-1",
      projectId: connection.projectId,
      strategy: AppConnectionCredentialRotationStrategy.LdapPassword,
      lastRotationAttemptedAt: NOW
    });
  });

  test("a commit that fails records only the failure, and revokes nothing", async () => {
    const { seedRotation, storedRotation, storedConnection, stores, rotate } = build();
    const seeded = seedRotation();
    provider.createCredential.mockResolvedValue({ password: "next" });
    provider.mergeCredentials.mockImplementation((current: object, next: { password: string }) => ({
      ...current,
      password: next.password
    }));
    vi.spyOn(stores.credentialRotationStore, "save").mockRejectedValueOnce(new Error("connection reset"));

    await expect(rotate()).rejects.toThrow("connection reset");

    expect(decrypted(storedConnection().encryptedCredentials)).toEqual(STORED_CREDENTIALS);
    const rotation = storedRotation()!;
    expect(rotation).toMatchObject({
      activeIndex: 0,
      lastRotatedAt: seeded.lastRotatedAt,
      rotationStatus: AppConnectionCredentialRotationStatus.Failed,
      lastRotationAttemptedAt: NOW
    });
    expect(rotation.encryptedGeneratedCredentials).toEqual(seeded.encryptedGeneratedCredentials);
    expect(provider.revokeCredential).not.toHaveBeenCalled();
  });

  test("does not notify before the last attempt", async () => {
    const { seedRotation, queue, rotate } = build();
    seedRotation();
    provider.createCredential.mockRejectedValue(new Error("timeout"));

    await expect(rotate({ isFinalAttempt: false })).rejects.toThrow("timeout");

    expect(queue).not.toHaveBeenCalled();
  });

  test("records a failure when the stored credentials do not fit the strategy", async () => {
    const { seedRotation, storedRotation, rotate } = build({ credentials: { url: "ldaps://example.com" } });
    seedRotation();

    await expect(rotate({ shouldSendNotification: false })).rejects.toThrow(
      "Failed to parse credentials for ldap-password connection"
    );

    expect(provider.createCredential).not.toHaveBeenCalled();
    expect(storedRotation()?.rotationStatus).toBe(AppConnectionCredentialRotationStatus.Failed);
  });
});

describe("triggerRotation", () => {
  test("queues a manual rotation", async () => {
    const { seedRotation, connection, queue, credentialRotationService } = build();
    seedRotation();

    await credentialRotationService.triggerRotation({ connectionId: connection.id });

    expect(queue).toHaveBeenCalledTimes(1);
    expect(queue.mock.calls[0][2]).toEqual({
      rotationId: "rotation-1",
      connectionId: connection.id,
      queuedAt: NOW,
      isManualRotation: true
    });
  });

  test("refuses a connection without a rotation", async () => {
    const { connection, queue, credentialRotationService } = build();

    await expect(credentialRotationService.triggerRotation({ connectionId: connection.id })).rejects.toThrow(
      "Credential rotation is not configured for this connection"
    );
    expect(queue).not.toHaveBeenCalled();
  });
});
