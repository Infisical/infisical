import { createMongoAbility, MongoAbility } from "@casl/ability";

import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { KmsKeyUsage } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { OrgPermissionKmipActions, OrgPermissionSubjects } from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  identityPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { SymmetricKeyAlgorithm } from "@app/lib/crypto/cipher";
import { AsymmetricKeyAlgorithm } from "@app/lib/crypto/sign/types";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { DatabaseError } from "@app/lib/errors";
import { KmipOperationType, recordKmipOperationMetric } from "@app/lib/telemetry/metrics";

import { KmipClient, KmipPermission } from "../../models/kmip-client";
import { KmipClientCertificate } from "../../models/kmip-client-certificate";
import { KmipServerCertificate } from "../../models/kmip-server-certificate";
import { buildInMemoryKmipStores } from "../../testing/in-memory-kmip-stores";
import { KmipOperationService } from "./service";

vi.mock("@app/lib/telemetry/metrics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/telemetry/metrics")>()),
  recordKmipOperationMetric: vi.fn()
}));

const PROJECT_ID = "project-1";
const OTHER_PROJECT_ID = "project-2";
const ALGORITHM = SymmetricKeyAlgorithm.AES_GCM_256;
const DAY_MS = 24 * 60 * 60 * 1000;
const SERVER_SERIAL = "a".repeat(40);
const CLIENT_SERIAL = "b".repeat(40);

const setup = async () => {
  const stores = buildInMemoryKmipStores();
  const kms = new FakeKmsCore();
  const orgPermissionService = new FakeOrgPermissionService();
  const org = actorOrg();
  const server = actorContext({ principal: { type: ActorType.KMIP_SERVER, id: "server-1" }, org });
  stores.kmipClientStore.seedProject(PROJECT_ID, { orgId: org.id });
  stores.kmipClientStore.seedProject(OTHER_PROJECT_ID, { orgId: org.id });
  const service = new KmipOperationService(
    stores.kmipClientStore,
    stores.kmipClientCertificateStore,
    stores.kmipServerCertificateStore,
    kms.kmsKeyService,
    orgPermissionService
  );

  const seedClient = async (permissions = Object.values(KmipPermission), projectId = PROJECT_ID) => {
    const kmipClient = KmipClient.create({ projectId, name: "vmware", permissions });
    await stores.kmipClientStore.insert(kmipClient);
    return { actor: server, projectId, clientId: kmipClient.id };
  };

  const seedKey = (overrides: { name?: string; projectId?: string; isReserved?: boolean } = {}) =>
    kms.kmsKeyService.generateKmsKey({
      orgId: org.id,
      projectId: PROJECT_ID,
      encryptionAlgorithm: ALGORITHM,
      isReserved: false,
      ...overrides
    });

  return { service, stores, kms, orgPermissionService, org, server, seedClient, seedKey };
};

type TSetup = Awaited<ReturnType<typeof setup>>;
type TCaller = { actor: TActorContext; projectId: string; clientId: string };

