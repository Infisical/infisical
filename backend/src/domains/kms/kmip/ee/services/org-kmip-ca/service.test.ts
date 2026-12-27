import { createPrivateKey, createPublicKey, randomUUID } from "node:crypto";

import * as x509 from "@peculiar/x509";

import { ReadFrom } from "@app/domains/lib/data-access";
import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { KmipServerCertificateTtl } from "../../models/kmip-server-certificate-ttl";
import { OrgKmipCa } from "../../models/org-kmip-ca";
import { buildInMemoryKmipStores } from "../../testing/in-memory-kmip-stores";
import { buildOrgKmipCaRow } from "../../testing/org-kmip-ca-row-fixture";
import { issueKmipClientCertificate, issueKmipServerCertificate } from "../helpers/kmip-certificate";
import { OrgKmipCaService } from "./service";

const setup = () => {
  const memory = buildInMemoryKmipStores();
  const { kmsDataKeyService } = new FakeKmsCore();
  const orgKmipCaService = new OrgKmipCaService(memory.transactionRunner, memory.orgKmipCaStore, kmsDataKeyService);
  const cipherFor = (orgId: string) =>
    kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.Organization, orgId });
  return { ...memory, orgKmipCaService, cipherFor };
};

const yearsAfter = (date: Date, years: number) => new Date(new Date(date).setFullYear(date.getFullYear() + years));

// X.509 dates have no milliseconds.
const toSeconds = (date: Date) => Math.floor(date.getTime() / 1000);

