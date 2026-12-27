import { randomUUID } from "node:crypto";

import * as x509 from "@peculiar/x509";

import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { ActorPermission } from "@app/domains/platform/access-control/ce/module";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  OrgPermissionKmipActions,
  OrgPermissionKmipServerActions,
  OrgPermissionSubjects
} from "@app/domains/platform/organizations/ce/module";
import {
  actorContext,
  actorOrg,
  identityPrincipal,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { FakeOrgPermissionService } from "@app/domains/platform/organizations/ce/testing/fake-org-permission-service";
import { ResourceAuthMethodType, ResourceType } from "@app/domains/platform/resource-auth/ce/module";
import { FakeResourceAuthMethodService } from "@app/domains/platform/resource-auth/ce/testing/fake-resource-auth-method-service";
import { ActorType } from "@app/lib/auth/actor-types";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { KmipCertificateSerial } from "../../models/kmip-certificate-serial";
import { KmipServer } from "../../models/kmip-server";
import { buildInMemoryKmipStores } from "../../testing/in-memory-kmip-stores";
import { buildKmipIssuingCa } from "../../testing/kmip-issuing-ca-fixture";
import { KmipServerService } from "./service";

// How `ms` reads "1y".
const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;

const ALL_ACTIONS = Object.values(OrgPermissionKmipServerActions);

const NO_PLAN = new RuleViolationError({
  message: "Failed to register KMIP server. Upgrade your plan to enterprise."
});

const setup = async ({
  actions = ALL_ACTIONS,
  canProxy = false,
  hasKmip = true,
  caNotAfter
}: {
  actions?: OrgPermissionKmipServerActions[];
  canProxy?: boolean;
  hasKmip?: boolean;
  caNotAfter?: Date;
} = {}) => {
  const memory = buildInMemoryKmipStores();
  const orgPermissionService = new FakeOrgPermissionService();
  orgPermissionService.getOrgPermission = async () =>
    ActorPermission.of({
      rules: [
        ...(actions.length ? [{ action: actions, subject: OrgPermissionSubjects.KmipServer }] : []),
        ...(canProxy ? [{ action: OrgPermissionKmipActions.Proxy, subject: OrgPermissionSubjects.Kmip }] : [])
      ],
      usesNewPrivilegeSystem: true
    }) as never;
  const resourceAuthMethodService = new FakeResourceAuthMethodService();
  const org = actorOrg();
  const licenseService = new FakeLicenseService().setPlan(org.id, { kmip: hasKmip });
  const { kmsDataKeyService } = new FakeKmsCore();
  const [server, client] = await Promise.all([
    buildKmipIssuingCa("Server CA", { notAfter: caNotAfter }),
    buildKmipIssuingCa("Client CA")
  ]);
  const orgKmipCaService = { getOrgCas: vi.fn(async () => ({ serverCa: server.ca, clientCa: client.ca })) };
  const service = new KmipServerService(
    memory.transactionRunner,
    memory.kmipServerStore,
    memory.kmipServerCertificateStore,
    orgPermissionService,
    resourceAuthMethodService,
    licenseService,
    kmsDataKeyService,
    orgKmipCaService
  );
  const addServer = async (input: Partial<Parameters<typeof KmipServer.create>[0]> = {}) => {
    const kmipServer = KmipServer.create({
      orgId: org.id,
      name: "kmip",
      hostnamesOrIps: "kmip.example.com, 10.0.0.1",
      ttl: "30d",
      keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
      ...input
    });
    await memory.kmipServerStore.insert(kmipServer);
    await resourceAuthMethodService.seed({
      resource: { type: ResourceType.Kmip, id: kmipServer.id },
      authMethod: { method: ResourceAuthMethodType.Token }
    });
    return kmipServer;
  };
  return {
    ...memory,
    service,
    orgPermissionService,
    resourceAuthMethodService,
    orgKmipCaService,
    kmsDataKeyService,
    serverCa: server.ca,
    clientCa: client.ca,
    org,
    actor: actorContext({ principal: userPrincipal(), org }),
    identityActor: actorContext({ principal: identityPrincipal(), org }),
    serverActor: (id: string) => actorContext({ principal: { type: ActorType.KMIP_SERVER, id }, org }),
    addServer
  };
};

const notFound = (id: string) => new EntityNotFoundError({ message: `KMIP server ${id} not found` });

describe("KmipServerService.createKmipServer", () => {
  test("should store the server in the actor's org with its auth method, read back on the primary", async () => {
    // Setup
    const { service, kmipServerStore, resourceAuthMethodService, actor, org } = await setup();
    const getView = vi.spyOn(resourceAuthMethodService, "getView");

    // Action
    const { kmipServer, authMethod } = await service.createKmipServer({
      actor,
      name: "edge",
      hostnamesOrIps: "kmip.example.com",
      ttl: "30d",
      keyAlgorithm: CertKeyAlgorithm.RSA_4096,
      authMethod: {
        method: ResourceAuthMethodType.Aws,
        config: { allowedPrincipalArns: "arn:aws:iam::1:role/r", allowedAccountIds: "1" }
      }
    });

    // Assert
    expect(kmipServer).toMatchObject({
      orgId: org.id,
      name: "edge",
      hostnamesOrIps: "kmip.example.com",
      ttl: "30d",
      keyAlgorithm: CertKeyAlgorithm.RSA_4096,
      tokenVersion: 0
    });
    expect(authMethod).toMatchObject({
      method: ResourceAuthMethodType.Aws,
      config: { allowedPrincipalArns: "arn:aws:iam::1:role/r", allowedAccountIds: "1" }
    });
    expect((await kmipServerStore.findById(kmipServer.id))?.toJSON()).toEqual(kmipServer);
    expect(getView).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ readFrom: ReadFrom.Primary }));
  });

  test("should create without the KMIP plan", async () => {
    // Setup
    const { service, actor } = await setup({ hasKmip: false });

    // Action
    const { kmipServer } = await service.createKmipServer({
      actor,
      name: "edge",
      hostnamesOrIps: "",
      authMethod: { method: ResourceAuthMethodType.Token }
    });

    // Assert
    expect(kmipServer.name).toBe("edge");
  });

  test("should refuse and store nothing without the create permission", async () => {
    // Setup
    const { service, kmipServerStore, actor, org } = await setup({
      actions: ALL_ACTIONS.filter((action) => action !== OrgPermissionKmipServerActions.CreateKmipServers)
    });

    // Action
    const result = service.createKmipServer({
      actor,
      name: "edge",
      hostnamesOrIps: "",
      authMethod: { method: ResourceAuthMethodType.Token }
    });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(await kmipServerStore.listByOrg(org.id)).toHaveLength(0);
  });

  test("should refuse a name the org already uses, and bind nothing", async () => {
    // Setup
    const { service, kmipServerStore, resourceAuthMethodService, addServer, actor, org } = await setup();
    await addServer({ name: "edge" });

    // Action
    const result = service.createKmipServer({
      actor,
      name: "edge",
      hostnamesOrIps: "",
      authMethod: { method: ResourceAuthMethodType.Token }
    });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: 'A KMIP server named "edge" already exists' })
    );
    expect(await kmipServerStore.listByOrg(org.id)).toHaveLength(1);
    expect(resourceAuthMethodService.state.listBindings()).toHaveLength(1);
  });
});