const OPERATIONS: {
  name: string;
  operationType: KmipOperationType;
  permission: KmipPermission;
  refusal: string;
  run: (service: KmipOperationService, caller: TCaller, keyId: string) => Promise<unknown>;
}[] = [
  {
    name: "create",
    operationType: KmipOperationType.CREATE,
    permission: KmipPermission.Create,
    refusal: "create",
    run: (service, caller) => service.create({ ...caller, algorithm: ALGORITHM })
  },
  {
    name: "get",
    operationType: KmipOperationType.GET,
    permission: KmipPermission.Get,
    refusal: "get",
    run: (service, caller, id) => service.get({ ...caller, id })
  },
  {
    name: "getAttributes",
    operationType: KmipOperationType.GET_ATTRIBUTES,
    permission: KmipPermission.GetAttributes,
    refusal: "get attributes",
    run: (service, caller, id) => service.getAttributes({ ...caller, id })
  },
  {
    name: "activate",
    operationType: KmipOperationType.ACTIVATE,
    permission: KmipPermission.Activate,
    refusal: "activate",
    run: (service, caller, id) => service.activate({ ...caller, id })
  },
  {
    name: "revoke",
    operationType: KmipOperationType.REVOKE,
    permission: KmipPermission.Revoke,
    refusal: "revoke",
    run: (service, caller, id) => service.revoke({ ...caller, id })
  },
  {
    name: "destroy",
    operationType: KmipOperationType.DESTROY,
    permission: KmipPermission.Destroy,
    refusal: "destroy",
    run: (service, caller, id) => service.destroy({ ...caller, id })
  },
  {
    name: "locate",
    operationType: KmipOperationType.LOCATE,
    permission: KmipPermission.Locate,
    refusal: "locate",
    run: (service, caller) => service.locate(caller)
  },
  {
    name: "register",
    operationType: KmipOperationType.REGISTER,
    permission: KmipPermission.Register,
    refusal: "register",
    run: (service, caller) =>
      service.register({ ...caller, key: Buffer.alloc(32).toString("base64"), name: "imported", algorithm: ALGORITHM })
  }
];

const projectState = async ({ kms }: TSetup) =>
  (await kms.kmsKeyService.findKeys({})).map(({ id, isDisabled }) => ({ id, isDisabled }));

describe.each(OPERATIONS)("KmipOperationService.$name", ({ name, operationType, permission, refusal, run }) => {
  test("should count the operation with its client and key", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const key = await context.seedKey();
    if (name === "destroy") await context.service.revoke({ ...caller, id: key.id });
    vi.mocked(recordKmipOperationMetric).mockClear();

    // Action
    const result = await run(context.service, caller, key.id);

    // Assert
    const madeKey = name === "create" || name === "register" ? (result as { id: string; name: string }) : key;
    expect(recordKmipOperationMetric).toHaveBeenCalledExactlyOnceWith({
      operationType,
      orgId: context.org.id,
      projectId: PROJECT_ID,
      clientId: caller.clientId,
      objectId: name === "locate" ? undefined : madeKey.id,
      objectName: name === "locate" ? undefined : madeKey.name
    });
  });

  test("should refuse a client that wasn't granted the operation", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient(Object.values(KmipPermission).filter((other) => other !== permission));
    const key = await context.seedKey();
    const before = await projectState(context);

    // Action
    const result = run(context.service, caller, key.id);

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({
        message: `Client does not have sufficient permission to perform KMIP ${refusal}`
      })
    );
    expect(await projectState(context)).toEqual(before);
  });

  test("should answer 404 when the client has been deleted", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const key = await context.seedKey();
    await context.stores.kmipClientStore.delete(caller.clientId);
    const before = await projectState(context);

    // Action
    const result = run(context.service, caller, key.id);

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `KMIP client with ID ${caller.clientId} does not exist` })
    );
    expect(await projectState(context)).toEqual(before);
  });

  test("should not find a client of another project", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient(Object.values(KmipPermission), OTHER_PROJECT_ID);
    const key = await context.seedKey();
    const before = await projectState(context);

    // Action
    const result = run(context.service, { ...caller, projectId: PROJECT_ID }, key.id);

    // Assert
    await expect(result).rejects.toBeInstanceOf(EntityNotFoundError);
    expect(await projectState(context)).toEqual(before);
  });

  test("should refuse an identity without the KMIP proxy permission", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const key = await context.seedKey();
    const identity = actorContext({ principal: identityPrincipal(), org: context.org });
    context.orgPermissionService.getOrgPermission = async () =>
      ActorPermission.of({ rules: [], usesNewPrivilegeSystem: true }) as never;
    const before = await projectState(context);

    // Action
    const result = run(context.service, { ...caller, actor: identity }, key.id);

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(await projectState(context)).toEqual(before);
  });
});

