import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import {
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";
import { Permission } from "@app/domains/platform/access-control/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";

import { FakeAuditStreamActivityPolicy } from "../../../ce/testing/fake-audit-stream-activity-policy";
import { AuditLogStream, LogProvider, MASKED_CREDENTIAL_VALUE, StreamMode } from "../../models/audit-log-stream";
import { TStreamFiltersRecord } from "../../models/stream-filters";
import { buildAuditLogStreamsStores } from "../../testing/build-audit-log-streams";
import { FakeLogStreamProviderClient } from "../../testing/fake-log-stream-provider-client";
import { TLogStreamCredentials, TLogStreamProviderClients } from "../dependencies";
import { StreamCredentialCipher } from "../helpers/stream-credential-cipher";
import { AuditLogStreamsService } from "./service";

type TRules = { action: string | string[]; subject: string }[];

const MANAGE_STREAMS: TRules = [{ action: ["read", "edit"], subject: "audit-log-streams" }];
const SETTINGS_ONLY: TRules = [{ action: ["read", "create", "edit", "delete"], subject: "settings" }];
const SESSION_ACTIVITY: TStreamFiltersRecord = { pamSessionActivity: { includeOutput: false } };
const CREDENTIALS = { url: "https://hooks.example.com/infisical", token: "token-1" };

const setup = ({ rules = MANAGE_STREAMS, streamLimit = 5 }: { rules?: TRules; streamLimit?: number } = {}) => {
  const { auditLogStreamStore, transactionRunner } = buildAuditLogStreamsStores();
  const cipher = new StreamCredentialCipher(new FakeKmsCore().kmsDataKeyService);
  const clients = Object.fromEntries(
    Object.values(LogProvider).map((provider) => [provider, new FakeLogStreamProviderClient(provider)])
  ) as Record<LogProvider, FakeLogStreamProviderClient> & TLogStreamProviderClients;
  const org = actorOrg();
  const actor = actorContext({ principal: userPrincipal(), org });
  const licenseService = new FakeLicenseService().setPlan(org.id, {
    auditLogStreams: true,
    auditLogStreamLimit: streamLimit
  });
  const orgPermissionService = new FakeOrgPermissionService();
  const getOrgPermission = vi.fn(async () => Permission.fromRules({ rules: rules as never }) as never);
  orgPermissionService.getOrgPermission = getOrgPermission;
  const policy = new FakeAuditStreamActivityPolicy();
  const service = new AuditLogStreamsService(
    transactionRunner,
    auditLogStreamStore,
    clients,
    cipher,
    licenseService,
    orgPermissionService,
    policy
  );

  // A stream in the actor's org, its credentials encrypted as the service stores them.
  const seedStream = async ({
    provider = LogProvider.Custom,
    credentials = CREDENTIALS,
    filters = null,
    streamMode = StreamMode.Batch
  }: {
    provider?: LogProvider;
    credentials?: TLogStreamCredentials;
    filters?: TStreamFiltersRecord | null;
    streamMode?: StreamMode;
  } = {}) => {
    const created = AuditLogStream.create({
      orgId: org.id,
      provider,
      encryptedCredentials: await cipher.encrypt(org.id, credentials),
      filters
    });
    return auditLogStreamStore.insert(AuditLogStream.restore({ ...created.toJSON(), streamMode }));
  };

  const storedCredentialsOf = async (id: string) => {
    const stream = await auditLogStreamStore.findById(id);
    return stream ? cipher.decrypt(stream.orgId, stream.encryptedCredentials) : null;
  };

  return {
    service,
    actor,
    org,
    clients,
    policy,
    licenseService,
    getOrgPermission,
    auditLogStreamStore,
    seedStream,
    storedCredentialsOf
  };
};

describe("AuditLogStreamsService.create", () => {
  test("should store the validated credentials encrypted and answer them with the destination host", async () => {
    // Setup
    const { service, actor, storedCredentialsOf } = setup();

    // Action
    const { auditLogStream, destinationHost } = await service.create({
      actor,
      provider: LogProvider.Custom,
      credentials: CREDENTIALS
    });

    // Assert
    expect(auditLogStream).toMatchObject({
      orgId: actor.org.id,
      provider: LogProvider.Custom,
      streamMode: StreamMode.Batch,
      filters: null,
      credentials: CREDENTIALS
    });
    expect(destinationHost).toBe("hooks.example.com");
    expect(await storedCredentialsOf(auditLogStream.id)).toEqual(CREDENTIALS);
  });

  test("should refuse when the plan does not include log streams", async () => {
    // Setup
    const { service, actor, licenseService, auditLogStreamStore } = setup();
    licenseService.setPlan(actor.org.id, { auditLogStreams: false });

    // Action
    const create = service.create({ actor, provider: LogProvider.Custom, credentials: CREDENTIALS });

    // Assert
    await expect(create).rejects.toThrow(
      new RuleViolationError({
        message: "Failed to create Audit Log Stream: Plan restriction. Upgrade plan to continue."
      })
    );
    expect(await auditLogStreamStore.listByOrg(actor.org.id)).toEqual([]);
  });

  test("should refuse a stream past the plan's limit", async () => {
    // Setup
    const { service, actor, seedStream, auditLogStreamStore } = setup({ streamLimit: 1 });
    await seedStream();

    // Action
    const create = service.create({ actor, provider: LogProvider.Custom, credentials: CREDENTIALS });

    // Assert
    await expect(create).rejects.toThrow(
      "Failed to create Audit Log Stream: Plan limit reached. Contact Infisical to increase quota."
    );
    expect(await auditLogStreamStore.listByOrg(actor.org.id)).toHaveLength(1);
  });

  test("should store nothing when the destination refuses the credentials", async () => {
    // Setup
    const { service, actor, clients, auditLogStreamStore } = setup();
    clients[LogProvider.Custom].refuseCredentials = "Request failed with status code 500";

    // Action
    const create = service.create({ actor, provider: LogProvider.Custom, credentials: CREDENTIALS });

    // Assert
    await expect(create).rejects.toThrow("Failed to connect with upstream source: Request failed with status code 500");
    expect(await auditLogStreamStore.listByOrg(actor.org.id)).toEqual([]);
  });

  test("should refuse a role with only read on audit log streams", async () => {
    // Setup
    const { service, actor } = setup({ rules: [{ action: "read", subject: "audit-log-streams" }] });

    // Action
    const create = service.create({ actor, provider: LogProvider.Splunk, credentials: CREDENTIALS });

    // Assert
    await expect(create).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should refuse a stream that receives session activity unless the policy allows the actor", async () => {
    // Setup
    const { service, actor, auditLogStreamStore } = setup();

    // Action
    const create = service.create({
      actor,
      provider: LogProvider.Splunk,
      credentials: CREDENTIALS,
      filters: SESSION_ACTIVITY
    });

    // Assert
    await expect(create).rejects.toThrow(
      "Only PAM product admins can send PAM session activity to a log stream or change a stream that sends it."
    );
    expect(await auditLogStreamStore.listByOrg(actor.org.id)).toEqual([]);
  });

  test("should create a stream that receives session activity for an actor the policy allows", async () => {
    // Setup
    const { service, actor, policy } = setup();
    policy.configurers.add(actor.principal.id);

    // Action
    const { auditLogStream } = await service.create({
      actor,
      provider: LogProvider.Splunk,
      credentials: CREDENTIALS,
      filters: SESSION_ACTIVITY
    });

    // Assert
    expect(auditLogStream.filters).toEqual(SESSION_ACTIVITY);
  });

  test("should leave a stream without session activity to the org permission alone", async () => {
    // Setup
    const { service, actor, policy } = setup();
    const assertCanConfigure = vi.spyOn(policy, "assertCanConfigure");

    // Action
    await service.create({ actor, provider: LogProvider.Splunk, credentials: CREDENTIALS, filters: { products: [] } });

    // Assert
    expect(assertCanConfigure).not.toHaveBeenCalled();
  });
});

describe("AuditLogStreamsService.updateById", () => {
  test("should replace the credentials, start health over and read the stream's org permission", async () => {
    // Setup
    const { service, actor, seedStream, auditLogStreamStore, storedCredentialsOf, getOrgPermission } = setup();
    const stream = await seedStream();
    await auditLogStreamStore.markFailing({ streamId: stream.id, errorMessage: "connection refused" });
    const credentials = { ...CREDENTIALS, token: "token-2" };

    // Action
    const { auditLogStream } = await service.updateById({
      actor,
      logStreamId: stream.id,
      provider: LogProvider.Custom,
      credentials
    });

    // Assert
    expect(auditLogStream).toMatchObject({ failingSince: null, lastDeliveryError: null, credentials });
    expect(await storedCredentialsOf(stream.id)).toEqual(credentials);
    expect(getOrgPermission).toHaveBeenCalledWith({ actor, orgId: stream.orgId });
  });

  test("should put back a masked value from the stored credentials", async () => {
    // Setup
    const { service, actor, seedStream, storedCredentialsOf } = setup();
    const stream = await seedStream();

    // Action
    await service.updateById({
      actor,
      logStreamId: stream.id,
      provider: LogProvider.Custom,
      credentials: { url: "https://hooks.example.com/v2", token: MASKED_CREDENTIAL_VALUE }
    });

    // Assert
    expect(await storedCredentialsOf(stream.id)).toEqual({ url: "https://hooks.example.com/v2", token: "token-1" });
  });

  test("should refuse when the plan does not include log streams", async () => {
    // Setup
    const { service, actor, licenseService, seedStream } = setup();
    const stream = await seedStream();
    licenseService.setPlan(actor.org.id, { auditLogStreams: false });

    // Action
    const update = service.updateById({
      actor,
      logStreamId: stream.id,
      provider: LogProvider.Custom,
      credentials: CREDENTIALS
    });

    // Assert
    await expect(update).rejects.toThrow(
      "Failed to update Audit Log Stream: Plan restriction. Upgrade plan to continue."
    );
  });

  test("should refuse a stream that does not exist", async () => {
    // Setup
    const { service, actor } = setup();
    const logStreamId = randomUUID();

    // Action
    const update = service.updateById({ actor, logStreamId, provider: LogProvider.Custom, credentials: CREDENTIALS });

    // Assert
    await expect(update).rejects.toThrow(
      new EntityNotFoundError({ message: `Audit Log Stream with ID '${logStreamId}' not found` })
    );
  });

  test("should refuse another provider's stream and leave it unchanged", async () => {
    // Setup
    const { service, actor, seedStream, storedCredentialsOf } = setup();
    const stream = await seedStream();

    // Action
    const update = service.updateById({
      actor,
      logStreamId: stream.id,
      provider: LogProvider.Datadog,
      credentials: { ...CREDENTIALS, token: "token-2" }
    });

    // Assert
    await expect(update).rejects.toThrow(`Audit Log Stream with ID '${stream.id}' is not for provider 'datadog'`);
    expect(await storedCredentialsOf(stream.id)).toEqual(CREDENTIALS);
  });

  test("should upgrade a single delivery stream to batch and refuse the reverse", async () => {
    // Setup
    const { service, actor, seedStream } = setup();
    const single = await seedStream({ streamMode: StreamMode.Single });
    const batch = await seedStream();

    // Action
    const upgraded = await service.updateById({
      actor,
      logStreamId: single.id,
      provider: LogProvider.Custom,
      credentials: CREDENTIALS,
      streamMode: StreamMode.Batch
    });
    const downgrade = service.updateById({
      actor,
      logStreamId: batch.id,
      provider: LogProvider.Custom,
      credentials: CREDENTIALS,
      streamMode: StreamMode.Single
    });

    // Assert
    expect(upgraded.auditLogStream.streamMode).toBe(StreamMode.Batch);
    await expect(downgrade).rejects.toThrow(
      "Audit Log Stream cannot be switched from batch delivery back to single delivery"
    );
  });

  test("should refuse any edit of a stream that sends session activity by an actor the policy refuses", async () => {
    // Setup
    const { service, actor, seedStream, storedCredentialsOf } = setup();
    const stream = await seedStream({ filters: SESSION_ACTIVITY });

    // Action
    const update = service.updateById({
      actor,
      logStreamId: stream.id,
      provider: LogProvider.Custom,
      credentials: { ...CREDENTIALS, token: "token-2" }
    });

    // Assert
    await expect(update).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(await storedCredentialsOf(stream.id)).toEqual(CREDENTIALS);
  });

  test("should refuse an edit if session activity was turned on while its credentials were tested", async () => {
    // Setup
    const { service, actor, seedStream, clients, auditLogStreamStore, storedCredentialsOf } = setup();
    const stream = await seedStream();
    vi.spyOn(clients[LogProvider.Custom], "validateCredentials").mockImplementation(async (credentials) => {
      await auditLogStreamStore.update(stream.id, {
        encryptedCredentials: stream.encryptedCredentials,
        filters: SESSION_ACTIVITY
      });
      return credentials;
    });

    // Action
    const update = service.updateById({
      actor,
      logStreamId: stream.id,
      provider: LogProvider.Custom,
      credentials: { ...CREDENTIALS, token: "token-2" }
    });

    // Assert
    await expect(update).rejects.toThrow(
      new StateConflictError({
        message:
          "PAM session activity was turned on for this log stream while you were updating it. Reload the stream and try again."
      })
    );
    expect(await storedCredentialsOf(stream.id)).toEqual(CREDENTIALS);
  });

  test("should refuse an edit if the stream was deleted while its credentials were tested", async () => {
    // Setup
    const { service, actor, seedStream, clients, auditLogStreamStore } = setup();
    const stream = await seedStream();
    vi.spyOn(clients[LogProvider.Custom], "validateCredentials").mockImplementation(async (credentials) => {
      await auditLogStreamStore.deleteById(stream.id);
      return credentials;
    });

    // Action
    const update = service.updateById({
      actor,
      logStreamId: stream.id,
      provider: LogProvider.Custom,
      credentials: CREDENTIALS
    });

    // Assert
    await expect(update).rejects.toThrow(
      new EntityNotFoundError({ message: `Audit Log Stream with ID '${stream.id}' not found` })
    );
  });

  test("should store the credentials as sent when the provider has no masked values to restore", async () => {
    // Setup
    const { service, actor, seedStream, clients, storedCredentialsOf } = setup();
    const stream = await seedStream({ provider: LogProvider.Datadog });
    Object.assign(clients[LogProvider.Datadog], { restoreMaskedValues: undefined });
    const credentials = { ...CREDENTIALS, token: MASKED_CREDENTIAL_VALUE };

    // Action
    await service.updateById({ actor, logStreamId: stream.id, provider: LogProvider.Datadog, credentials });

    // Assert
    expect(await storedCredentialsOf(stream.id)).toEqual(credentials);
  });

  test("should leave a stream without session activity to the org permission alone", async () => {
    // Setup
    const { service, actor, seedStream, policy } = setup();
    const stream = await seedStream();
    const assertCanConfigure = vi.spyOn(policy, "assertCanConfigure");

    // Action
    await service.updateById({ actor, logStreamId: stream.id, provider: LogProvider.Custom, credentials: CREDENTIALS });

    // Assert
    expect(assertCanConfigure).not.toHaveBeenCalled();
  });
});

describe("AuditLogStreamsService.deleteById", () => {
  test("should delete the stream and answer it with its decrypted credentials", async () => {
    // Setup
    const { service, actor, seedStream, auditLogStreamStore } = setup();
    const stream = await seedStream();

    // Action
    const { auditLogStream, destinationHost } = await service.deleteById({
      actor,
      logStreamId: stream.id,
      provider: LogProvider.Custom
    });

    // Assert
    expect(auditLogStream).toMatchObject({ id: stream.id, credentials: CREDENTIALS });
    expect(destinationHost).toBe("hooks.example.com");
    expect(await auditLogStreamStore.findById(stream.id)).toBeNull();
  });

  test("should delete a stream that sends session activity without asking the policy", async () => {
    // Setup
    const { service, actor, seedStream, auditLogStreamStore } = setup();
    const stream = await seedStream({ filters: SESSION_ACTIVITY });

    // Action
    await service.deleteById({ actor, logStreamId: stream.id, provider: LogProvider.Custom });

    // Assert
    expect(await auditLogStreamStore.findById(stream.id)).toBeNull();
  });

  test("should refuse a stream that does not exist", async () => {
    // Setup
    const { service, actor } = setup();
    const logStreamId = randomUUID();

    // Action
    const remove = service.deleteById({ actor, logStreamId, provider: LogProvider.Custom });

    // Assert
    await expect(remove).rejects.toThrow(
      new EntityNotFoundError({ message: `Audit Log Stream with ID '${logStreamId}' not found` })
    );
  });

  test("should refuse a stream deleted between its read and its delete", async () => {
    // Setup
    const { service, actor, seedStream, auditLogStreamStore } = setup();
    const stream = await seedStream();
    const findById = auditLogStreamStore.findById.bind(auditLogStreamStore);
    vi.spyOn(auditLogStreamStore, "findById").mockImplementation(async (id: string) => {
      const found = await findById(id);
      await auditLogStreamStore.deleteById(id);
      return found;
    });

    // Action
    const remove = service.deleteById({ actor, logStreamId: stream.id, provider: LogProvider.Custom });

    // Assert
    await expect(remove).rejects.toThrow(
      new EntityNotFoundError({ message: `Audit Log Stream with ID '${stream.id}' not found` })
    );
  });

  test("should refuse another provider's stream and keep it", async () => {
    // Setup
    const { service, actor, seedStream, auditLogStreamStore } = setup();
    const stream = await seedStream();

    // Action
    const remove = service.deleteById({ actor, logStreamId: stream.id, provider: LogProvider.Splunk });

    // Assert
    await expect(remove).rejects.toThrow(`Audit Log Stream with ID '${stream.id}' is not for provider 'splunk'`);
    expect(await auditLogStreamStore.findById(stream.id)).not.toBeNull();
  });
});

describe("AuditLogStreamsService.getById", () => {
  test("should answer the stream with its decrypted credentials", async () => {
    // Setup
    const { service, actor, seedStream } = setup();
    const stream = await seedStream();

    // Action
    const auditLogStream = await service.getById({ actor, logStreamId: stream.id, provider: LogProvider.Custom });

    // Assert
    expect(auditLogStream).toMatchObject({ id: stream.id, credentials: CREDENTIALS });
    expect(auditLogStream).not.toHaveProperty("encryptedCredentials");
  });

  test("should refuse a stream that does not exist", async () => {
    // Setup
    const { service, actor } = setup();
    const logStreamId = randomUUID();

    // Action
    const get = service.getById({ actor, logStreamId, provider: LogProvider.Custom });

    // Assert
    await expect(get).rejects.toThrow(
      new EntityNotFoundError({ message: `Audit log stream with ID '${logStreamId}' not found` })
    );
  });
});

describe("AuditLogStreamsService.list", () => {
  test("should list the org's streams for a role with read on audit log streams", async () => {
    // Setup
    const { service, actor, seedStream } = setup({ rules: [{ action: "read", subject: "audit-log-streams" }] });
    const stream = await seedStream();

    // Action
    const streams = await service.list(actor);

    // Assert
    expect(streams.map(({ id, credentials }) => ({ id, credentials }))).toEqual([
      { id: stream.id, credentials: CREDENTIALS }
    ]);
  });
});

describe("AuditLogStreamsService permissions", () => {
  test.each([
    [
      "create",
      (s: ReturnType<typeof setup>) =>
        s.service.create({ actor: s.actor, provider: LogProvider.Custom, credentials: CREDENTIALS })
    ],
    [
      "updateById",
      (s: ReturnType<typeof setup>, logStreamId: string) =>
        s.service.updateById({ actor: s.actor, logStreamId, provider: LogProvider.Custom, credentials: CREDENTIALS })
    ],
    [
      "deleteById",
      (s: ReturnType<typeof setup>, logStreamId: string) =>
        s.service.deleteById({ actor: s.actor, logStreamId, provider: LogProvider.Custom })
    ],
    [
      "getById",
      (s: ReturnType<typeof setup>, logStreamId: string) =>
        s.service.getById({ actor: s.actor, logStreamId, provider: LogProvider.Custom })
    ],
    ["list", (s: ReturnType<typeof setup>) => s.service.list(s.actor)]
  ])("should refuse %s to a role that only has organization profile access", async (_name, call) => {
    // Setup
    const s = setup({ rules: SETTINGS_ONLY });
    const stream = await s.seedStream();

    // Action
    const result = call(s, stream.id);

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(await s.storedCredentialsOf(stream.id)).toEqual(CREDENTIALS);
  });
});

describe("AuditLogStreamsService.listProviderOptions", () => {
  test("should list every provider by name", () => {
    // Setup
    const { service } = setup();

    // Action
    const options = service.listProviderOptions();

    // Assert
    expect(options.map((option) => option.provider)).toEqual([
      LogProvider.Azure,
      LogProvider.Cribl,
      LogProvider.Custom,
      LogProvider.Datadog,
      LogProvider.Splunk,
      LogProvider.SumoLogic
    ]);
  });
});
