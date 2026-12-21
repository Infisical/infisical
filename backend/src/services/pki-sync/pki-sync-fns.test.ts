import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import * as x509 from "@peculiar/x509";

import { crypto } from "@app/lib/crypto/cryptography";
import { initializePqcSupport } from "@app/lib/crypto/pqc";
import { verifyPqcOpenSSLAvailability } from "@app/lib/crypto/pqc/pqc-openssl";

import { PkiSync } from "./pki-sync-enums";
import { PkiSyncExportFormat } from "./pki-sync-export-fns";
import { hasAnyPkiSyncFilter } from "./pki-sync-filter-fns";
import {
  assertFiltersCannotExceedCertificateCap,
  assertPkiSyncCanHoldCertificateCount,
  assertPkiSyncLinkedCertificatesFitCaps,
  getPkiSyncCertificateCap,
  getPkiSyncProviderCapabilities,
  listPkiSyncOptions,
  matchesCertificateNameSchema,
  parsePkiSyncErrorMessage,
  PkiSyncFns
} from "./pki-sync-fns";

const { providerSyncCertificates } = vi.hoisted(() => ({ providerSyncCertificates: vi.fn() }));

vi.mock("./aws-certificate-manager/aws-certificate-manager-pki-sync-fns", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  awsCertificateManagerPkiSyncFactory: () => ({ syncCertificates: providerSyncCertificates })
}));
vi.mock("./linux-server/linux-server-pki-sync-fns", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  linuxServerPkiSyncFactory: () => ({ syncCertificates: providerSyncCertificates })
}));
vi.mock("./windows-server/windows-server-pki-sync-fns", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  windowsServerPkiSyncFactory: () => ({ syncCertificates: providerSyncCertificates })
}));
vi.mock("./netscaler/netscaler-pki-sync-fns", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  netScalerPkiSyncFactory: () => ({ syncCertificates: providerSyncCertificates })
}));

// A dash-stripped UUID (what {{certificateId}}, {{profileId}}, {{applicationId}} resolve to).
const HEX = "550e8400e29b41d4a716446655440000";
const OTHER_HEX = "abcdef001111222233334444aaaaaaaa";

describe("matchesCertificateNameSchema (managed-certificate detection for cleanup)", () => {
  test("with no schema, treats every name as a candidate", () => {
    expect(matchesCertificateNameSchema("literally-anything", undefined)).toBe(true);
  });

  describe('schema "Infisical-{{certificateId}}"', () => {
    const schema = "Infisical-{{certificateId}}";

    test("matches a name Infisical produced", () => {
      expect(matchesCertificateNameSchema(`Infisical-${HEX}`, schema)).toBe(true);
    });

    test("matches any cert ID, not just one specific cert (so renewed/other certs are cleaned up)", () => {
      expect(matchesCertificateNameSchema(`Infisical-${OTHER_HEX}`, schema)).toBe(true);
    });

    test("rejects a name with a non-hex ID segment", () => {
      expect(matchesCertificateNameSchema("Infisical-not-a-real-id", schema)).toBe(false);
    });

    test("rejects an ID that is not exactly 32 hex chars", () => {
      expect(matchesCertificateNameSchema(`Infisical-${HEX.slice(0, 31)}`, schema)).toBe(false);
    });

    test("rejects extra prefix or suffix (anchored match)", () => {
      expect(matchesCertificateNameSchema(`prod-Infisical-${HEX}`, schema)).toBe(false);
      expect(matchesCertificateNameSchema(`Infisical-${HEX}-extra`, schema)).toBe(false);
    });

    // Deletion safety: a certificate that did NOT come from this schema must never be considered managed.
    test("does NOT match unrelated certificates", () => {
      expect(matchesCertificateNameSchema("my-own-prod-cert", schema)).toBe(false);
      expect(matchesCertificateNameSchema("acme-com-2024", schema)).toBe(false);
      expect(matchesCertificateNameSchema("", schema)).toBe(false);
    });
  });

  test("matches profile-ID based names", () => {
    expect(matchesCertificateNameSchema(`p-${HEX}`, "p-{{profileId}}")).toBe(true);
    expect(matchesCertificateNameSchema("p-notaprofile", "p-{{profileId}}")).toBe(false);
  });

  test("matches application-ID based names", () => {
    expect(matchesCertificateNameSchema(`${HEX}-cert`, "{{applicationId}}-cert")).toBe(true);
    expect(matchesCertificateNameSchema("xyz-cert", "{{applicationId}}-cert")).toBe(false);
  });

  describe('schema "{{commonName}}-{{certificateId}}"', () => {
    const schema = "{{commonName}}-{{certificateId}}";

    test("matches arbitrary common names anchored by the cert ID", () => {
      expect(matchesCertificateNameSchema(`app.example.com-${HEX}`, schema)).toBe(true);
      expect(matchesCertificateNameSchema(`anything.here-${HEX}`, schema)).toBe(true);
    });

    // The wildcard is for the common-name slot only; the cert-ID anchor still has to match.
    test("still requires a valid cert ID, so it does not match every name", () => {
      expect(matchesCertificateNameSchema("app.example.com-nothex", schema)).toBe(false);
    });
  });

  test("treats regex-special literal characters in the schema as literals", () => {
    const schema = "cert.{{certificateId}}.pem";
    expect(matchesCertificateNameSchema(`cert.${HEX}.pem`, schema)).toBe(true);
    // The '.' must be literal, not a regex any-char.
    expect(matchesCertificateNameSchema(`certX${HEX}Ypem`, schema)).toBe(false);
  });

  test("no longer expands {{environment}} (removed placeholder)", () => {
    // {{environment}} is treated as a literal now, so a name where it was substituted with 'global' won't match.
    expect(matchesCertificateNameSchema(`global-${HEX}`, "{{environment}}-{{certificateId}}")).toBe(false);
  });

  test("matches UUIDs whether dash-stripped or raw (AWS Secrets Manager stores the dashed form)", () => {
    const dashed = "550e8400-e29b-41d4-a716-446655440000";
    expect(matchesCertificateNameSchema(`infisical-${HEX}`, "infisical-{{certificateId}}")).toBe(true);
    expect(matchesCertificateNameSchema(`infisical-${dashed}`, "infisical-{{certificateId}}")).toBe(true);
  });

  test("common-name slot uses a constrained charset, not a greedy .*", () => {
    const schema = "{{commonName}}-{{certificateId}}";
    // a value containing characters outside the sanitized set (e.g. a space) must not match
    expect(matchesCertificateNameSchema(`weird name-${HEX}`, schema)).toBe(false);
    expect(matchesCertificateNameSchema(`weird/name-${HEX}`, schema)).toBe(false);
  });
});