describe("KmipOperationService proxy access", () => {
  test("should let an identity with the KMIP proxy permission through", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const identity = actorContext({ principal: identityPrincipal(), org: context.org });
    const proxy = createMongoAbility<MongoAbility>([
      { action: OrgPermissionKmipActions.Proxy, subject: OrgPermissionSubjects.Kmip }
    ]);
    context.orgPermissionService.getOrgPermission = async () =>
      ActorPermission.of({ rules: proxy.rules, usesNewPrivilegeSystem: true }) as never;

    // Action
    const result = await context.service.locate({ ...caller, actor: identity });

    // Assert
    expect(result).toEqual([]);
  });
});

describe.each(["get", "getAttributes", "revoke", "destroy"] as const)("KmipOperationService.%s key checks", (name) => {
  const verb = name === "getAttributes" ? "get" : name;

  test("should not find a key of another project", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const key = await context.seedKey({ projectId: OTHER_PROJECT_ID });

    // Action
    const result = context.service[name]({ ...caller, id: key.id });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: `Key with ID ${key.id} not found` }));
  });

  test("should refuse a reserved key", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const key = await context.seedKey({ isReserved: true });
    const before = await projectState(context);

    // Action
    const result = context.service[name]({ ...caller, id: key.id });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: `Cannot ${verb} reserved keys` }));
    expect(await projectState(context)).toEqual(before);
  });

  test("should refuse an external key", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const key = await context.seedKey();
    vi.spyOn(context.kms.kmsKeyService, "findKeyById").mockResolvedValue({ ...key, isExternal: true });
    const before = await projectState(context);

    // Action
    const result = context.service[name]({ ...caller, id: key.id });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: `Cannot ${verb} external keys` }));
    expect(await projectState(context)).toEqual(before);
  });

  test("should answer 404 when the key disappears between the two reads", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const key = await context.seedKey();
    vi.spyOn(context.kms.kmsKeyService, "findKeyById").mockResolvedValue(undefined);

    // Action
    const result = context.service[name]({ ...caller, id: key.id });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: `Key with ID '${key.id}' not found` }));
  });
});

