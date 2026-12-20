import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import type { TMetadataScope } from "@app/domains/platform/audit-log-storage/ce/module";

import { InMemoryCertificateRequestStore } from "../../testing/in-memory-certificate-request-store";
import { InMemoryCertificateStore, TInMemoryCertificate } from "../../testing/in-memory-certificate-store";
import { CertificateAuditLogFilterService } from "./service";

const SERIAL = "8a1b2c".padStart(40, "0");

const setup = () => {
  const orgId = randomUUID();
  const projectId = randomUUID();
  const certificateStore = new InMemoryCertificateStore();
  const certificateRequestStore = new InMemoryCertificateRequestStore();
  const filter = new CertificateAuditLogFilterService(certificateStore, certificateRequestStore);
  const addCertificate = (certificate: Partial<TInMemoryCertificate> = {}) =>
    certificateStore.addCertificate({
      orgId,
      projectId,
      serialNumber: randomUUID(),
      commonName: randomUUID(),
      ...certificate
    });
  const resolve = (value: string, inProject?: string) => filter.resolve({ orgId, projectId: inProject, value });
  return { orgId, projectId, certificateStore, certificateRequestStore, addCertificate, resolve };
};

const valuesOf = (scope: TMetadataScope, key: string) => {
  const matcher = scope.anyOf.find((candidate) => candidate.kind === "value" && candidate.key === key);
  return matcher?.kind === "value" ? matcher.values : [];
};