describe("getPkiSyncProviderCapabilities: canRunPostSyncCommand", () => {
  // The service rejects a command on this, and the UI reads it from the API to decide whether the
  // Post-Sync Command step exists, so a destination added without it goes wrong in both places.
  const SHELL_DESTINATIONS = [PkiSync.LinuxServer, PkiSync.WindowsServer, PkiSync.WindowsCertificateStore];

  test.each(SHELL_DESTINATIONS)("%s can run one", (destination) => {
    expect(getPkiSyncProviderCapabilities(destination).canRunPostSyncCommand).toBe(true);
  });

  test.each(Object.values(PkiSync).filter((destination) => !SHELL_DESTINATIONS.includes(destination)))(
    "%s cannot run one",
    (destination) => {
      expect(getPkiSyncProviderCapabilities(destination).canRunPostSyncCommand).toBe(false);
    }
  );

  test("every destination states the capability, so a new one cannot leave it undefined", () => {
    Object.values(PkiSync).forEach((destination) => {
      expect(typeof getPkiSyncProviderCapabilities(destination).canRunPostSyncCommand).toBe("boolean");
    });
  });
});

describe("parsePkiSyncErrorMessage", () => {
  // The three sync/import/remove message columns are varchar(1024), so an over-long message makes
  // the status write throw and leaves the sync stuck reporting "running".
  test("caps the message at the width of the columns it is written to", () => {
    const message = parsePkiSyncErrorMessage(new Error("x".repeat(2000)));

    expect(message).toHaveLength(1024);
    expect(message.endsWith("...")).toBe(true);
  });

  test("caps a thrown string too", () => {
    expect(parsePkiSyncErrorMessage("y".repeat(2000))).toHaveLength(1024);
  });

  test("leaves a provider message that fits the widened column alone", () => {
    const provider = `GCP rejected the certificate map entry creation: ${"detail ".repeat(60)}`;

    expect(provider.length).toBeGreaterThan(255);
    expect(parsePkiSyncErrorMessage(new Error(provider))).toBe(provider);
  });

  test("leaves a message that already fits untouched", () => {
    expect(parsePkiSyncErrorMessage(new Error("Connection refused by the destination host"))).toBe(
      "Connection refused by the destination host"
    );
  });

  test("falls back to a readable message for a non-error throw", () => {
    expect(parsePkiSyncErrorMessage({ weird: true })).toBe(
      "An unknown error occurred during certificate sync operation"
    );
  });
});

describe("assertPkiSyncCanHoldCertificateCount", () => {
  const multiCertSchema = { certificateNameSchema: "Infisical-{{certificateId}}" };

  test("a destination with no cap accepts any number of certificates", () => {
    expect(() =>
      assertPkiSyncCanHoldCertificateCount(PkiSync.AwsCertificateManager, multiCertSchema, undefined, 499)
    ).not.toThrow();
    expect(() =>
      assertPkiSyncCanHoldCertificateCount(PkiSync.AwsCertificateManager, multiCertSchema, undefined, 25_000)
    ).not.toThrow();
  });

  test("rejects more than one certificate on a single-certificate destination", () => {
    expect(() =>
      assertPkiSyncCanHoldCertificateCount(PkiSync.NutanixPrismCentral, multiCertSchema, undefined, 1)
    ).not.toThrow();
    expect(() =>
      assertPkiSyncCanHoldCertificateCount(PkiSync.NutanixPrismCentral, multiCertSchema, undefined, 2)
    ).toThrow("at most 1 certificate");
  });

  test("does not constrain a sync that holds one certificate", () => {
    expect(() =>
      assertPkiSyncCanHoldCertificateCount(PkiSync.LinuxServer, { certificateNameSchema: "static" }, undefined, 1)
    ).not.toThrow();
  });

  test("rejects a name schema with no placeholder once more than one certificate is held", () => {
    expect(() =>
      assertPkiSyncCanHoldCertificateCount(PkiSync.LinuxServer, { certificateNameSchema: "static" }, undefined, 2)
    ).toThrow("no placeholder");
  });

  test("rejects a sync with no name schema at all once more than one certificate is held", () => {
    expect(() => assertPkiSyncCanHoldCertificateCount(PkiSync.LinuxServer, undefined, undefined, 2)).toThrow(
      "no placeholder"
    );
  });

  test("accepts a name schema with a placeholder", () => {
    expect(() =>
      assertPkiSyncCanHoldCertificateCount(PkiSync.LinuxServer, multiCertSchema, undefined, 2)
    ).not.toThrow();
  });

  test("rejects a post-sync command that names a single certificate", () => {
    expect(() =>
      assertPkiSyncCanHoldCertificateCount(
        PkiSync.LinuxServer,
        { ...multiCertSchema, postSyncCommand: "cat {{certificatePath}}" },
        undefined,
        2
      )
    ).toThrow("certificatePath");
  });

  test("rejects a health-check command that names a single certificate", () => {
    expect(() =>
      assertPkiSyncCanHoldCertificateCount(
        PkiSync.LinuxServer,
        { ...multiCertSchema, healthCheckCommand: "openssl x509 -in {{certificatePath}}" },
        undefined,
        2
      )
    ).toThrow("certificatePath");
  });

  test("accepts a command that covers every certificate in the run", () => {
    expect(() =>
      assertPkiSyncCanHoldCertificateCount(
        PkiSync.LinuxServer,
        { ...multiCertSchema, postSyncCommand: "ls {{certificateDirectory}}" },
        undefined,
        2
      )
    ).not.toThrow();
  });

  test("ignores destinations without a config-derived cap", () => {
    expect(() =>
      assertPkiSyncCanHoldCertificateCount(PkiSync.AwsCertificateManager, multiCertSchema, { region: "us-east-2" }, 500)
    ).not.toThrow();
  });

  test("applies the GCP certificate map entry cap", () => {
    const gcp = { certificateMapBinding: { certificateMap: "my-map" } };
    expect(() =>
      assertPkiSyncCanHoldCertificateCount(PkiSync.GcpCertificateManager, multiCertSchema, gcp, 4)
    ).not.toThrow();
    expect(() => assertPkiSyncCanHoldCertificateCount(PkiSync.GcpCertificateManager, multiCertSchema, gcp, 5)).toThrow(
      "at most 4 certificates"
    );
  });
});