describe("KmipOperationService object lifecycle", () => {
  test("should create a customer key in the project", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();

    // Action
    const created = await context.service.create({ ...caller, algorithm: ALGORITHM });

    // Assert
    expect(created).toMatchObject({ projectId: PROJECT_ID, orgId: context.org.id, isReserved: false });
  });

  test("should register key material and return it on get", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const material = Buffer.alloc(32, 7).toString("base64");
    const kmipMetadata = { "x-kmip": "1" };

    // Action
    const registered = await context.service.register({
      ...caller,
      key: material,
      name: "My Key",
      algorithm: ALGORITHM,
      kmipMetadata
    });
    const object = await context.service.get({ ...caller, id: registered.id });

    // Assert
    expect(registered.name).toBe("my-key");
    expect(object).toMatchObject({ value: material, algorithm: ALGORITHM, isActive: true, kmipMetadata });
  });

  test("should not return the material with the attributes", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const key = await context.seedKey();

    // Action
    const attributes = await context.service.getAttributes({ ...caller, id: key.id });

    // Assert
    expect(attributes).toMatchObject({ id: key.id, algorithm: ALGORITHM, isActive: true });
    expect(attributes).not.toHaveProperty("value");
  });

  test("should locate only symmetric customer keys of the project", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const key = await context.seedKey({ name: "located" });
    await context.seedKey({ isReserved: true });
    await context.seedKey({ projectId: OTHER_PROJECT_ID });
    await context.kms.kmsKeyService.generateKmsKey({
      orgId: context.org.id,
      projectId: PROJECT_ID,
      encryptionAlgorithm: AsymmetricKeyAlgorithm.ECC_NIST_P256,
      keyUsage: KmsKeyUsage.SIGN_VERIFY,
      isReserved: false
    });
    const { kmsKeyService } = context.kms;
    const findKeys = kmsKeyService.findKeys.bind(kmsKeyService);
    vi.spyOn(kmsKeyService, "findKeys").mockImplementation(async (query) => [
      ...(await findKeys(query)),
      { ...key, id: "external-key", isExternal: true }
    ]);

    // Action
    const objects = await context.service.locate(caller);

    // Assert
    expect(objects.map(({ id, name }) => ({ id, name }))).toEqual([{ id: key.id, name: "located" }]);
  });

  test("should report a duplicate name by its slug", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const service = new KmipOperationService(
      context.stores.kmipClientStore,
      context.stores.kmipClientCertificateStore,
      context.stores.kmipServerCertificateStore,
      {
        ...context.kms.kmsKeyService,
        importKeyMaterial: async () => {
          throw new DatabaseError({ error: { code: DatabaseErrorCode.UniqueViolation }, name: "Insert KMS key" });
        }
      },
      context.orgPermissionService
    );

    // Action
    const result = service.register({ ...caller, key: "AA==", name: "My Key", algorithm: ALGORITHM });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: 'A key with the name "my-key" already exists in this project' })
    );
  });

  test("should deactivate a key on revoke and refuse to activate it again", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const key = await context.seedKey();

    // Action
    await context.service.revoke({ ...caller, id: key.id });
    const result = context.service.activate({ ...caller, id: key.id });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: `Key with ID ${key.id} is revoked and cannot be activated again` })
    );
    expect(await context.kms.kmsKeyService.findKeyById(key.id)).toMatchObject({ isDisabled: true });
  });

  test("should report an active key as active on activate", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const key = await context.seedKey();

    // Action
    const result = await context.service.activate({ ...caller, id: key.id });

    // Assert
    expect(result).toEqual({ id: key.id, isActive: true });
  });

  test("should refuse to destroy an active key", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const key = await context.seedKey();

    // Action
    const result = context.service.destroy({ ...caller, id: key.id });

    // Assert
    await expect(result).rejects.toThrow(new RuleViolationError({ message: "Cannot destroy active keys" }));
    expect(await context.kms.kmsKeyService.findKeyById(key.id)).toBeDefined();
  });

  test("should refuse to destroy a key with delete protection", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const key = await context.seedKey();
    await context.kms.kmsKeyService.updateKeyAttributes(key.id, { isDisabled: true, hasDeleteProtection: true });

    // Action
    const result = context.service.destroy({ ...caller, id: key.id });

    // Assert
    await expect(result).rejects.toThrow(
      `Key with ID ${key.id} has delete protection enabled. Disable delete protection on the key before destroying it.`
    );
    expect(await context.kms.kmsKeyService.findKeyById(key.id)).toBeDefined();
  });

  test("should delete a revoked key on destroy", async () => {
    // Setup
    const context = await setup();
    const caller = await context.seedClient();
    const key = await context.seedKey();
    await context.service.revoke({ ...caller, id: key.id });

    // Action
    const destroyed = await context.service.destroy({ ...caller, id: key.id });

    // Assert
    expect(destroyed.id).toBe(key.id);
    expect(await context.kms.kmsKeyService.findKeyById(key.id)).toBeUndefined();
  });
});