describe("CertificateAuditLogFilterService.resolve", () => {
  test("should resolve a thumbprint to the certificate's ID and serial, which the logs record", async () => {
    // Setup
    const { projectId, addCertificate, resolve } = setup();
    const thumbprint = "a94a8fe5ccb19ba61c4c0873d391e987982fbbd3a94a8fe5ccb19ba61c4c0873";
    const certificateId = addCertificate({
      serialNumber: SERIAL,
      fingerprintSha256: thumbprint.toUpperCase().match(/.{2}/g)!.join(":")
    });

    // Action
    const scope = await resolve(thumbprint, projectId);

    // Assert
    expect(valuesOf(scope, "certificateId")).toEqual([certificateId]);
    expect(valuesOf(scope, "serialNumber")).toEqual(expect.arrayContaining([SERIAL, "8a1b2c"]));
  });

  test("should filter on a serial's spellings when no certificate has it", async () => {
    // Setup
    const { resolve } = setup();

    // Action
    const scope = await resolve("8A:1B:2C");

    // Assert
    expect(valuesOf(scope, "certificateId")).toEqual([]);
    expect(valuesOf(scope, "serialNumber")).toEqual(expect.arrayContaining(["8a1b2c", SERIAL]));
  });

  test("should cover every certificate that uses a common name, and their requests", async () => {
    // Setup
    const { projectId, certificateRequestStore, addCertificate, resolve } = setup();
    const first = addCertificate({ serialNumber: SERIAL, commonName: "api.acme.internal" });
    const renewed = addCertificate({ serialNumber: "5".repeat(40), commonName: "API.acme.internal" });
    const requests = [certificateRequestStore.addRequest(first), certificateRequestStore.addRequest(renewed)];

    // Action
    const scope = await resolve("API.acme.internal", projectId);

    // Assert
    expect(valuesOf(scope, "certificateId")).toEqual([first, renewed]);
    expect(valuesOf(scope, "certificateRequestId")).toEqual(requests);
    expect(valuesOf(scope, "serialNumber")).toEqual(expect.arrayContaining([SERIAL, "5".repeat(40)]));
    expect(scope.anyOf).toContainEqual({ kind: "caseInsensitiveValue", key: "commonName", value: "api.acme.internal" });
  });

  test("should still match logs that record a common name no certificate uses", async () => {
    // Setup
    const { resolve } = setup();

    // Action
    const scope = await resolve("never-issued.acme.internal");

    // Assert
    expect(scope).toEqual({
      anyOf: [
        { kind: "caseInsensitiveValue", key: "cn", value: "never-issued.acme.internal" },
        { kind: "caseInsensitiveValue", key: "commonName", value: "never-issued.acme.internal" },
        {
          kind: "caseInsensitiveObjectList",
          key: "certificates",
          field: "commonName",
          value: "never-issued.acme.internal"
        }
      ]
    });
  });

  test("should refuse a common name more than 1,000 certificates use instead of truncating it", async () => {
    // Setup
    const { addCertificate, resolve } = setup();
    Array.from({ length: 1001 }, () => addCertificate({ commonName: "api.acme.internal" }));

    // Action
    const result = resolve(" api.acme.internal ");

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({
        message:
          "More than 1,000 certificates use the common name 'api.acme.internal'. Filter by the certificate's serial number, thumbprint, or ID instead."
      })
    );
  });

  test("should accept a common name exactly 1,000 certificates use", async () => {
    // Setup
    const { addCertificate, resolve } = setup();
    Array.from({ length: 1000 }, () => addCertificate({ commonName: "api.acme.internal" }));

    // Action
    const scope = await resolve("api.acme.internal");

    // Assert
    expect(valuesOf(scope, "certificateId")).toHaveLength(1000);
  });

  test("should match the requests that issued a certificate found by ID, without a common name lookup", async () => {
    // Setup
    const { certificateStore, certificateRequestStore, addCertificate, resolve } = setup();
    const certificateId = addCertificate({ serialNumber: SERIAL });
    const request = certificateRequestStore.addRequest(certificateId);
    const byCommonName = vi.spyOn(certificateStore, "findByCommonNameInOrg");

    // Action
    const scope = await resolve(certificateId);

    // Assert
    expect(valuesOf(scope, "certificateRequestId")).toEqual([request]);
    expect(byCommonName).not.toHaveBeenCalled();
  });

  test("should collect every copy that shares the serial of a certificate found by ID", async () => {
    // Setup
    const { addCertificate, resolve } = setup();
    const original = addCertificate({ serialNumber: SERIAL });
    const reimported = addCertificate({ serialNumber: SERIAL });

    // Action
    const scope = await resolve(reimported);

    // Assert
    expect(valuesOf(scope, "certificateId")).toEqual([reimported, original]);
  });

  test("should find every copy of a serial in one lookup", async () => {
    // Setup
    const { certificateStore, addCertificate, resolve } = setup();
    const original = addCertificate({ serialNumber: SERIAL });
    const reimported = addCertificate({ serialNumber: SERIAL });
    const byIdentifier = vi.spyOn(certificateStore, "findByAnyIdentifierInOrg");

    // Action
    const scope = await resolve(SERIAL);

    // Assert
    expect(byIdentifier).toHaveBeenCalledTimes(1);
    expect(valuesOf(scope, "certificateId")).toEqual([original, reimported]);
  });

  test("should find a certificate stored with an uppercase serial from a lowercase one", async () => {
    // Setup
    const uppercaseSerial = "35DC448B14D86FC1DE6603CC4F8A06D1E90C4EA0";
    const { addCertificate, resolve } = setup();
    const certificateId = addCertificate({ serialNumber: uppercaseSerial });

    // Action
    const scope = await resolve(uppercaseSerial.toLowerCase());

    // Assert
    expect(valuesOf(scope, "certificateId")).toEqual([certificateId]);
    expect(valuesOf(scope, "serialNumber")).toEqual(
      expect.arrayContaining([uppercaseSerial, uppercaseSerial.toLowerCase()])
    );
  });

  test("should look only in the project when one is given", async () => {
    // Setup
    const { addCertificate, resolve } = setup();
    addCertificate({ serialNumber: SERIAL, projectId: randomUUID() });

    // Action
    const scope = await resolve(SERIAL, randomUUID());

    // Assert
    expect(valuesOf(scope, "certificateId")).toEqual([]);
  });
});