describe("hasAnyPkiSyncFilter", () => {
  test("is false when no filters are stored, which means the sync holds nothing", () => {
    expect(hasAnyPkiSyncFilter(null)).toBe(false);
    expect(hasAnyPkiSyncFilter(undefined)).toBe(false);
    expect(hasAnyPkiSyncFilter({})).toBe(false);
  });

  test("is true for a present filter, empty or not", () => {
    expect(hasAnyPkiSyncFilter({ profileIds: [] })).toBe(true);
    expect(hasAnyPkiSyncFilter({ certificateOrderIds: [] })).toBe(true);
    expect(hasAnyPkiSyncFilter({ metadata: [] })).toBe(true);
    expect(hasAnyPkiSyncFilter({ profileIds: ["p1"] })).toBe(true);
  });
});

describe("getPkiSyncCertificateCap", () => {
  const multiCertSchema = { certificateNameSchema: "{{certificateId}}" };

  test("no cap when the destination and options both allow many", () => {
    expect(getPkiSyncCertificateCap(PkiSync.AwsCertificateManager, multiCertSchema, {})).toBeUndefined();
  });

  test("caps at 1 for a destination that holds one certificate", () => {
    expect(getPkiSyncCertificateCap(PkiSync.NutanixPrismCentral, multiCertSchema, {})).toBe(1);
  });

  test("caps at 1 when the name schema has no placeholder", () => {
    expect(getPkiSyncCertificateCap(PkiSync.LinuxServer, { certificateNameSchema: "static" }, {})).toBe(1);
  });

  test("caps at 1 when a host command names a single certificate", () => {
    expect(
      getPkiSyncCertificateCap(
        PkiSync.LinuxServer,
        { ...multiCertSchema, postSyncCommand: "cat {{certificatePath}}" },
        {}
      )
    ).toBe(1);
  });

  test("caps at the GCP map-entry limit when a certificate map is bound", () => {
    expect(
      getPkiSyncCertificateCap(PkiSync.GcpCertificateManager, multiCertSchema, {
        certificateMapBinding: { certificateMap: "my-map" }
      })
    ).toBe(4);
  });

  test("takes the smallest applicable cap", () => {
    expect(
      getPkiSyncCertificateCap(
        PkiSync.GcpCertificateManager,
        { certificateNameSchema: "static" },
        {
          certificateMapBinding: { certificateMap: "my-map" }
        }
      )
    ).toBe(1);
  });
});

describe("assertFiltersCannotExceedCertificateCap", () => {
  const single = { certificateNameSchema: "static" };
  const many = { certificateNameSchema: "{{certificateId}}" };
  const assertSingle = (filters: Parameters<typeof assertFiltersCannotExceedCertificateCap>[3]) => () =>
    assertFiltersCannotExceedCertificateCap(PkiSync.LinuxServer, single, {}, filters);

  test("an uncapped sync accepts any filter", () => {
    expect(() =>
      assertFiltersCannotExceedCertificateCap(PkiSync.LinuxServer, many, {}, { profileIds: ["p"] })
    ).not.toThrow();
    expect(() => assertFiltersCannotExceedCertificateCap(PkiSync.LinuxServer, many, {}, null)).not.toThrow();
  });

  test("a single certificate order is accepted", () => {
    expect(assertSingle({ certificateOrderIds: ["o"] })).not.toThrow();
  });

  test("an empty list is accepted, since it matches nothing", () => {
    expect(assertSingle({ certificateOrderIds: [] })).not.toThrow();
  });

  test("a certificate order combined with a growable filter is rejected", () => {
    expect(assertSingle({ certificateOrderIds: ["o"], profileIds: ["p"] })).toThrow(
      "only accepts a certificate order filter. Remove the certificate profile filter."
    );
    expect(assertSingle({ certificateOrderIds: ["o"], metadata: [{ key: "tier" }] })).toThrow(
      "only accepts a certificate order filter. Remove the metadata filter."
    );
    expect(assertSingle({ certificateOrderIds: ["o"], profileIds: ["p"], metadata: [{ key: "tier" }] })).toThrow(
      "Remove the certificate profile and metadata filter."
    );
  });

  test("two certificate orders are rejected", () => {
    expect(assertSingle({ certificateOrderIds: ["o1", "o2"] })).toThrow("can name at most 1 certificate order");
  });

  test("a profile filter on its own is rejected, because it grows as certificates are issued", () => {
    expect(assertSingle({ profileIds: ["p"] })).toThrow("only accepts a certificate order filter");
  });

  test("a metadata filter on its own is rejected", () => {
    expect(assertSingle({ metadata: [{ key: "tier", value: "prod" }] })).toThrow(
      "only accepts a certificate order filter"
    );
  });

  test("a capped sync rejects a growable filter whatever its own cap is", () => {
    const gcp = { certificateMapBinding: { certificateMap: "my-map" } };
    expect(() =>
      assertFiltersCannotExceedCertificateCap(PkiSync.GcpCertificateManager, many, gcp, {
        certificateOrderIds: ["o1"],
        profileIds: ["p"]
      })
    ).toThrow("holds at most 4 certificates, so it only accepts a certificate order filter");
  });

  test("no filters at all is accepted, since a sync with no filters holds nothing", () => {
    expect(assertSingle(null)).not.toThrow();
    expect(assertSingle(undefined)).not.toThrow();
    expect(assertSingle({})).not.toThrow();
  });

  test("four certificate orders are accepted under the GCP map-entry cap but five are not", () => {
    const gcp = { certificateMapBinding: { certificateMap: "my-map" } };
    const four = ["o1", "o2", "o3", "o4"];
    expect(() =>
      assertFiltersCannotExceedCertificateCap(PkiSync.GcpCertificateManager, many, gcp, { certificateOrderIds: four })
    ).not.toThrow();
    expect(() =>
      assertFiltersCannotExceedCertificateCap(PkiSync.GcpCertificateManager, many, gcp, {
        certificateOrderIds: [...four, "e"]
      })
    ).toThrow("can name at most 4 certificate orders");
  });
});

