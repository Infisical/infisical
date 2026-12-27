import { webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";

import { FakeKmsPermissionService } from "@app/domains/kms/kms/ce/testing/fake-kms-permission-service";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import {
  actorContext,
  actorOrg,
  userPrincipal
} from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { crypto } from "@app/lib/crypto/cryptography";
import { OrderByDirection } from "@app/lib/types";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { KmipCertificateSerial } from "../../models/kmip-certificate-serial";
import { KmipClient, KmipPermission } from "../../models/kmip-client";
import { buildInMemoryKmipStores } from "../../testing/in-memory-kmip-stores";
import { buildKmipIssuingCa } from "../../testing/kmip-issuing-ca-fixture";
import { KmipClientOrderBy } from "../dependencies";
import { KmipClientService } from "./service";

const PROJECT_ID = "project-1";

const page = {
  projectId: PROJECT_ID,
  offset: 0,
  limit: 10,
  orderBy: KmipClientOrderBy.Name,
  orderDirection: OrderByDirection.ASC
};

const setup = async ({ kmipOnPlan = true }: { kmipOnPlan?: boolean } = {}) => {
  const stores = buildInMemoryKmipStores();
  const org = actorOrg();
  const admin = actorContext({ principal: userPrincipal(), org });
  const outsider = actorContext({ principal: userPrincipal(), org });
  const kmsPermissionService = new FakeKmsPermissionService()
    .assignRole({ actorId: admin.principal.id, projectId: PROJECT_ID, role: "admin" })
    .assignRole({ actorId: outsider.principal.id, projectId: PROJECT_ID, role: "no-access" });
  const licenseService = new FakeLicenseService().setPlan(org.id, { kmip: kmipOnPlan });
  const [serverCa, clientCa] = await Promise.all([buildKmipIssuingCa("Server"), buildKmipIssuingCa("Client")]);
  const caRequests: string[] = [];
  const orgKmipCaService = {
    getOrgCas: async (orgId: string) => {
      caRequests.push(orgId);
      return { serverCa: serverCa.ca, clientCa: clientCa.ca };
    }
  };
  const service = new KmipClientService(
    stores.kmipClientStore,
    stores.kmipClientCertificateStore,
    kmsPermissionService,
    licenseService,
    orgKmipCaService
  );

  const seedClient = async (name = "vmware") => {
    const kmipClient = KmipClient.create({
      projectId: PROJECT_ID,
      name,
      description: "tapes",
      permissions: [KmipPermission.Get]
    });
    await stores.kmipClientStore.insert(kmipClient);
    return kmipClient.toJSON();
  };

  const clientNames = async () =>
    (await stores.kmipClientStore.listByProject(page)).kmipClients.map((kmipClient) => kmipClient.name);

  return { service, stores, org, admin, outsider, serverCa, clientCa, caRequests, seedClient, clientNames };
};

const newInput = (actor: TActorContext) => ({
  actor,
  projectId: PROJECT_ID,
  name: "vmware",
  permissions: [KmipPermission.Get, KmipPermission.Locate]
});

describe("KmipClientService.create", () => {
  // The crypto module reads its FIPS flag only once the server has initialized it.
  let isFips = false;
  beforeEach(() => {
    isFips = false;
    vi.spyOn(crypto, "isFipsModeEnabled").mockImplementation(() => isFips);
  });
  afterEach(() => vi.restoreAllMocks());

  test("should store the client with its permissions", async () => {
    // Setup
    const { service, admin, stores } = await setup();

    // Action
    const created = await service.create(newInput(admin));

    // Assert
    expect(created).toMatchObject({ name: "vmware", projectId: PROJECT_ID, description: null });
    expect((await stores.kmipClientStore.findById(created.id))?.toJSON()).toEqual(created);
  });

  test("should refuse in FIPS mode before looking at the permission", async () => {
    // Setup
    const { service, outsider, clientNames } = await setup();
    isFips = true;

    // Action
    const result = service.create(newInput(outsider));

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "KMIP is currently not supported in FIPS mode of operation." })
    );
    expect(await clientNames()).toEqual([]);
  });

  test("should refuse on the permission before the plan", async () => {
    // Setup
    const { service, outsider, clientNames } = await setup({ kmipOnPlan: false });

    // Action
    const result = service.create(newInput(outsider));

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(await clientNames()).toEqual([]);
  });

  test("should refuse when the plan has no KMIP", async () => {
    // Setup
    const { service, admin, clientNames } = await setup({ kmipOnPlan: false });

    // Action
    const result = service.create(newInput(admin));

    // Assert
    await expect(result).rejects.toThrow("Failed to create KMIP client. Upgrade your plan to enterprise.");
    expect(await clientNames()).toEqual([]);
  });
});