describe("KmipServerService.updateKmipServer", () => {
  test("should change the given fields, clear a null TTL and keep the rest", async () => {
    // Setup
    const { service, kmipServerStore, addServer, actor } = await setup();
    const kmipServer = await addServer();

    // Action
    const updated = await service.updateKmipServer({ actor, kmipServerId: kmipServer.id, ttl: null });

    // Assert
    expect(updated).toEqual({ ...kmipServer.toJSON(), ttl: null, updatedAt: updated.updatedAt });
    expect((await kmipServerStore.findById(kmipServer.id))?.toJSON()).toEqual(updated);
  });

  test("should check the permission before looking the server up", async () => {
    // Setup
    const { service, actor } = await setup({ actions: [OrgPermissionKmipServerActions.ListKmipServers] });

    // Action
    const result = service.updateKmipServer({ actor, kmipServerId: randomUUID(), ttl: "2d" });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });

  test("should answer another org's server as not found and leave it unchanged", async () => {
    // Setup
    const { service, kmipServerStore, addServer, actor } = await setup();
    const theirs = await addServer({ orgId: randomUUID() });

    // Action
    const result = service.updateKmipServer({ actor, kmipServerId: theirs.id, ttl: "2d" });

    // Assert
    await expect(result).rejects.toThrow(notFound(theirs.id));
    expect((await kmipServerStore.findById(theirs.id))?.toJSON()).toEqual(theirs.toJSON());
  });
});