describe("KmipOperationService.verifySession", () => {
  const seedSession = async ({
    clientExpiration = new Date(Date.now() + DAY_MS),
    serverExpiration = new Date(Date.now() + DAY_MS)
  }: { clientExpiration?: Date; serverExpiration?: Date } = {}) => {
    const context = await setup();
    const caller = await context.seedClient();
    await context.stores.kmipServerCertificateStore.insert(
      KmipServerCertificate.restore({
        id: "server-certificate",
        orgId: context.org.id,
        commonName: "kmip-server",
        altNames: null,
        serialNumber: SERVER_SERIAL,
        keyAlgorithm: "RSA_2048",
        issuedAt: new Date(),
        expiration: serverExpiration,
        encryptedCertificate: Buffer.from("certificate"),
        encryptedChain: Buffer.from("chain")
      })
    );
    await context.stores.kmipClientCertificateStore.insert(
      KmipClientCertificate.create({
        kmipClientId: caller.clientId,
        serialNumber: CLIENT_SERIAL,
        keyAlgorithm: "RSA_2048",
        issuedAt: new Date(),
        expiration: clientExpiration
      })
    );
    const session = {
      ...caller,
      serverCertificateSerialNumber: SERVER_SERIAL,
      clientCertificateSerialNumber: CLIENT_SERIAL
    };
    return { ...context, session };
  };

  test("should accept certificates issued to the server and client, in either serial form", async () => {
    // Setup
    const { service, session } = await seedSession();

    // Action
    const result = await service.verifySession({
      ...session,
      clientCertificateSerialNumber: BigInt(`0x${CLIENT_SERIAL}`).toString(10)
    });

    // Assert
    expect(result).toEqual({ clientName: "vmware" });
  });

  test("should not find a client outside the project", async () => {
    // Setup
    const { service, session } = await seedSession();

    // Action
    const result = service.verifySession({ ...session, projectId: OTHER_PROJECT_ID });

    // Assert
    await expect(result).rejects.toThrow(new EntityNotFoundError({ message: "KMIP client cannot be found." }));
  });

  test("should refuse a client of another organization before looking at certificates", async () => {
    // Setup
    const { service, session } = await seedSession();
    const stranger = actorContext({ principal: { type: ActorType.KMIP_SERVER, id: "server-2" }, org: actorOrg() });

    // Action
    const result = service.verifySession({ ...session, actor: stranger, serverCertificateSerialNumber: "1" });

    // Assert
    await expect(result).rejects.toThrow(
      new PermissionDeniedError({
        message: "Client specified in the request does not belong in the organization"
      })
    );
  });

  test.each([["1234"], ["not-a-serial"]])("should refuse the server certificate serial %s", async (serial) => {
    // Setup
    const { service, session } = await seedSession();

    // Action
    const result = service.verifySession({
      ...session,
      serverCertificateSerialNumber: serial,
      clientCertificateSerialNumber: "1234"
    });

    // Assert
    await expect(result).rejects.toThrow(new PermissionDeniedError({ message: "Invalid KMIP server certificate" }));
  });

  test("should refuse an unknown client certificate", async () => {
    // Setup
    const { service, session } = await seedSession();

    // Action
    const result = service.verifySession({ ...session, clientCertificateSerialNumber: "1234" });

    // Assert
    await expect(result).rejects.toThrow("Client certificate does not match the specified KMIP client");
  });

  test("should refuse another client's certificate", async () => {
    // Setup
    const { service, session, stores } = await seedSession();
    const other = KmipClient.create({ projectId: PROJECT_ID, name: "other", permissions: [] });
    await stores.kmipClientStore.insert(other);

    // Action
    const result = service.verifySession({ ...session, clientId: other.id });

    // Assert
    await expect(result).rejects.toThrow("Client certificate does not match the specified KMIP client");
  });

  test("should refuse an expired client certificate", async () => {
    // Setup
    const { service, session } = await seedSession({ clientExpiration: new Date(Date.now() - DAY_MS) });

    // Action
    const result = service.verifySession(session);

    // Assert
    await expect(result).rejects.toThrow(new PermissionDeniedError({ message: "Client certificate has expired" }));
  });

  test("should refuse an expired server certificate", async () => {
    // Setup
    const { service, session } = await seedSession({ serverExpiration: new Date(Date.now() - DAY_MS) });

    // Action
    const result = service.verifySession(session);

    // Assert
    await expect(result).rejects.toThrow(new PermissionDeniedError({ message: "KMIP server certificate has expired" }));
  });
});