describe("KmipClientService.update", () => {
  test("should change the given fields and keep the rest", async () => {
    // Setup
    const { service, admin, seedClient } = await setup();
    const { id } = await seedClient();

    // Action
    const updated = await service.update({ actor: admin, id, name: "renamed", permissions: [] });

    // Assert
    expect(updated).toMatchObject({ id, name: "renamed", description: "tapes", permissions: [] });
  });

  test("should answer 404 for an unknown client before looking at the plan", async () => {
    // Setup
    const { service, admin } = await setup({ kmipOnPlan: false });

    // Action
    const result = service.update({ actor: admin, id: "missing", name: "renamed" });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: "KMIP client with ID missing does not exist" })
    );
  });

  test("should refuse on the plan before the permission", async () => {
    // Setup
    const { service, outsider, seedClient, clientNames } = await setup({ kmipOnPlan: false });
    const { id } = await seedClient();

    // Action
    const result = service.update({ actor: outsider, id, name: "renamed" });

    // Assert
    await expect(result).rejects.toThrow("Failed to update KMIP client. Upgrade your plan to enterprise.");
    expect(await clientNames()).toEqual(["vmware"]);
  });

  test("should refuse an actor without permission", async () => {
    // Setup
    const { service, outsider, seedClient, clientNames } = await setup();
    const { id } = await seedClient();

    // Action
    const result = service.update({ actor: outsider, id, name: "renamed" });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(await clientNames()).toEqual(["vmware"]);
  });
});