describe("KmipServerService.getKmipServer", () => {
  test("should return the server and its auth method without the KMIP plan", async () => {
    // Setup
    const { service, addServer, actor } = await setup({ hasKmip: false });
    const kmipServer = await addServer();

    // Action
    const found = await service.getKmipServer({ actor, kmipServerId: kmipServer.id });

    // Assert
    expect(found).toEqual({
      kmipServer: kmipServer.toJSON(),
      authMethod: { method: ResourceAuthMethodType.Token, config: {} }
    });
  });

  test("should answer an unknown or another org's server as not found before checking the permission", async () => {
    // Setup
    const { service, addServer, actor } = await setup({ actions: [] });
    const theirs = await addServer({ orgId: randomUUID() });
    const unknownId = randomUUID();

    // Action
    const [unknown, foreign] = await Promise.allSettled([
      service.getKmipServer({ actor, kmipServerId: unknownId }),
      service.getKmipServer({ actor, kmipServerId: theirs.id })
    ]);

    // Assert
    expect(unknown).toMatchObject({ status: "rejected", reason: notFound(unknownId) });
    expect(foreign).toMatchObject({ status: "rejected", reason: notFound(theirs.id) });
  });

  test("should refuse without the list permission", async () => {
    // Setup
    const { service, addServer, actor } = await setup({ actions: [OrgPermissionKmipServerActions.EditKmipServers] });
    const { id } = await addServer();

    // Action
    const result = service.getKmipServer({ actor, kmipServerId: id });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });

  test("should refuse a server with no auth method", async () => {
    // Setup
    const { service, kmipServerStore, actor, org } = await setup();
    const kmipServer = KmipServer.create({ orgId: org.id, name: "bare", hostnamesOrIps: "" });
    await kmipServerStore.insert(kmipServer);

    // Action
    const result = service.getKmipServer({ actor, kmipServerId: kmipServer.id });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: "KMIP server has no auth method configured" })
    );
  });
});

describe("KmipServerService.listKmipServers", () => {
  test("should list only the org's servers without the KMIP plan", async () => {
    // Setup
    const { service, addServer, actor } = await setup({ hasKmip: false });
    const mine = await addServer();
    await addServer({ orgId: randomUUID() });

    // Action
    const listed = await service.listKmipServers({ actor });

    // Assert
    expect(listed).toEqual([mine.toJSON()]);
  });

  test("should refuse without the list permission", async () => {
    // Setup
    const { service, actor } = await setup({ actions: [OrgPermissionKmipServerActions.EditKmipServers] });

    // Action
    const result = service.listKmipServers({ actor });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
  });
});

describe("KmipServerService.deleteKmipServer", () => {
  test("should delete the server without the KMIP plan", async () => {
    // Setup
    const { service, kmipServerStore, addServer, actor } = await setup({ hasKmip: false });
    const kmipServer = await addServer();

    // Action
    const deleted = await service.deleteKmipServer({ actor, kmipServerId: kmipServer.id });

    // Assert
    expect(deleted).toEqual(kmipServer.toJSON());
    expect(await kmipServerStore.findById(kmipServer.id)).toBeNull();
  });

  test("should answer another org's server as not found and keep it", async () => {
    // Setup
    const { service, kmipServerStore, addServer, actor } = await setup();
    const theirs = await addServer({ orgId: randomUUID() });

    // Action
    const result = service.deleteKmipServer({ actor, kmipServerId: theirs.id });

    // Assert
    await expect(result).rejects.toThrow(notFound(theirs.id));
    expect(await kmipServerStore.findById(theirs.id)).not.toBeNull();
  });

  test("should refuse and keep the server without the delete permission", async () => {
    // Setup
    const { service, kmipServerStore, addServer, actor } = await setup({
      actions: [OrgPermissionKmipServerActions.EditKmipServers]
    });
    const { id } = await addServer();

    // Action
    const result = service.deleteKmipServer({ actor, kmipServerId: id });

    // Assert
    await expect(result).rejects.toThrow(PermissionDeniedError);
    expect(await kmipServerStore.findById(id)).not.toBeNull();
  });
});