describe("OrgKmipCaService.getOrgCas", () => {
  test("should create a root CA and the two intermediates it signs on first use", async () => {
    // Setup
    const { orgKmipCaService, orgKmipCaStore, cipherFor } = setup();
    const orgId = randomUUID();

    // Action
    const { serverCa, clientCa } = await orgKmipCaService.getOrgCas(orgId);

    // Assert
    const row = (await orgKmipCaStore.findByOrg(orgId))?.toJSON();
    if (!row) throw new Error("No CA set was stored");
    const { decryptor } = await cipherFor(orgId);
    const root = new x509.X509Certificate(
      new Uint8Array(decryptor({ cipherTextBlob: row.encryptedRootCaCertificate }))
    );
    expect(row.caKeyAlgorithm).toBe(CertKeyAlgorithm.RSA_2048);
    expect(root.subject).toBe(`CN=KMIP Root CA, OU=${orgId}`);
    expect(serverCa.certificate.subject).toBe(`CN=KMIP Server Intermediate CA, OU=${orgId}`);
    expect(clientCa.certificate.subject).toBe(`CN=KMIP Client Intermediate CA, OU=${orgId}`);
    expect([serverCa.certificate.issuer, clientCa.certificate.issuer]).toEqual([root.subject, root.subject]);
    const verified = await Promise.all(
      [root, serverCa.certificate, clientCa.certificate].map((certificate) =>
        certificate.verify({ publicKey: root.publicKey })
      )
    );
    expect(verified).toEqual([true, true, true]);
    expect([
      row.rootCaSerialNumber,
      row.serverIntermediateCaSerialNumber,
      row.clientIntermediateCaSerialNumber
    ]).toEqual([root.serialNumber, serverCa.certificate.serialNumber, clientCa.certificate.serialNumber]);
  });

  test("should store the root's private key as PKCS#8 DER", async () => {
    // Setup
    const { orgKmipCaService, orgKmipCaStore, cipherFor } = setup();
    const orgId = randomUUID();

    // Action
    await orgKmipCaService.getOrgCas(orgId);

    // Assert
    const row = (await orgKmipCaStore.findByOrg(orgId))?.toJSON();
    if (!row) throw new Error("No CA set was stored");
    const { decryptor } = await cipherFor(orgId);
    const root = new x509.X509Certificate(
      new Uint8Array(decryptor({ cipherTextBlob: row.encryptedRootCaCertificate }))
    );
    const stored = decryptor({ cipherTextBlob: row.encryptedRootCaPrivateKey });
    const privateKey = createPrivateKey({ key: stored, format: "der", type: "pkcs8" });
    expect(privateKey.export({ format: "der", type: "pkcs8" })).toEqual(stored);
    expect(createPublicKey(privateKey).export({ format: "der", type: "spki" })).toEqual(
      Buffer.from(root.publicKey.rawData)
    );
  });

  test("should give the root 20 years and the intermediates 10, with the CA extensions in order", async () => {
    // Setup
    const { orgKmipCaService, orgKmipCaStore, cipherFor } = setup();
    const orgId = randomUUID();

    // Action
    const { serverCa, clientCa } = await orgKmipCaService.getOrgCas(orgId);

    // Assert
    const row = (await orgKmipCaStore.findByOrg(orgId))?.toJSON();
    if (!row) throw new Error("No CA set was stored");
    const { decryptor } = await cipherFor(orgId);
    const root = new x509.X509Certificate(
      new Uint8Array(decryptor({ cipherTextBlob: row.encryptedRootCaCertificate }))
    );
    const { keyCertSign, cRLSign, digitalSignature, keyEncipherment } = x509.KeyUsageFlags;
    const shapeOf = (certificate: x509.X509Certificate) => ({
      extensions: certificate.extensions.map(({ type, critical }) => [type, critical]),
      pathLength: certificate.getExtension(x509.BasicConstraintsExtension)?.pathLength,
      usages: certificate.getExtension(x509.KeyUsagesExtension)?.usages
    });
    const intermediate = {
      extensions: [
        ["2.5.29.15", true],
        ["2.5.29.19", true],
        ["2.5.29.35", false],
        ["2.5.29.14", false]
      ],
      pathLength: 0,
      // eslint-disable-next-line no-bitwise
      usages: keyCertSign | cRLSign | digitalSignature | keyEncipherment
    };
    expect(shapeOf(root)).toEqual({
      extensions: [
        ["2.5.29.15", true],
        ["2.5.29.19", true],
        ["2.5.29.14", false]
      ],
      pathLength: 1,
      // eslint-disable-next-line no-bitwise
      usages: keyCertSign | cRLSign
    });
    expect(shapeOf(serverCa.certificate)).toEqual(intermediate);
    expect(shapeOf(clientCa.certificate)).toEqual(intermediate);

    const windows: [x509.X509Certificate, Date, Date, number][] = [
      [root, row.rootCaIssuedAt, row.rootCaExpiration, 20],
      [serverCa.certificate, row.serverIntermediateCaIssuedAt, row.serverIntermediateCaExpiration, 10],
      [clientCa.certificate, row.clientIntermediateCaIssuedAt, row.clientIntermediateCaExpiration, 10]
    ];
    windows.forEach(([certificate, issuedAt, expiration, years]) => {
      expect(expiration).toEqual(yearsAfter(issuedAt, years));
      expect(toSeconds(certificate.notBefore)).toBe(toSeconds(issuedAt));
      expect(toSeconds(certificate.notAfter)).toBe(toSeconds(expiration));
    });
  });

  test("should return the stored set on the next call, reading it once on the primary", async () => {
    // Setup
    const { orgKmipCaService, orgKmipCaStore } = setup();
    const orgId = randomUUID();
    const first = await orgKmipCaService.getOrgCas(orgId);
    const findByOrg = vi.spyOn(orgKmipCaStore, "findByOrg");

    // Action
    const second = await orgKmipCaService.getOrgCas(orgId);

    // Assert
    expect(second.serverCa.trustChain()).toBe(first.serverCa.trustChain());
    expect(second.clientCa.trustChain()).toBe(first.clientCa.trustChain());
    expect(findByOrg).toHaveBeenCalledExactlyOnceWith(orgId, { readFrom: ReadFrom.Primary });
  });

  test("should generate the keys before it opens the transaction", async () => {
    // Setup
    const { orgKmipCaService, transactionRunner } = setup();
    const generate = vi.spyOn(OrgKmipCa, "create");
    const run = vi.spyOn(transactionRunner, "run");

    // Action
    await orgKmipCaService.getOrgCas(randomUUID());
    const [generatedAt] = generate.mock.invocationCallOrder;
    generate.mockRestore();

    // Assert
    expect(run).toHaveBeenCalledOnce();
    expect(generatedAt).toBeLessThan(run.mock.invocationCallOrder[0]);
  });

  test("should hand both callers the stored set when two first uses race", async () => {
    // Setup
    const { orgKmipCaService } = setup();
    const orgId = randomUUID();

    // Action
    const [a, b] = await Promise.all([orgKmipCaService.getOrgCas(orgId), orgKmipCaService.getOrgCas(orgId)]);

    // Assert
    expect(a.serverCa.trustChain()).toBe(b.serverCa.trustChain());
    expect(a.clientCa.trustChain()).toBe(b.clientCa.trustChain());
  });

  test("should decrypt and sign with a set another release stored", async () => {
    // Setup
    const { orgKmipCaService, orgKmipCaStore, cipherFor } = setup();
    const orgId = randomUUID();
    const { encryptor, decryptor } = await cipherFor(orgId);
    const row = await buildOrgKmipCaRow(orgId, (plainText) => encryptor({ plainText }).cipherTextBlob);
    await orgKmipCaStore.insert(OrgKmipCa.restore(row));

    // Action
    const cas = await orgKmipCaService.getOrgCas(orgId);
    const client = await issueKmipClientCertificate({
      ...cas,
      clientId: "client-id",
      projectId: "project-id",
      ttl: "1d",
      keyAlgorithm: CertKeyAlgorithm.RSA_2048
    });
    const server = await issueKmipServerCertificate({
      ...cas,
      hostnamesOrIps: "localhost",
      ttl: KmipServerCertificateTtl.create("1d")
    });

    // Assert
    expect(cas.clientCa.certificate.serialNumber).toBe(row.clientIntermediateCaSerialNumber);
    expect(cas.serverCa.certificate.serialNumber).toBe(row.serverIntermediateCaSerialNumber);
    expect(await client.certificate.verify({ publicKey: cas.clientCa.certificate.publicKey })).toBe(true);
    expect(await server.certificate.verify({ publicKey: cas.serverCa.certificate.publicKey })).toBe(true);
    const storedChain = decryptor({ cipherTextBlob: row.encryptedServerIntermediateCaChain }).toString();
    expect(storedChain).toContain("BEGIN CERTIFICATE");
    expect(server.certificateChain).toBe(`${cas.serverCa.certificate.toString("pem")}\n${storedChain}`.trim());
  });
});