describe("listPkiSyncOptions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const optionFor = (destination: PkiSync) => listPkiSyncOptions().find((o) => o.destination === destination);

  test("marks JKS unsupported for server destinations in FIPS mode", () => {
    vi.spyOn(crypto, "isFipsModeEnabled").mockReturnValue(true);
    expect(optionFor(PkiSync.LinuxServer)).toMatchObject({ unsupportedExportFormats: [PkiSyncExportFormat.Jks] });
    expect(optionFor(PkiSync.WindowsServer)).toMatchObject({ unsupportedExportFormats: [PkiSyncExportFormat.Jks] });
    expect(optionFor(PkiSync.AzureKeyVault)).not.toHaveProperty("unsupportedExportFormats");
  });

  test("lists no unsupported formats outside FIPS mode", () => {
    vi.spyOn(crypto, "isFipsModeEnabled").mockReturnValue(false);
    expect(optionFor(PkiSync.LinuxServer)).not.toHaveProperty("unsupportedExportFormats");
  });
});

describe("PkiSyncFns.syncCertificates with composite certificates", () => {
  const certificates: Record<
    string,
    { cert: string; privateKey: string; fullCertificateChain?: string; certificateId?: string }
  > = {};

  let isPqcOpensslAvailable = false;

  beforeAll(async () => {
    await initializePqcSupport();
    isPqcOpensslAvailable = await verifyPqcOpenSSLAvailability();
    const { tests } = JSON.parse(
      readFileSync(join(__dirname, "../../lib/crypto/pqc/composite/fixtures/rfc10073-vectors.json"), "utf8")
    ) as { tests: { tcId: string; x5c: string }[] };
    const compositeDer = Buffer.from(tests.find(({ tcId }) => tcId === "id-MLDSA44-ECDSA-P256-SHA256")!.x5c, "base64");
    const keys = (await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;
    const classical = await x509.X509CertificateGenerator.createSelfSigned({
      name: "CN=classical.example.com",
      keys,
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" }
    });
    certificates.composite = {
      cert: new x509.X509Certificate(compositeDer).toString("pem"),
      privateKey: "key",
      certificateId: "composite-certificate-id"
    };
    certificates.classical = { cert: classical.toString("pem"), privateKey: "key" };
    certificates.classicalWithId = { ...certificates.classical, certificateId: "classical-certificate-id" };
    certificates.classicalUnderCompositeRoot = {
      cert: classical.toString("pem"),
      privateKey: "key",
      fullCertificateChain: certificates.composite.cert
    };
  });

  afterAll(() => {
    x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    providerSyncCertificates.mockReset();
  });

  const nonEmpty = (set?: Set<string>) => (set?.size ? set : undefined);
  const setSyncMetadataFlag = vi.fn(async () => undefined);

  const syncCertificates = async (
    destination: PkiSync,
    names: string[],
    syncOptions: object = {},
    syncRecords: object[] = [],
    certificatesById: Record<string, object> = {}
  ) => {
    providerSyncCertificates.mockImplementation(async (_pkiSync, certificateMap: object) => ({
      uploaded: Object.keys(certificateMap).length,
      skipped: 0,
      removed: 1
    }));
    const result = await PkiSyncFns.syncCertificates(
      { destination, syncOptions } as never,
      Object.fromEntries(names.map((name) => [name, certificates[name]])),
      {
        gatewayConnectionService: {},
        certificateSyncDAL: { findByPkiSyncId: vi.fn().mockResolvedValue(syncRecords), setSyncMetadataFlag },
        certificateDAL: {
          findById: vi.fn(async (id: string) => certificatesById[id]),
          find: vi.fn(async ({ $in: { id: ids } }: { $in: { id: string[] } }) =>
            ids.map((id) => certificatesById[id]).filter(Boolean)
          )
        }
      } as never
    );
    const [[sentPkiSync, sentCertificateMap]] = providerSyncCertificates.mock.calls as [
      [
        {
          syncOptions: Record<string, unknown>;
          retainedDestinationIdentifiers?: Set<string>;
          retainedCertificateIds?: Set<string>;
          unretainedSkippedCertificateIds?: Set<string>;
        },
        object
      ]
    ];
    return {
      result,
      sentToDestination: Object.keys(sentCertificateMap),
      sentSyncOptions: sentPkiSync.syncOptions,
      retainedDestinationIdentifiers: nonEmpty(sentPkiSync.retainedDestinationIdentifiers),
      retainedCertificateIds: nonEmpty(sentPkiSync.retainedCertificateIds),
      unretainedSkippedCertificateIds: nonEmpty(sentPkiSync.unretainedSkippedCertificateIds)
    };
  };

  test("a destination that takes a PEM file receives the composite certificate", async ({ skip }) => {
    if (!isPqcOpensslAvailable) skip();
    const { result, sentToDestination } = await syncCertificates(PkiSync.LinuxServer, ["composite", "classical"]);

    expect(sentToDestination).toEqual(["composite", "classical"]);
    expect(result.details?.skippedCertificates).toBeUndefined();
  });

  test("a destination that can't take composites skips the composite certificate", async ({ skip }) => {
    if (!isPqcOpensslAvailable) skip();
    const { result, sentToDestination } = await syncCertificates(PkiSync.AwsCertificateManager, [
      "composite",
      "classical"
    ]);

    expect(sentToDestination).toEqual(["classical"]);
    expect(result).toMatchObject({ uploaded: 1, skipped: 1 });
    expect(result.details?.skippedCertificates?.map(({ name }) => name)).toEqual(["composite"]);
    expect(result.details?.skippedCertificates?.[0].reason).toMatch(
      /AWS Certificate Manager doesn't support composite/
    );
  });

  test("a destination that can't take composites skips a classical certificate whose chain has a composite CA", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    const { sentToDestination } = await syncCertificates(PkiSync.AwsCertificateManager, [
      "classicalUnderCompositeRoot",
      "classical"
    ]);

    expect(sentToDestination).toEqual(["classical"]);
  });

  test("Linux server with exportFormat PKCS12 skips the composite certificate with the PEM hint", async ({ skip }) => {
    if (!isPqcOpensslAvailable) skip();
    const { result, sentToDestination } = await syncCertificates(PkiSync.LinuxServer, ["composite", "classical"], {
      exportFormat: PkiSyncExportFormat.Pkcs12
    });

    expect(sentToDestination).toEqual(["classical"]);
    expect(result.details?.skippedCertificates?.map(({ name }) => name)).toEqual(["composite"]);
    expect(result.details?.skippedCertificates?.[0].reason).toBe(
      "Infisical delivers composite certificates only in PEM format. Use the PEM export format instead."
    );
  });

  test("Windows server with exportFormat PEM receives the composite certificate", async ({ skip }) => {
    if (!isPqcOpensslAvailable) skip();
    const { result, sentToDestination } = await syncCertificates(PkiSync.WindowsServer, ["composite", "classical"], {
      exportFormat: PkiSyncExportFormat.Pem
    });

    expect(sentToDestination).toEqual(["composite", "classical"]);
    expect(result.details?.skippedCertificates).toBeUndefined();
  });

  test("Windows server with exportFormat PKCS12 skips the composite certificate with the PEM hint", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    const { result, sentToDestination } = await syncCertificates(PkiSync.WindowsServer, ["composite", "classical"], {
      exportFormat: PkiSyncExportFormat.Pkcs12
    });

    expect(sentToDestination).toEqual(["classical"]);
    expect(result.details?.skippedCertificates?.map(({ name }) => name)).toEqual(["composite"]);
    expect(result.details?.skippedCertificates?.[0].reason).toMatch(/Use the PEM export format instead/);
  });

  test("Windows server with no stored export format skips the composite certificate like its PKCS12 default", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    const { result, sentToDestination } = await syncCertificates(PkiSync.WindowsServer, ["composite", "classical"]);

    expect(sentToDestination).toEqual(["classical"]);
    expect(result.details?.skippedCertificates?.[0].reason).toMatch(/Use the PEM export format instead/);
  });

  test("a destination that can't take composites still runs when only composites remain", async ({ skip }) => {
    if (!isPqcOpensslAvailable) skip();
    const { result, sentToDestination } = await syncCertificates(PkiSync.NetScaler, ["composite"]);

    expect(sentToDestination).toEqual([]);
    expect(result).toMatchObject({ uploaded: 0, skipped: 1 });
    expect(result.details?.skippedCertificates?.[0].reason).toMatch(/NetScaler doesn't support composite/);
  });

  test("a skipped renewal keeps only its own destination entries and leaves removal on for the rest", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    const syncOptions = { canRemoveCertificates: true, certificateNameSchema: "Infisical-{{certificateId}}" };

    const skippedRun = await syncCertificates(PkiSync.AwsCertificateManager, ["composite", "classical"], syncOptions, [
      {
        certificateId: "composite-certificate-id",
        externalIdentifier: "arn:aws:acm:us-east-1:111111111111:certificate/old",
        syncMetadata: { files: ["/etc/ssl/old.pem"] }
      },
      {
        certificateId: "unrelated-certificate-id",
        externalIdentifier: "arn:aws:acm:us-east-1:111111111111:certificate/unrelated"
      }
    ]);
    expect(skippedRun.sentSyncOptions).toEqual(syncOptions);
    expect(skippedRun.retainedDestinationIdentifiers).toEqual(
      new Set(["arn:aws:acm:us-east-1:111111111111:certificate/old", "/etc/ssl/old.pem"])
    );
  });

  test("keeps the entry a composite renewal never replaced after that renewal expires and leaves the certificate map", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    const syncOptions = { canRemoveCertificates: true, certificateNameSchema: "Infisical-{{certificateId}}" };
    const installedArn = "arn:aws:acm:us-east-1:111111111111:certificate/installed";
    const expiredCompositeRenewal = {
      id: "expired-composite-id",
      status: "active",
      keyAlgorithm: "MLDSA44-ECDSA-P256-SHA256",
      notAfter: new Date(Date.now() - 1000),
      renewedFromCertificateId: "installed-id"
    };
    const certificatesById = {
      "expired-composite-id": expiredCompositeRenewal,
      "installed-id": { id: "installed-id", keyAlgorithm: "RSA_2048", status: "active", deletedAt: null }
    };

    const run = await syncCertificates(
      PkiSync.AwsCertificateManager,
      ["classical"],
      syncOptions,
      [{ certificateId: "expired-composite-id", externalIdentifier: installedArn }],
      certificatesById
    );

    expect(run.sentToDestination).toEqual(["classical"]);
    expect(run.retainedDestinationIdentifiers).toEqual(new Set([installedArn]));
    expect(run.retainedCertificateIds).toEqual(new Set(["expired-composite-id", "installed-id"]));
    expect(run.result.details?.skippedCertificates).toBeUndefined();

    providerSyncCertificates.mockReset();
    const classicalHolder = await syncCertificates(
      PkiSync.AwsCertificateManager,
      ["classical"],
      syncOptions,
      [{ certificateId: "installed-id", externalIdentifier: installedArn }],
      certificatesById
    );
    expect(classicalHolder.retainedDestinationIdentifiers).toBeUndefined();

    providerSyncCertificates.mockReset();
    const supersededComposite = await syncCertificates(
      PkiSync.AwsCertificateManager,
      ["classical"],
      syncOptions,
      [{ certificateId: "expired-composite-id", externalIdentifier: installedArn }],
      {
        ...certificatesById,
        "expired-composite-id": { ...expiredCompositeRenewal, renewedByCertificateId: "classical-renewal-id" }
      }
    );
    expect(supersededComposite.retainedDestinationIdentifiers).toBeUndefined();
  });

  test("keeps the entry for an expired classical-key renewal that was composite-signed or skipped for a composite chain", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    const syncOptions = { canRemoveCertificates: true, certificateNameSchema: "Infisical-{{certificateId}}" };
    const installedArn = "arn:aws:acm:us-east-1:111111111111:certificate/installed";
    const expiredClassicalRenewal = {
      id: "expired-renewal-id",
      status: "active",
      keyAlgorithm: "RSA_2048",
      signatureAlgorithm: "RSA-SHA256",
      notAfter: new Date(Date.now() - 1000),
      renewedFromCertificateId: "installed-id"
    };
    const installed = { id: "installed-id", keyAlgorithm: "RSA_2048", status: "active", deletedAt: null };
    const runWith = async (renewal: object, renewalRecord: object) => {
      providerSyncCertificates.mockReset();
      return syncCertificates(
        PkiSync.AwsCertificateManager,
        ["classical"],
        syncOptions,
        [{ certificateId: "expired-renewal-id", externalIdentifier: installedArn, ...renewalRecord }],
        { "expired-renewal-id": renewal, "installed-id": installed }
      );
    };

    const compositeSigned = await runWith(
      { ...expiredClassicalRenewal, signatureAlgorithm: "MLDSA44-ECDSA-P256-SHA256" },
      {}
    );
    expect(compositeSigned.retainedDestinationIdentifiers).toEqual(new Set([installedArn]));

    const skippedForCompositeChain = await runWith(expiredClassicalRenewal, {
      syncStatus: "running",
      lastSyncMessage: "Syncing certificate to destination",
      syncMetadata: { compositeSkipped: true }
    });
    expect(skippedForCompositeChain.retainedDestinationIdentifiers).toEqual(new Set([installedArn]));
    expect(skippedForCompositeChain.retainedCertificateIds).toEqual(new Set(["expired-renewal-id", "installed-id"]));

    const neverSkipped = await runWith(expiredClassicalRenewal, {
      syncStatus: "failed",
      lastSyncMessage: "Failed to sync certificate: AccessDenied"
    });
    expect(neverSkipped.retainedDestinationIdentifiers).toBeUndefined();
  });

  test("flags a skipped composite certificate on its sync record once, and never clears the flag before delivery", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    setSyncMetadataFlag.mockClear();
    await syncCertificates(PkiSync.AwsCertificateManager, ["composite", "classicalWithId"], {}, [
      { id: "composite-record", certificateId: "composite-certificate-id", syncMetadata: { isDefault: true } },
      { id: "classical-record", certificateId: "classical-certificate-id", syncMetadata: { compositeSkipped: true } }
    ]);
    expect(setSyncMetadataFlag).toHaveBeenCalledTimes(1);
    expect(setSyncMetadataFlag).toHaveBeenCalledWith(undefined, "compositeSkipped", ["composite-certificate-id"]);

    setSyncMetadataFlag.mockClear();
    await syncCertificates(PkiSync.AwsCertificateManager, ["composite"], {}, [
      { id: "composite-record", certificateId: "composite-certificate-id", syncMetadata: { compositeSkipped: true } }
    ]);
    expect(setSyncMetadataFlag).not.toHaveBeenCalled();
  });

  test("a skipped renewal stops protecting the entry it replaces once the certificate installed there is revoked, deleted or expired", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    const syncOptions = { canRemoveCertificates: true, certificateNameSchema: "Infisical-{{certificateId}}" };
    const predecessorArn = "arn:aws:acm:us-east-1:111111111111:certificate/predecessor";
    const syncRecords = [{ certificateId: "composite-certificate-id", externalIdentifier: predecessorArn }];
    const skippedRenewal = { id: "composite-certificate-id", renewedFromCertificateId: "skipped-renewal-id" };
    const earlierSkippedRenewal = {
      id: "skipped-renewal-id",
      status: "active",
      keyAlgorithm: "MLDSA44-ECDSA-P256-SHA256",
      renewedFromCertificateId: "installed-id"
    };
    const runWithInstalled = async (installed: object) => {
      providerSyncCertificates.mockReset();
      return syncCertificates(PkiSync.AwsCertificateManager, ["composite", "classical"], syncOptions, syncRecords, {
        "composite-certificate-id": skippedRenewal,
        "skipped-renewal-id": earlierSkippedRenewal,
        "installed-id": { id: "installed-id", keyAlgorithm: "RSA_2048", ...installed }
      });
    };

    const activeRun = await runWithInstalled({
      status: "active",
      deletedAt: null,
      renewedFromCertificateId: "older-id"
    });
    expect(activeRun.retainedDestinationIdentifiers).toEqual(new Set([predecessorArn]));
    expect(activeRun.retainedCertificateIds).toEqual(
      new Set(["composite-certificate-id", "skipped-renewal-id", "installed-id"])
    );
    expect(activeRun.unretainedSkippedCertificateIds).toBeUndefined();

    const expiredRun = await runWithInstalled({
      status: "active",
      deletedAt: null,
      notAfter: new Date(Date.now() - 1000)
    });
    expect(expiredRun.retainedDestinationIdentifiers).toBeUndefined();
    expect(expiredRun.unretainedSkippedCertificateIds).toEqual(new Set(["composite-certificate-id"]));

    const revokedRun = await runWithInstalled({ status: "revoked", deletedAt: null });
    expect(revokedRun.retainedDestinationIdentifiers).toBeUndefined();
    expect(revokedRun.unretainedSkippedCertificateIds).toEqual(new Set(["composite-certificate-id"]));

    const deletedRun = await runWithInstalled({ status: "active", deletedAt: new Date() });
    expect(deletedRun.retainedDestinationIdentifiers).toBeUndefined();
    expect(deletedRun.unretainedSkippedCertificateIds).toEqual(new Set(["composite-certificate-id"]));

    providerSyncCertificates.mockReset();
    const revokedSkippedRun = await syncCertificates(
      PkiSync.AwsCertificateManager,
      ["composite", "classical"],
      syncOptions,
      syncRecords,
      {
        "composite-certificate-id": skippedRenewal,
        "skipped-renewal-id": { ...earlierSkippedRenewal, status: "revoked" },
        "installed-id": { id: "installed-id", keyAlgorithm: "RSA_2048", status: "active", deletedAt: null }
      }
    );
    expect(revokedSkippedRun.retainedDestinationIdentifiers).toEqual(new Set([predecessorArn]));
  });

  test("a skipped composite certificate that delivered its own files keeps them even after its predecessor is deleted", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    const syncOptions = {
      canRemoveCertificates: true,
      certificateNameSchema: "Infisical-{{certificateId}}",
      exportFormat: PkiSyncExportFormat.Pkcs12
    };

    const skippedRun = await syncCertificates(
      PkiSync.LinuxServer,
      ["composite", "classical"],
      syncOptions,
      [
        {
          certificateId: "composite-certificate-id",
          externalIdentifier: "/etc/ssl/composite.pem",
          syncMetadata: { files: ["/etc/ssl/composite.pem", "/etc/ssl/composite.key"] }
        }
      ],
      {
        "composite-certificate-id": { id: "composite-certificate-id", renewedFromCertificateId: "deleted-rsa-id" },
        "deleted-rsa-id": { id: "deleted-rsa-id", keyAlgorithm: "RSA_2048", status: "active", deletedAt: new Date() }
      }
    );
    expect(skippedRun.retainedDestinationIdentifiers).toEqual(
      new Set(["/etc/ssl/composite.pem", "/etc/ssl/composite.key"])
    );
    expect(skippedRun.unretainedSkippedCertificateIds).toBeUndefined();
  });

  test("a renewal chain longer than the hop limit keeps every certificate holding the entry retained", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    const slot = "cluster-1";
    const compositeIds = Array.from({ length: 12 }, (_, index) => `composite-${index}`);
    const certificatesById: Record<string, object> = {
      "composite-certificate-id": { id: "composite-certificate-id", renewedFromCertificateId: compositeIds[0] }
    };
    compositeIds.forEach((id, index) => {
      certificatesById[id] = {
        id,
        status: "active",
        keyAlgorithm: "MLDSA44-ECDSA-P256-SHA256",
        renewedFromCertificateId: compositeIds[index + 1] ?? "installed-classical-id"
      };
    });
    const { retainedDestinationIdentifiers, retainedCertificateIds } = await syncCertificates(
      PkiSync.AwsCertificateManager,
      ["composite", "classical"],
      {},
      [
        { certificateId: "composite-certificate-id", externalIdentifier: slot },
        { certificateId: "installed-classical-id", externalIdentifier: slot }
      ],
      certificatesById
    );

    expect(retainedDestinationIdentifiers).toEqual(new Set([slot]));
    expect(retainedCertificateIds?.has("installed-classical-id")).toBe(true);
  });

  test("keeps the entry while a classical renewal that was never delivered sits between the skipped renewal and the installed certificate", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    const syncOptions = { canRemoveCertificates: true, certificateNameSchema: "Infisical-{{certificateId}}" };
    const installedArn = "arn:aws:acm:us-east-1:111111111111:certificate/installed";
    const runWithInstalled = async (installed: object) => {
      providerSyncCertificates.mockReset();
      return syncCertificates(
        PkiSync.AwsCertificateManager,
        ["composite", "classical"],
        syncOptions,
        [
          { certificateId: "composite-certificate-id", externalIdentifier: installedArn },
          { certificateId: "undelivered-id", externalIdentifier: installedArn, syncStatus: "pending" },
          { certificateId: "installed-id", externalIdentifier: installedArn, syncStatus: "succeeded" }
        ],
        {
          "composite-certificate-id": { id: "composite-certificate-id", renewedFromCertificateId: "undelivered-id" },
          "undelivered-id": {
            id: "undelivered-id",
            status: "active",
            keyAlgorithm: "RSA_2048",
            notAfter: new Date(Date.now() - 1000),
            renewedFromCertificateId: "installed-id"
          },
          "installed-id": {
            id: "installed-id",
            keyAlgorithm: "RSA_2048",
            status: "active",
            deletedAt: null,
            ...installed
          }
        }
      );
    };

    const activeInstalled = await runWithInstalled({});
    expect(activeInstalled.retainedDestinationIdentifiers).toEqual(new Set([installedArn]));
    expect(activeInstalled.retainedCertificateIds).toEqual(
      new Set(["composite-certificate-id", "undelivered-id", "installed-id"])
    );

    const expiredInstalled = await runWithInstalled({ notAfter: new Date(Date.now() - 1000) });
    expect(expiredInstalled.retainedDestinationIdentifiers).toBeUndefined();
    expect(expiredInstalled.unretainedSkippedCertificateIds).toEqual(new Set(["composite-certificate-id"]));
  });

  test("a skipped renewal stops protecting files a revoked composite predecessor delivered as PEM", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    const syncOptions = {
      canRemoveCertificates: true,
      certificateNameSchema: "Infisical-{{certificateId}}",
      exportFormat: PkiSyncExportFormat.Pkcs12
    };
    const syncRecords = [{ certificateId: "composite-certificate-id", externalIdentifier: "/etc/ssl/composite.pem" }];
    const runWithDeliveredComposite = (delivered: { status: string; deletedAt: Date | null }) => {
      providerSyncCertificates.mockReset();
      return syncCertificates(PkiSync.LinuxServer, ["composite", "classical"], syncOptions, syncRecords, {
        "composite-certificate-id": { id: "composite-certificate-id", renewedFromCertificateId: "delivered-pem-id" },
        "delivered-pem-id": { id: "delivered-pem-id", keyAlgorithm: "MLDSA44-ECDSA-P256-SHA256", ...delivered }
      });
    };

    const activeRun = await runWithDeliveredComposite({ status: "active", deletedAt: null });
    expect(activeRun.retainedDestinationIdentifiers).toEqual(new Set(["/etc/ssl/composite.pem"]));
    expect(activeRun.unretainedSkippedCertificateIds).toBeUndefined();

    const revokedRun = await runWithDeliveredComposite({ status: "revoked", deletedAt: null });
    expect(revokedRun.retainedDestinationIdentifiers).toBeUndefined();
    expect(revokedRun.unretainedSkippedCertificateIds).toEqual(new Set(["composite-certificate-id"]));
  });

  test("a skipped renewal keeps protecting its entry when the walk stops before reaching the delivered certificate", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    const syncOptions = { canRemoveCertificates: true, certificateNameSchema: "Infisical-{{certificateId}}" };
    const deliveredArn = "arn:aws:acm:us-east-1:111111111111:certificate/delivered-rsa";
    const compositeRenewals = Object.fromEntries(
      Array.from({ length: 11 }, (_, index) => [
        `composite-renewal-${index}`,
        {
          id: `composite-renewal-${index}`,
          keyAlgorithm: "MLDSA44-ECDSA-P256-SHA256",
          status: "active",
          deletedAt: index === 0 ? new Date() : null,
          renewedFromCertificateId: index === 10 ? "delivered-rsa-id" : `composite-renewal-${index + 1}`
        }
      ])
    );

    const run = await syncCertificates(
      PkiSync.AwsCertificateManager,
      ["composite", "classical"],
      syncOptions,
      [{ certificateId: "composite-certificate-id", externalIdentifier: deliveredArn }],
      {
        "composite-certificate-id": { id: "composite-certificate-id", renewedFromCertificateId: "composite-renewal-0" },
        ...compositeRenewals,
        "delivered-rsa-id": { id: "delivered-rsa-id", keyAlgorithm: "RSA_2048", status: "active", deletedAt: null }
      }
    );

    expect(run.retainedDestinationIdentifiers).toEqual(new Set([deliveredArn]));
    expect(run.unretainedSkippedCertificateIds).toBeUndefined();
  });

  test("a keystore export that skipped a composite certificate never delivered keeps removing certificates", async ({
    skip
  }) => {
    if (!isPqcOpensslAvailable) skip();
    const syncOptions = {
      canRemoveCertificates: true,
      certificateNameSchema: "Infisical-{{certificateId}}",
      exportFormat: PkiSyncExportFormat.Pkcs12
    };

    const skippedRun = await syncCertificates(PkiSync.LinuxServer, ["composite", "classical"], syncOptions, [
      { certificateId: "composite-certificate-id", externalIdentifier: null, syncMetadata: null }
    ]);
    expect(skippedRun.sentSyncOptions).toEqual(syncOptions);
    expect(skippedRun.retainedDestinationIdentifiers).toBeUndefined();
  });
});