describe("KmipServerService.connectKmipServer", () => {
  test("should issue the certificate from the stored settings, with no org permission", async () => {
    // Setup
    const { service, addServer, serverActor, serverCa, clientCa } = await setup({ actions: [] });
    const { id } = await addServer({ name: "edge" });

    // Action
    const credentials = await service.connectKmipServer({ actor: serverActor(id) });

    // Assert
    const certificate = new x509.X509Certificate(credentials.certificate);
    expect(certificate.subject).toBe("CN=edge");
    expect(await certificate.verify({ publicKey: serverCa.certificate.publicKey })).toBe(true);
    expect(certificate.getExtension(x509.SubjectAlternativeNameExtension)?.names.toJSON()).toEqual([
      { type: "dns", value: "kmip.example.com" },
      { type: "ip", value: "10.0.0.1" }
    ]);
    expect(credentials).toMatchObject({
      certificateChain: serverCa.issuedCertificateChain(),
      clientCertificateChain: clientCa.trustChain(),
      serverCertificateSerialNumber: certificate.serialNumber,
      hostnamesOrIps: "kmip.example.com, 10.0.0.1",
      commonName: "edge",
      keyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
      ttl: "30d"
    });
    expect(credentials.privateKey).toContain("BEGIN PRIVATE KEY");
  });

  test("should fall back to a year when the server has no TTL", async () => {
    // Setup
    const { service, addServer, serverActor } = await setup({ caNotAfter: new Date(Date.now() + 3 * YEAR_MS) });
    const { id } = await addServer({ ttl: null });

    // Action
    const credentials = await service.connectKmipServer({ actor: serverActor(id) });

    // Assert
    const { notBefore, notAfter } = new x509.X509Certificate(credentials.certificate);
    expect(credentials.ttl).toBe("1y");
    expect(Math.abs(notAfter.getTime() - notBefore.getTime() - YEAR_MS)).toBeLessThan(5000);
  });

  test("should refuse a server that is gone", async () => {
    // Setup
    const { service, serverActor } = await setup();
    const id = randomUUID();

    // Action
    const result = service.connectKmipServer({ actor: serverActor(id) });

    // Assert
    await expect(result).rejects.toThrow(notFound(id));
  });

  test("should refuse a server with no hostnames before the TTL and the plan", async () => {
    // Setup
    const { service, addServer, serverActor, orgKmipCaService } = await setup({ hasKmip: false });
    const { id } = await addServer({ hostnamesOrIps: "", ttl: "1m" });

    // Action
    const result = service.connectKmipServer({ actor: serverActor(id) });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message: "KMIP server has no hostnames or IPs configured. Set them before connecting."
      })
    );
    expect(orgKmipCaService.getOrgCas).not.toHaveBeenCalled();
  });

  test("should refuse without the KMIP plan before touching the org's CAs", async () => {
    // Setup
    const { service, addServer, serverActor, orgKmipCaService } = await setup({ hasKmip: false });
    const { id } = await addServer();

    // Action
    const result = service.connectKmipServer({ actor: serverActor(id) });

    // Assert
    await expect(result).rejects.toThrow(NO_PLAN);
    expect(orgKmipCaService.getOrgCas).not.toHaveBeenCalled();
  });
});