describe("KmipClientService.delete", () => {
  test("should delete and return the client whatever the plan", async () => {
    // Setup
    const { service, admin, seedClient, clientNames } = await setup({ kmipOnPlan: false });
    const seeded = await seedClient();

    // Action
    const deleted = await service.delete({ actor: admin, id: seeded.id });

    // Assert
    expect(deleted).toEqual(seeded);
    expect(await clientNames()).toEqual([]);
  });

  test("should refuse an actor without permission", async () => {
    // Setup
    const { service, outsider, seedClient, clientNames } = await setup();
    const { id } = await seedClient();

    // Action
    const result = service.delete({ actor: outsider, id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(await clientNames()).toEqual(["vmware"]);
  });

  test("should answer 404 for an unknown client", async () => {
    // Setup
    const { service, admin } = await setup();

    // Action
    const result = service.delete({ actor: admin, id: "missing" });

    // Assert
    await expect(result).rejects.toThrow("KMIP client with ID missing does not exist");
  });
});

describe("KmipClientService.get", () => {
  test("should return the client whatever the plan", async () => {
    // Setup
    const { service, admin, seedClient } = await setup({ kmipOnPlan: false });
    const seeded = await seedClient();

    // Action
    const found = await service.get({ actor: admin, id: seeded.id });

    // Assert
    expect(found).toEqual(seeded);
  });

  test("should refuse an actor without permission", async () => {
    // Setup
    const { service, outsider, seedClient } = await setup();
    const { id } = await seedClient();

    // Action
    const result = service.get({ actor: outsider, id });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });

  test("should answer 404 for an unknown client", async () => {
    // Setup
    const { service, admin } = await setup();

    // Action
    const result = service.get({ actor: admin, id: "missing" });

    // Assert
    await expect(result).rejects.toThrow("KMIP client with ID missing does not exist");
  });
});

describe("KmipClientService.list", () => {
  test("should list the project's clients with the total whatever the plan", async () => {
    // Setup
    const { service, admin, seedClient } = await setup({ kmipOnPlan: false });
    await seedClient("b");
    await seedClient("a");

    // Action
    const result = await service.list({ actor: admin, ...page, limit: 1 });

    // Assert
    expect(result.kmipClients.map((kmipClient) => kmipClient.name)).toEqual(["a"]);
    expect(result.totalCount).toBe(2);
  });

  test("should refuse an actor without permission", async () => {
    // Setup
    const { service, outsider } = await setup();

    // Action
    const result = service.list({ actor: outsider, ...page });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
  });
});

describe("KmipClientService.issueCertificate", () => {
  const managed = { ttl: "1d", keyAlgorithm: CertKeyAlgorithm.ECDSA_P256 };

  test("should issue and record a certificate for a managed key", async () => {
    // Setup
    const { service, admin, org, seedClient, stores, serverCa, clientCa, caRequests } = await setup();
    const { id } = await seedClient();

    // Action
    const issued = await service.issueCertificate({ actor: admin, clientId: id, ...managed });

    // Assert
    const certificate = new x509.X509Certificate(issued.certificate);
    expect(caRequests).toEqual([org.id]);
    expect(issued.projectId).toBe(PROJECT_ID);
    expect(issued.privateKey).toContain("BEGIN PRIVATE KEY");
    expect(issued.certificateChain).toBe(serverCa.ca.trustChain());
    expect(certificate.issuer).toBe(clientCa.certificate.subject);
    expect(certificate.subjectName.getField("CN")).toEqual([id]);
    const stored = await stores.kmipClientCertificateStore.findBySerial(
      KmipCertificateSerial.fromPresented(issued.serialNumber)
    );
    expect(stored?.toJSON()).toMatchObject({ kmipClientId: id, keyAlgorithm: CertKeyAlgorithm.ECDSA_P256 });
  });

  test("should return no private key for a CSR", async () => {
    // Setup
    const { service, admin, seedClient } = await setup();
    const { id } = await seedClient();
    const algorithm = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
    const keys = (await webcrypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair;
    const csr = await x509.Pkcs10CertificateRequestGenerator.create({
      name: "CN=ignored",
      keys,
      signingAlgorithm: algorithm
    });

    // Action
    const issued = await service.issueCertificate({
      actor: admin,
      clientId: id,
      ttl: "1d",
      csr: csr.toString("pem")
    });

    // Assert
    expect(issued).not.toHaveProperty("privateKey");
  });

  test("should answer 404 for an unknown client before looking at the plan", async () => {
    // Setup
    const { service, admin, caRequests } = await setup({ kmipOnPlan: false });

    // Action
    const result = service.issueCertificate({ actor: admin, clientId: "missing", ...managed });

    // Assert
    await expect(result).rejects.toThrow("KMIP client with ID missing does not exist");
    expect(caRequests).toEqual([]);
  });

  test("should refuse on the plan before the permission", async () => {
    // Setup
    const { service, outsider, seedClient, caRequests } = await setup({ kmipOnPlan: false });
    const { id } = await seedClient();

    // Action
    const result = service.issueCertificate({ actor: outsider, clientId: id, ...managed });

    // Assert
    await expect(result).rejects.toThrow("Failed to create KMIP client. Upgrade your plan to enterprise.");
    expect(caRequests).toEqual([]);
  });

  test("should refuse an actor without permission before touching the CAs", async () => {
    // Setup
    const { service, outsider, seedClient, caRequests } = await setup();
    const { id } = await seedClient();

    // Action
    const result = service.issueCertificate({ actor: outsider, clientId: id, ...managed });

    // Assert
    await expect(result).rejects.toBeInstanceOf(PermissionDeniedError);
    expect(caRequests).toEqual([]);
  });
});

describe.each([
  {
    name: "update" as const,
    run: (service: KmipClientService, input: { actor: TActorContext; id: string }) =>
      service.update({ ...input, name: "renamed" })
  },
  {
    name: "delete" as const,
    run: (service: KmipClientService, input: { actor: TActorContext; id: string }) => service.delete(input)
  }
])("KmipClientService.$name", ({ name, run }) => {
  test("should answer 404 when the client is deleted after it was loaded", async () => {
    // Setup
    const { service, stores, admin, seedClient } = await setup();
    const { id } = await seedClient();
    vi.spyOn(stores.kmipClientStore, name).mockResolvedValue(null);

    // Action
    const result = run(service, { actor: admin, id });

    // Assert
    await expect(result).rejects.toThrow(
      new EntityNotFoundError({ message: `KMIP client with ID ${id} does not exist` })
    );
  });
});