describe("assertPkiSyncLinkedCertificatesFitCaps (saving a sync's settings)", () => {
  const PRIMARY = { primary: true };
  const iisSync = {
    id: "sync",
    destination: PkiSync.WindowsCertificateStore,
    syncOptions: {
      certificateNameSchema: "{{certificateId}}",
      iisBindings: [{ siteName: "shop", ipAddress: "*", port: 443, hostname: "", sni: false }]
    },
    destinationConfig: {}
  };
  const deps = (linked: string[], live: string[]) => {
    const reads: unknown[] = [];
    return {
      reads,
      certificateSyncDAL: {
        findCertificateIdsByPkiSyncId: async (_id: string, tx?: unknown) => {
          reads.push(tx);
          return linked;
        }
      },
      certificateDAL: {
        primaryNode: () => PRIMARY,
        findActiveCertificatesByIds: async (ids: string[], tx?: unknown) => {
          reads.push(tx);
          return ids.filter((id) => live.includes(id)).map((id) => ({ id }));
        }
      }
    } as unknown as Parameters<typeof assertPkiSyncLinkedCertificatesFitCaps>[1] & { reads: unknown[] };
  };

  test("a renewed, revoked or expired certificate still linked doesn't count against the cap", async () => {
    const d = deps(["live", "renewed"], ["live"]);
    await expect(assertPkiSyncLinkedCertificatesFitCaps(iisSync, d)).resolves.toBeUndefined();
    expect(d.reads).toEqual([PRIMARY, PRIMARY]);
  });

  test("two live certificates still exceed an IIS sync's cap of one with bindings", async () => {
    await expect(assertPkiSyncLinkedCertificatesFitCaps(iisSync, deps(["a", "b"], ["a", "b"]))).rejects.toThrow(
      "holds exactly one certificate"
    );
  });
});