describe("KmipServerService.registerKmipServer", () => {
  const registration = { hostnamesOrIps: "localhost", ttl: "30d", keyAlgorithm: CertKeyAlgorithm.ECDSA_P256 };

  test("should store the certificate encrypted with the org's key, named kmip-server by default", async () => {
    // Setup
    const { service, kmipServerCertificateStore, kmsDataKeyService, identityActor, org } = await setup({
      canProxy: true
    });

    // Action
    const credentials = await service.registerKmipServer({ actor: identityActor, ...registration });

    // Assert
    const stored = await kmipServerCertificateStore.findInOrgBySerial({
      orgId: org.id,
      serial: KmipCertificateSerial.fromPresented(credentials.serverCertificateSerialNumber)
    });
    const row = stored?.toJSON();
    if (!row) throw new Error("No certificate was stored");
    const { decryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: org.id
    });
    expect(row).toMatchObject({
      orgId: org.id,
      commonName: "kmip-server",
      altNames: "localhost",
      keyAlgorithm: CertKeyAlgorithm.ECDSA_P256
    });
    expect(row.expiration.getTime() - row.issuedAt.getTime()).toBe(30 * 24 * 60 * 60 * 1000);
    expect(
      new x509.X509Certificate(new Uint8Array(decryptor({ cipherTextBlob: row.encryptedCertificate }))).toString("pem")
    ).toBe(credentials.certificate);
    expect(decryptor({ cipherTextBlob: row.encryptedChain }).toString()).toBe(credentials.certificateChain);
  });

  test("should refuse in the order TTL, proxy permission, plan", async () => {
    // Setup
    const denied = await setup({ hasKmip: false });
    const unlicensed = await setup({ canProxy: true, hasKmip: false });

    // Action
    const [shortTtl, noPermission, noPlan] = await Promise.allSettled([
      denied.service.registerKmipServer({ actor: denied.identityActor, ...registration, ttl: "1m" }),
      denied.service.registerKmipServer({ actor: denied.identityActor, ...registration }),
      unlicensed.service.registerKmipServer({ actor: unlicensed.identityActor, ...registration })
    ]);

    // Assert
    expect(shortTtl).toMatchObject({
      status: "rejected",
      reason: new RuleViolationError({
        message:
          "KMIP server certificate TTL '1m' is below the 1 hour minimum. Update the server's TTL before connecting."
      })
    });
    expect(noPermission).toMatchObject({ status: "rejected", reason: expect.any(PermissionDeniedError) as Error });
    expect(noPlan).toMatchObject({ status: "rejected", reason: NO_PLAN });
    expect(denied.orgKmipCaService.getOrgCas).not.toHaveBeenCalled();
    expect(unlicensed.orgKmipCaService.getOrgCas).not.toHaveBeenCalled();
  });

  test("should store no certificate when a hostname is invalid", async () => {
    // Setup
    const { service, kmipServerCertificateStore, identityActor } = await setup({ canProxy: true });
    const insert = vi.spyOn(kmipServerCertificateStore, "insert");

    // Action
    const result = service.registerKmipServer({ actor: identityActor, ...registration, hostnamesOrIps: "" });

    // Assert
    await expect(result).rejects.toThrow('Cannot issue a KMIP server certificate for "".');
    expect(insert).not.toHaveBeenCalled();
  });
});

describe.each([
  {
    name: "updateKmipServer",
    write: "updateCertificateConfig" as const,
    run: (service: KmipServerService, input: { actor: TActorContext; kmipServerId: string }) =>
      service.updateKmipServer({ ...input, ttl: "60d" })
  },
  {
    name: "deleteKmipServer",
    write: "delete" as const,
    run: (service: KmipServerService, input: { actor: TActorContext; kmipServerId: string }) =>
      service.deleteKmipServer(input)
  }
])("KmipServerService.$name", ({ write, run }) => {
  test("should answer 404 when the server is deleted after it was loaded", async () => {
    // Setup
    const { service, addServer, kmipServerStore, actor } = await setup();
    const { id } = await addServer();
    vi.spyOn(kmipServerStore, write).mockResolvedValue(null);

    // Action
    const result = run(service, { actor, kmipServerId: id });

    // Assert
    await expect(result).rejects.toThrow(notFound(id));
  });
});
