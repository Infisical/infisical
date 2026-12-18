import nodeCrypto from "node:crypto";

import * as x509 from "@peculiar/x509";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { WinRMClient } from "@app/domains/platform/app-connections/ce/module";
import { generatePkcs12FromCertificate } from "@app/services/certificate/certificate-fns";

import { PkiSyncStatus } from "../pki-sync-enums";
import { applyPkiSyncCertificateDiff } from "../pki-sync-filter-reconcile-fns";
import { TCertificateMap, TPkiSyncWithCredentials } from "../pki-sync-types";
import { WINDOWS_RUN_COMMAND_MAX_CHARS } from "./windows-certificate-store-pki-sync-constants";
import { windowsCertificateStorePkiSyncFactory } from "./windows-certificate-store-pki-sync-fns";
import { WindowsCertificateStorePkiSyncOptionsSchema } from "./windows-certificate-store-pki-sync-schemas";
import { STORE_SYNC_RESULT_MARKER } from "./windows-certificate-store-pki-sync-script";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
const executeWinRM = vi.fn<(operation: unknown) => Promise<unknown>>();

beforeEach(() => {
  vi.spyOn(WinRMClient.prototype, "execute").mockImplementation((operation) => executeWinRM(operation) as never);
});
vi.mock("../pki-sync-winrm-target-fns", () => ({
  buildWinRMTarget: vi.fn(async () => ({ credentials: { host: "web-01" }, gatewayId: "gateway" }))
}));
vi.mock("@app/services/certificate/certificate-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/services/certificate/certificate-fns")>()),
  generatePkcs12FromCertificate: vi.fn(async () => Buffer.from("pfx"))
}));

const PRIMARY = { primary: true };
const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };

type TIssued = { cert: string; privateKey: string; thumbprint: string };

const issue = async (commonName: string): Promise<TIssued> => {
  const keys = await globalThis.crypto.subtle.generateKey(
    { ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ["sign", "verify"]
  );
  const certificate = await x509.X509CertificateGenerator.createSelfSigned({
    serialNumber: nodeCrypto.randomBytes(8).toString("hex"),
    name: `CN=${commonName}`,
    notBefore: new Date(),
    notAfter: new Date(Date.now() + 24 * 60 * 60 * 1000),
    signingAlgorithm: RSA,
    keys
  });
  const privateKey = nodeCrypto
    .createPrivateKey({
      key: Buffer.from(await globalThis.crypto.subtle.exportKey("pkcs8", keys.privateKey)),
      format: "der",
      type: "pkcs8"
    })
    .export({ format: "pem", type: "pkcs8" })
    .toString();
  return {
    cert: certificate.toString("pem"),
    privateKey,
    thumbprint: nodeCrypto.createHash("sha1").update(Buffer.from(certificate.rawData)).digest("hex").toUpperCase()
  };
};

type TRow = { id: string; certificateId: string; externalIdentifier?: string | null };
type TScriptInput = {
  pfx?: { key: string; data: string; mac: string };
  keyName?: string;
  thumbprint?: string;
  accounts?: string[];
  retire?: { thumbprint: string }[];
  bindings?: unknown[];
  server?: string;
  check?: boolean;
};

// The public key a server's key command reports.
const SERVER_KEY = (() => {
  const jwk = nodeCrypto.generateKeyPairSync("rsa", { modulusLength: 3072 }).publicKey.export({ format: "jwk" });
  return {
    build: 26100,
    modulus: Buffer.from(jwk.n as string, "base64url").toString("base64"),
    exponent: Buffer.from(jwk.e as string, "base64url").toString("base64")
  };
})();

const shop = { siteName: "shop", ipAddress: "*", port: 443, hostname: "", sni: false };
const IIS = "{4dc3e181-e14b-4a21-b022-59fc669b0914}";
const servedBy = (entry: string) => ({ stillBound: [{ index: 0, entry, appId: IIS }] });

const harness = ({
  bindings,
  rows,
  record,
  renewed = [],
  removeResult = {},
  installResult = {},
  installExit,
  accounts = [],
  otherSyncs = [],
  active = [],
  keys = {},
  canRemoveCertificates = false,
  postSyncCommand,
  postSyncExit = 0,
  holders = [],
  keyResult = {}
}: {
  bindings: (typeof shop)[];
  rows: TRow[];
  record: { imported: unknown[]; bindings?: unknown[]; server?: string } | null;
  renewed?: string[];
  removeResult?: Record<string, unknown> | ((input: TScriptInput, script: string) => Record<string, unknown>);
  installResult?: Record<string, unknown> | ((input: TScriptInput) => Record<string, unknown>);
  // An install script that exits with an error, and what it printed before it did.
  installExit?: { stderr: string; report?: Record<string, unknown> };
  accounts?: string[];
  // Other Windows Server Certificate Store syncs in the organization, on any connection.
  otherSyncs?: Array<{
    id: string;
    name: string;
    destinationConfig: unknown;
    syncOptions: unknown;
    connectionId?: string;
    connection: {
      app: string;
      orgId: string;
      gatewayId?: string;
      gatewayPoolId?: string;
      encryptedCredentials?: Buffer;
    };
  }>;
  // Certificates that are active and not renewed, each with the private key Infisical holds for it, if any.
  active?: string[];
  keys?: Record<string, string>;
  canRemoveCertificates?: boolean;
  postSyncCommand?: string;
  postSyncExit?: number;
  // Other Windows Server Certificate Store syncs in the organization that link or record one of the certificates being deleted.
  holders?: Array<Record<string, unknown>>;
  // What the key command reports besides the key: the server's identity, and whether the store held the copy before
  // (by default it didn't).
  keyResult?: Record<string, unknown>;
}) => {
  const syncRow: Record<string, unknown> = { id: "sync", destinationState: record };
  let rowLock: Promise<unknown> = Promise.resolve();
  const scripts: TScriptInput[] = [];
  // Every command sent, in order: the sync's own scripts and the post-sync command.
  const commands: string[] = [];
  const keyRequests: string[] = [];
  const keyInputs: TScriptInput[] = [];

  vi.mocked(executeWinRM).mockImplementation(async (operation) => {
    const { command } = (operation as unknown as { params: { command: string } }).params;
    commands.push(command);
    if (!command.includes("$In = ConvertFrom-Json")) {
      return {
        exitCode: postSyncExit,
        stderr: postSyncExit ? "The service did not restart." : "",
        stdout: ""
      } as never;
    }
    const literal = /ConvertFrom-Json '((?:[^']|'')*)'/.exec(command);
    const input = JSON.parse((literal?.[1] ?? "{}").split("''").join("'")) as TScriptInput;
    if (!input.pfx && input.keyName) {
      keyRequests.push(input.keyName);
      keyInputs.push(input);
      return {
        exitCode: 0,
        stderr: "",
        stdout: `${STORE_SYNC_RESULT_MARKER}${JSON.stringify({ ...SERVER_KEY, present: false, ...keyResult })}`
      } as never;
    }
    scripts.push(input);
    if (input.pfx && installExit) {
      const report = installExit.report ? `${STORE_SYNC_RESULT_MARKER}${JSON.stringify(installExit.report)}` : "";
      return { exitCode: 1, stderr: installExit.stderr, stdout: report } as never;
    }
    const result = input.pfx
      ? {
          imported: true,
          deleted: [],
          stillBound: [],
          undeletable: [],
          ...(typeof installResult === "function" ? installResult(input) : installResult)
        }
      : {
          deleted: [],
          stillBound: [],
          undeletable: [],
          ...(typeof removeResult === "function" ? removeResult(input, command) : removeResult)
        };
    return { exitCode: 0, stderr: "", stdout: `${STORE_SYNC_RESULT_MARKER}${JSON.stringify(result)}` } as never;
  });

  const certificateSyncDAL = {
    primaryNode: () => PRIMARY,
    findByPkiSyncId: vi.fn(async () => rows),
    findByPkiSyncAndCertificate: vi.fn(async (_syncId: string, certificateId: string) =>
      rows.find((row) => row.certificateId === certificateId)
    ),
    updateById: vi.fn(async () => undefined),
    addCertificates: vi.fn(async () => []),
    removeCertificates: vi.fn(async () => undefined)
  };
  const certificateDAL = {
    primaryNode: () => PRIMARY,
    findActiveCertificatesByIds: vi.fn(async (ids: string[]) =>
      ids.filter((id) => active.includes(id)).map((id) => ({ id, projectId: "project" }))
    ),
    find: vi.fn(async () => renewed.map((id) => ({ id, renewedByCertificateId: "replacement" })))
  };
  const pkiSyncDAL = {
    primaryNode: () => PRIMARY,
    findByDestinationAndOrgId: vi.fn(async () => [
      {
        id: "sync",
        name: "this",
        destinationConfig: {},
        syncOptions: { iisBindings: bindings },
        connection: { app: "winrm", orgId: "org", encryptedCredentials: Buffer.from('{"host":"web-01"}') }
      },
      ...otherSyncs
    ]),
    findById: vi.fn(async () => syncRow),
    findWindowsCertificateStoreSyncsHoldingCertificates: vi.fn(async () => holders),
    updateById: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      Object.assign(syncRow, patch);
      if (typeof patch.destinationState === "string") syncRow.destinationState = JSON.parse(patch.destinationState);
    }),
    // SELECT ... FOR UPDATE: a second save waits for the first to commit, then reads what it wrote.
    updateDestinationState: vi.fn((_id: string, update: (stored: unknown) => unknown) => {
      const save = rowLock.then(async () => {
        const stored = syncRow.destinationState;
        await Promise.resolve();
        const next = update(stored);
        syncRow.destinationState = JSON.parse(JSON.stringify(next));
        return next;
      });
      rowLock = save.catch(() => undefined);
      return save;
    })
  };

  // Connection credentials and private keys are stored as plain text in these tests.
  const kmsDataKeyService = {
    createCipherPairWithDataKey: vi.fn(async () => ({
      decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
    })),
    getProjectCertificateKmsKeyId: vi.fn(async () => "kms")
  };
  const connectionAccessService = {
    revealStored: vi.fn(async ({ encryptedCredentials }: { encryptedCredentials: Buffer }) => ({
      credentials: JSON.parse(encryptedCredentials.toString()) as Record<string, unknown>
    }))
  };
  const factory = windowsCertificateStorePkiSyncFactory({
    certificateSyncDAL,
    certificateDAL,
    pkiSyncDAL,
    gatewayConnectionService: {},
    gatewayReadService: { getGatewayById: vi.fn(async () => ({ name: "gateway" })) },
    keyStore: {},
    kmsDataKeyService,
    connectionAccessService,
    certificateSecretDAL: {
      findOne: vi.fn(async ({ certId }: { certId: string }) => {
        if (certId === "unreadable") throw new Error("KMS unavailable");
        return keys[certId] ? { encryptedPrivateKey: Buffer.from(keys[certId]) } : undefined;
      })
    },
    kmsKeyService: {
      decryptWithKmsKey: vi.fn(
        async () =>
          async ({ cipherTextBlob }: { cipherTextBlob: Buffer }) =>
            cipherTextBlob
      )
    }
  } as unknown as Parameters<typeof windowsCertificateStorePkiSyncFactory>[0]);

  const pkiSync = {
    id: "sync",
    connectionId: "connection",
    connection: { app: "winrm", orgId: "org", credentials: { host: "web-01" } },
    destinationConfig: { store: "My" },
    syncOptions: {
      iisBindings: bindings,
      canRemoveCertificates,
      privateKeyAccess: accounts.map((identity) => ({ identity })),
      ...(postSyncCommand ? { postSyncCommand } : {})
    }
  } as unknown as TPkiSyncWithCredentials;

  const savedRecord = () =>
    syncRow.destinationState as {
      imported: { thumbprint: string }[];
      server?: string;
    };
  return {
    factory,
    pkiSync,
    scripts,
    commands,
    keyRequests,
    keyInputs,
    certificateSyncDAL,
    certificateDAL,
    pkiSyncDAL,
    savedRecord,
    connectionAccessService
  };
};

const asMap = (entries: Record<string, { issued: TIssued; certificateId: string }>): TCertificateMap =>
  Object.fromEntries(
    Object.entries(entries).map(([name, { issued, certificateId }]) => [
      name,
      { cert: issued.cert, privateKey: issued.privateKey, certificateId, commonName: name }
    ])
  ) as unknown as TCertificateMap;

describe("Windows Server Certificate Store sync run", () => {
  let oldCert: TIssued;
  let newCert: TIssued;

  beforeAll(async () => {
    [oldCert, newCert] = await Promise.all([issue("shop.example.com"), issue("shop.example.com")]);
  });

  beforeEach(() => {
    vi.mocked(executeWinRM).mockReset();
  });

  test("installs a first certificate and records it, reading what it decides from on the primary", async () => {
    const run = harness({
      bindings: [shop],
      rows: [{ id: "row-1", certificateId: "c1" }],
      record: { imported: [] }
    });
    const result = await run.factory.syncCertificates(
      run.pkiSync,
      asMap({ shop: { issued: oldCert, certificateId: "c1" } })
    );

    expect(result.uploaded).toBe(1);
    expect(run.savedRecord().imported.map((entry) => entry.thumbprint)).toEqual([oldCert.thumbprint]);
    expect(run.certificateSyncDAL.findByPkiSyncId).toHaveBeenCalledWith("sync", PRIMARY);
    expect(run.certificateSyncDAL.findByPkiSyncAndCertificate).toHaveBeenCalledWith("sync", "c1", PRIMARY);
    expect(run.certificateSyncDAL.removeCertificates).not.toHaveBeenCalled();
  });

  test("a renewed certificate's copy stays recorded while a binding still holds it", async () => {
    const run = harness({
      bindings: [shop],
      rows: [
        { id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint },
        { id: "row-2", certificateId: "c2", externalIdentifier: oldCert.thumbprint }
      ],
      record: { imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] },
      renewed: ["c1"],
      canRemoveCertificates: true,
      removeResult: servedBy("ipport=0.0.0.0:443")
    });
    const result = await run.factory.syncCertificates(
      run.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c2" } })
    );

    expect(run.certificateSyncDAL.removeCertificates).not.toHaveBeenCalled();
    expect(
      run
        .savedRecord()
        .imported.map((entry) => entry.thumbprint)
        .sort()
    ).toEqual([oldCert.thumbprint, newCert.thumbprint].sort());
    expect(result.failedRemovals).toBeUndefined();
    expect(result.details?.failedRemovals).toHaveLength(1);
    expect(result.partialFailureMessage).toContain("The sync could not finish cleaning up the server. ");
    expect(result.removed).toBeUndefined();
    expect(run.certificateDAL.findActiveCertificatesByIds).toHaveBeenCalledWith(["c1"], PRIMARY);
  });

  test("removing the certificate the sync's own bindings serve is refused before anything changes", async () => {
    const rows = [{ id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint }];
    const record = { imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] };

    const removal = harness({ bindings: [shop], rows, record });
    await expect(
      removal.factory.removeCertificates(removal.pkiSync, ["shop"], {
        certificateMap: asMap({ shop: { issued: oldCert, certificateId: "c1" } })
      })
    ).rejects.toThrow(
      "The sync's IIS bindings serve this certificate (https *:443 on site 'shop'), and no other linked certificate is an active, unrenewed RSA certificate"
    );
    expect(removal.certificateSyncDAL.removeCertificates).not.toHaveBeenCalled();
    expect(removal.pkiSyncDAL.updateDestinationState).not.toHaveBeenCalled();
    expect(executeWinRM).not.toHaveBeenCalled();
  });

  test("removing the certificate the bindings serve is refused while the only other linked one was renewed", async () => {
    // c1 was renewed to c2, and Windows refused to delete c1's copy, so c1 is still linked.
    const rows = [
      { id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint },
      { id: "row-2", certificateId: "c2", externalIdentifier: newCert.thumbprint }
    ];
    const record = {
      imported: [
        { thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" },
        { thumbprint: newCert.thumbprint, store: "My", certificateId: "c2" }
      ]
    };

    const removal = harness({ bindings: [shop], rows, record, active: ["c2"], keys: { c2: newCert.privateKey } });
    await expect(
      removal.factory.removeCertificates(removal.pkiSync, ["shop"], {
        certificateMap: asMap({ shop: { issued: newCert, certificateId: "c2" } })
      })
    ).rejects.toThrow(
      "The sync's IIS bindings serve this certificate (https *:443 on site 'shop'), and no other linked certificate is an active, unrenewed RSA certificate"
    );
    expect(removal.certificateSyncDAL.removeCertificates).not.toHaveBeenCalled();
    expect(executeWinRM).not.toHaveBeenCalled();
  });

  test("removing the certificate the bindings serve is refused while the only other linked one can't be imported", async () => {
    const record = { imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] };

    // The other one is active but Infisical holds no private key for it, as for a certificate issued from an external
    // CSR, or its key can't be read.
    for (const other of ["c2", "unreadable"]) {
      const rows = [
        { id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint },
        { id: "row-2", certificateId: other }
      ];
      const removal = harness({ bindings: [shop], rows, record, active: ["c1", other] });
      // eslint-disable-next-line no-await-in-loop
      await expect(
        removal.factory.removeCertificates(removal.pkiSync, ["shop"], {
          certificateMap: asMap({ shop: { issued: oldCert, certificateId: "c1" } })
        })
      ).rejects.toThrow(
        "The sync's IIS bindings serve this certificate (https *:443 on site 'shop'), and no other linked certificate is an active, unrenewed RSA certificate"
      );
      expect(removal.certificateSyncDAL.removeCertificates).not.toHaveBeenCalled();
    }
  });

  test("removing a linked certificate that never reached the server goes ahead on a sync with bindings", async () => {
    const rows = [{ id: "row-1", certificateId: "c1" }];
    const removal = harness({ bindings: [shop], rows, record: { imported: [] } });
    await removal.factory.removeCertificates(removal.pkiSync, ["shop"], {
      certificateMap: asMap({ shop: { issued: oldCert, certificateId: "c1" } })
    });
    expect(removal.certificateSyncDAL.removeCertificates).toHaveBeenCalledWith("sync", ["c1"]);
  });

  test("removing a certificate while another linked certificate replaces it on the bindings goes ahead", async () => {
    const rows = [
      { id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint },
      { id: "row-2", certificateId: "c2" }
    ];
    const record = { imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] };

    const removal = harness({
      bindings: [shop],
      rows,
      record,
      removeResult: { deleted: [0] },
      active: ["c1", "c2"],
      keys: { c2: newCert.privateKey }
    });
    await removal.factory.removeCertificates(removal.pkiSync, ["shop"], {
      certificateMap: asMap({ shop: { issued: oldCert, certificateId: "c1" } })
    });
    expect(removal.certificateSyncDAL.removeCertificates).toHaveBeenCalledWith("sync", ["c1"]);
  });

  describe("removing a certificate an SSL entry the sync doesn't list still serves", () => {
    const linked = () => [{ id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint }];
    const recordOf = () => ({ imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] });
    const served = (entry: string, uses: string[]) => ({ stillBound: [{ index: 0, entry, appId: IIS, uses }] });
    const remove = (run: ReturnType<typeof harness>) =>
      run.factory.removeCertificates(run.pkiSync, ["shop"], {
        certificateMap: asMap({ shop: { issued: oldCert, certificateId: "c1" } })
      });
    const expectNothingChanged = (run: ReturnType<typeof harness>, record: unknown) => {
      expect(run.certificateSyncDAL.removeCertificates).not.toHaveBeenCalled();
      expect(run.pkiSyncDAL.updateDestinationState).not.toHaveBeenCalled();
      expect(run.savedRecord()).toEqual(record);
      expect(run.scripts.every((input) => input.check === true)).toBe(true);
    };

    test("is refused before anything is unlinked when the binding was taken out of the sync's settings first", async () => {
      const record = recordOf();
      const removal = harness({
        bindings: [],
        rows: linked(),
        record,
        removeResult: served("ipport=0.0.0.0:443", ["https *:443 on site 'shop'"])
      });
      await expect(remove(removal)).rejects.toThrow(
        `Nothing was removed or unlinked, because the SSL certificate entry for 0.0.0.0:443, which IIS set, still serves certificate ${oldCert.thumbprint}, for IIS binding https *:443 on site 'shop'. The sync changes only the SSL certificate entries of the IIS bindings in its settings, so it could never delete the certificate. Point that entry at another certificate on the server, then try again.`
      );
      expectNothingChanged(removal, record);
      expect(removal.scripts).toHaveLength(1);
    });

    test("is refused before anything is unlinked on a store-only sync whose copy an admin bound in IIS", async () => {
      const record = recordOf();
      const removal = harness({
        bindings: [],
        rows: linked(),
        record,
        removeResult: served("hostnameport=intranet.example.com:443", [
          "https *:443 (intranet.example.com) on site 'intranet'"
        ])
      });
      await expect(remove(removal)).rejects.toThrow(
        "for IIS binding https *:443 (intranet.example.com) on site 'intranet'"
      );
      expectNothingChanged(removal, record);
    });

    test("is refused when a replacement is linked but an entry outside the listed bindings also serves it", async () => {
      const record = recordOf();
      const removal = harness({
        bindings: [shop],
        rows: [
          { id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint },
          { id: "row-2", certificateId: "c2" }
        ],
        record,
        active: ["c1", "c2"],
        keys: { c2: newCert.privateKey },
        removeResult: {
          stillBound: [
            { index: 0, entry: "ipport=0.0.0.0:443", appId: IIS, uses: ["https *:443 on site 'shop'"] },
            { index: 0, entry: "ipport=0.0.0.0:8443", appId: IIS, uses: ["https *:8443 on site 'intranet'"] }
          ]
        }
      });
      await expect(remove(removal)).rejects.toThrow(
        `because the SSL certificate entry for 0.0.0.0:8443, which IIS set, still serves certificate ${oldCert.thumbprint}, for IIS binding https *:8443 on site 'intranet'.`
      );
      expectNothingChanged(removal, record);
    });

    test("is refused with nothing changed when the server can't be read", async () => {
      const record = recordOf();
      const removal = harness({
        bindings: [],
        rows: linked(),
        record
      });
      vi.mocked(executeWinRM).mockRejectedValueOnce(new Error("connect ETIMEDOUT"));
      await expect(remove(removal)).rejects.toThrow();
      expectNothingChanged(removal, record);
    });

    test("goes ahead when only a listed binding serves it and a linked replacement will take that binding", async () => {
      const record = recordOf();
      const removal = harness({
        bindings: [shop],
        rows: [
          { id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint },
          { id: "row-2", certificateId: "c2" }
        ],
        record,
        active: ["c1", "c2"],
        keys: { c2: newCert.privateKey },
        removeResult: served("ipport=0.0.0.0:443", ["https *:443 on site 'shop'"])
      });
      await expect(remove(removal)).rejects.toThrow(
        `Certificate ${oldCert.thumbprint} was left in the store because the SSL certificate entry for 0.0.0.0:443, which IIS set, still serves it, for IIS binding https *:443 on site 'shop'. The sync tries again on every run and deletes it once nothing serves it.`
      );
      expect(removal.certificateSyncDAL.removeCertificates).toHaveBeenCalledWith("sync", ["c1"]);
      expect(removal.savedRecord().imported).toEqual(record.imported);
      expect(removal.scripts.map((input) => input.check ?? false)).toEqual([true, false]);
    });
  });

  test("each install first asks the server for a key named for the sync, and seals the .pfx for it", async () => {
    const run = harness({ bindings: [shop], rows: [], record: { imported: [] } });
    await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));

    expect(run.keyRequests).toEqual(["infisical-pki-sync-sync"]);
    const install = run.scripts.find((script) => script.pfx);
    expect(install?.keyName).toBe("infisical-pki-sync-sync");
    expect(Object.keys(install?.pfx ?? {}).sort()).toEqual(["data", "key", "mac"]);
    expect(Buffer.from(install?.pfx?.key ?? "", "base64")).toHaveLength(384);
  });

  describe("settings the save check accepts and the largest certificate the sync sends", () => {
    // 4096-bit RSA intermediate CA certificates with the extensions public and AD CS chains carry.
    let chainPems: Promise<string[]> | undefined;
    const intermediatePems = () => {
      chainPems ??= (async () => {
        const alg = { ...RSA, modulusLength: 4096, publicExponent: new Uint8Array([1, 0, 1]) };
        const keys = await globalThis.crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
        const name = (cn: string) =>
          `C=US, ST=California, L=San Francisco, O=Example Organization Incorporated, OU=Platform Security, CN=${cn}`;
        return Promise.all(
          [1, 2, 3, 4].map(async (i) =>
            (
              await x509.X509CertificateGenerator.create({
                serialNumber: `0a1b2c3d4e5f60718293a4b5c6d7e8f${i}`,
                subject: name(`Example Issuing CA G${i}`),
                issuer: name(`Example Root CA G${i}`),
                notBefore: new Date(),
                notAfter: new Date(Date.now() + 86_400_000),
                signingAlgorithm: alg,
                publicKey: keys.publicKey,
                signingKey: keys.privateKey,
                extensions: [
                  new x509.BasicConstraintsExtension(true, 0, true),
                  new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign, true),
                  await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
                  new x509.AuthorityInfoAccessExtension({
                    ocsp: ["http://ocsp.pki.example-issuer.com"],
                    caIssuers: ["http://cacerts.pki.example-issuer.com/ExampleIssuingCAG2-RSA4096-SHA256.crt"]
                  }),
                  new x509.CRLDistributionPointsExtension([
                    "http://crl3.pki.example-issuer.com/ExampleIssuingCAG2-RSA4096-SHA256.crl",
                    "http://crl4.pki.example-issuer.com/ExampleIssuingCAG2-RSA4096-SHA256.crl"
                  ]),
                  new x509.CertificatePolicyExtension(["2.23.140.1.2.2", "1.3.6.1.4.1.311.21.8.1234567.7654321"])
                ]
              })
            ).toString("pem")
          )
        );
      })();
      return chainPems;
    };
    // .pfx sizes the sync builds: 2048-bit, 3072-bit and 4096-bit RSA keys, and 4096-bit with 50 names.
    const PFX_BYTES = { rsa2048: 2400, rsa3072: 3250, rsa4096: 4750, rsa4096ManyNames: 6100 };

    const sniBinding = (i: number, siteNameLength: number, hostname = `shop${i}.example.com`) => ({
      siteName: `${"s".repeat(Math.max(siteNameLength - String(i).length, 0))}${i}`,
      ipAddress: "*",
      port: 443,
      hostname,
      sni: true
    });
    const savedOptions = (bindings: (typeof shop)[], accounts: string[] = []) =>
      WindowsCertificateStorePkiSyncOptionsSchema.safeParse({
        certificateNameSchema: "{{commonName}}",
        iisBindings: bindings,
        privateKeyAccess: accounts.map((identity) => ({ identity }))
      });
    // The longest site name the save check accepts for these bindings, or 0 when none fits.
    const longestAcceptedSiteName = (count: number, hostname: (i: number) => string, accounts: string[]) => {
      let [low, high] = [0, 256];
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        const bindings = Array.from({ length: count }, (_, i) => sniBinding(i, mid, hostname(i)));
        if (savedOptions(bindings, accounts).success) low = mid;
        else high = mid - 1;
      }
      return low;
    };

    const runWith = async ({
      bindings,
      accounts = [],
      pfxBytes,
      intermediates
    }: {
      bindings: (typeof shop)[];
      accounts?: string[];
      pfxBytes: number;
      intermediates: number;
    }) => {
      const run = harness({ bindings, accounts, rows: [], record: { imported: [] } });
      vi.mocked(generatePkcs12FromCertificate).mockResolvedValue(Buffer.alloc(pfxBytes));
      const chain = (await intermediatePems()).slice(0, intermediates);
      const map = {
        shop: {
          cert: newCert.cert,
          privateKey: newCert.privateKey,
          certificateId: "c1",
          commonName: "shop",
          fullCertificateChain: [newCert.cert, ...chain].join("\n")
        }
      } as unknown as TCertificateMap;
      try {
        const result = await run.factory.syncCertificates(run.pkiSync, map);
        return { run, result };
      } finally {
        vi.mocked(generatePkcs12FromCertificate).mockResolvedValue(Buffer.from("pfx"));
      }
    };

    test("a 4096-bit certificate with two 4096-bit intermediates installs with the most bindings the save check accepts", async () => {
      const siteNameLength = longestAcceptedSiteName(50, (i) => `shop${i}.example.com`, []);
      expect(siteNameLength).toBeGreaterThan(0);
      const bindings = Array.from({ length: 50 }, (_, i) => sniBinding(i, siteNameLength));

      const { run, result } = await runWith({ bindings, pfxBytes: PFX_BYTES.rsa4096, intermediates: 2 });

      expect(result.details?.failedUploads ?? []).toEqual([]);
      expect(run.scripts.filter((script) => script.pfx)).toHaveLength(1);
      run.commands.forEach((command) => expect(command.length).toBeLessThanOrEqual(WINDOWS_RUN_COMMAND_MAX_CHARS));
    }, 60_000);

    test("a certificate larger than the sync sends is refused before the server is reached, even with no bindings", async () => {
      const { result } = await runWith({ bindings: [], pfxBytes: PFX_BYTES.rsa4096, intermediates: 3 });

      expect(executeWinRM).not.toHaveBeenCalled();
      const error = result.details?.failedUploads?.[0].error ?? "";
      expect(error).toMatch(
        /^The certificate and its 3 intermediate CA certificates are too long to send through the Gateway: they take \d+ characters of the command to the server, and the sync leaves room for 12500\. Use a certificate with a smaller key, fewer subject alternative names or fewer intermediate CA certificates\.$/
      );
    }, 60_000);

    test("no settings the save check accepts are too long to send with any certificate the sync accepts", async () => {
      let seed = 413;
      const random = (n: number) => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return seed % n;
      };
      const shapes = Object.values(PFX_BYTES).flatMap((pfxBytes) =>
        [0, 1, 2, 3, 4].map((intermediates) => ({ pfxBytes, intermediates }))
      );
      let installed = 0;
      let refusedCertificate = 0;
      for (let trial = 0; trial < 60; trial += 1) {
        const count = 1 + random(50);
        const hostnameLength = 10 + random(244);
        const hostname = (i: number) =>
          `${i}${".".concat("h".repeat(62)).repeat(4)}`.slice(0, hostnameLength).replace(/\.$/, "");
        const accounts = Array.from({ length: random(3) }, (_, i) => `CORP\\svc-${"a".repeat(random(60))}${i}`);
        const siteNameLength = longestAcceptedSiteName(count, hostname, accounts);
        // eslint-disable-next-line no-continue
        if (siteNameLength === 0) continue;
        const bindings = Array.from({ length: count }, (_, i) => sniBinding(i, siteNameLength, hostname(i)));
        const shape = shapes[random(shapes.length)];

        vi.mocked(executeWinRM).mockReset();
        // eslint-disable-next-line no-await-in-loop
        const { run, result } = await runWith({ bindings, accounts, ...shape });

        run.commands.forEach((command) => expect(command.length).toBeLessThanOrEqual(WINDOWS_RUN_COMMAND_MAX_CHARS));
        const errors = (result.details?.failedUploads ?? []).map((failure) => failure.error);
        errors.forEach((error) => expect(error).toContain("and the sync leaves room for"));
        if (errors.length === 0) installed += 1;
        else refusedCertificate += 1;
      }
      expect(installed).toBeGreaterThan(10);
      expect(refusedCertificate).toBeGreaterThan(0);
    }, 120_000);
  });

  test("an install too large to send asks the server for nothing", async () => {
    const run = harness({ bindings: [shop], rows: [], record: { imported: [] } });
    vi.mocked(generatePkcs12FromCertificate).mockResolvedValueOnce(Buffer.alloc(30000));
    const result = await run.factory.syncCertificates(
      run.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c1" } })
    );

    expect(executeWinRM).not.toHaveBeenCalled();
    expect(result.details?.failedUploads?.[0].error).toContain("too long to send through the Gateway");
  });

  test("a certificate that can never install doesn't hold back deleting the copies other certificates replaced", async () => {
    const ecKey = nodeCrypto
      .generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .privateKey.export({ format: "pem", type: "pkcs8" })
      .toString();
    // An ECDSA certificate, and one Infisical holds no readable key for, fail on every run.
    for (const [privateKey, reason] of [
      [ecKey, "supports RSA certificates only"],
      ["", "holds no private key it can read"]
    ]) {
      const run = harness({
        bindings: [],
        rows: [
          { id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint },
          { id: "row-2", certificateId: "c2", externalIdentifier: oldCert.thumbprint },
          { id: "row-9", certificateId: "c9" }
        ],
        record: { imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] },
        renewed: ["c1"],
        canRemoveCertificates: true,
        removeResult: { deleted: [0] }
      });
      // eslint-disable-next-line no-await-in-loop
      const result = await run.factory.syncCertificates(run.pkiSync, {
        ...asMap({ shop: { issued: newCert, certificateId: "c2" } }),
        other: { cert: newCert.cert, privateKey, certificateId: "c9" }
      } as unknown as TCertificateMap);

      expect(result.details?.failedUploads?.map(({ name }) => name)).toEqual(["other"]);
      expect(result.details?.failedUploads?.[0].error).toContain(reason);
      expect(run.scripts.find((script) => script.retire)?.retire?.map((entry) => entry.thumbprint)).toEqual([
        oldCert.thumbprint
      ]);
      expect(run.savedRecord().imported.map((entry) => entry.thumbprint)).toEqual([newCert.thumbprint]);
      expect(run.certificateSyncDAL.removeCertificates).toHaveBeenCalledWith("sync", ["c1"]);
      expect(result.removed).toBe(1);
    }
  });

  test("a certificate that may install on a later run holds back every delete on this one", async () => {
    const other = await issue("other.example.com");
    const run = harness({
      bindings: [],
      rows: [
        { id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint },
        { id: "row-2", certificateId: "c2", externalIdentifier: oldCert.thumbprint },
        { id: "row-9", certificateId: "c9" }
      ],
      record: { imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] },
      renewed: ["c1"],
      canRemoveCertificates: true,
      removeResult: { deleted: [0] }
    });
    vi.mocked(generatePkcs12FromCertificate).mockRejectedValueOnce(new Error("The .pfx could not be built."));
    const result = await run.factory.syncCertificates(run.pkiSync, {
      ...asMap({ other: { issued: other, certificateId: "c9" } }),
      ...asMap({ shop: { issued: newCert, certificateId: "c2" } })
    });

    expect(result.uploaded).toBe(1);
    expect(result.details?.failedUploads?.map(({ name }) => name)).toEqual(["other"]);
    expect(run.scripts.find((script) => script.retire)).toBeUndefined();
    expect(
      run
        .savedRecord()
        .imported.map((entry) => entry.thumbprint)
        .sort()
    ).toEqual([oldCert.thumbprint, newCert.thumbprint].sort());
    expect(run.certificateSyncDAL.removeCertificates).not.toHaveBeenCalled();
  });

  test("a certificate that can never install keeps the copy it would replace", async () => {
    const ecKey = nodeCrypto
      .generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      .privateKey.export({ format: "pem", type: "pkcs8" })
      .toString();
    const run = harness({
      bindings: [],
      rows: [{ id: "row-9", certificateId: "c9", externalIdentifier: oldCert.thumbprint }],
      record: { imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] },
      renewed: ["c1"],
      canRemoveCertificates: true
    });
    await run.factory.syncCertificates(run.pkiSync, {
      ec: { cert: newCert.cert, privateKey: ecKey, certificateId: "c9" }
    } as unknown as TCertificateMap);

    expect(run.scripts.find((script) => script.retire)).toBeUndefined();
    expect(run.savedRecord().imported.map((entry) => entry.thumbprint)).toEqual([oldCert.thumbprint]);

    // On a sync with bindings, the certificate that can't install was to replace whatever the bindings serve, so every
    // copy the sync recorded is kept.
    const bound = harness({
      bindings: [shop],
      rows: [{ id: "row-9", certificateId: "c9" }],
      record: { imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] },
      canRemoveCertificates: true
    });
    await bound.factory.syncCertificates(bound.pkiSync, {
      ec: { cert: newCert.cert, privateKey: ecKey, certificateId: "c9" }
    } as unknown as TCertificateMap);

    expect(bound.scripts.find((script) => script.retire)).toBeUndefined();
    expect(bound.savedRecord().imported.map((entry) => entry.thumbprint)).toEqual([oldCert.thumbprint]);
  });

  test("a linked certificate the run didn't install keeps the copy it would replace, and the rest are still deleted", async () => {
    const [otherOld, otherNew] = await Promise.all([issue("other.example.com"), issue("other.example.com")]);
    for (const missing of [{}, { renewal: { cert: "", privateKey: "", certificateId: "c2" } }]) {
      const run = harness({
        bindings: [],
        rows: [
          { id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint },
          { id: "row-2", certificateId: "c2", externalIdentifier: oldCert.thumbprint },
          { id: "row-4", certificateId: "c4", externalIdentifier: otherOld.thumbprint },
          { id: "row-5", certificateId: "c5", externalIdentifier: otherOld.thumbprint }
        ],
        record: {
          imported: [
            { thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" },
            { thumbprint: otherOld.thumbprint, store: "My", certificateId: "c4" }
          ]
        },
        renewed: ["c1", "c4"],
        active: ["c2", "c5"],
        canRemoveCertificates: true,
        removeResult: { deleted: [0] }
      });
      // eslint-disable-next-line no-await-in-loop
      const result = await run.factory.syncCertificates(run.pkiSync, {
        ...asMap({ other: { issued: otherNew, certificateId: "c5" } }),
        ...missing
      } as unknown as TCertificateMap);

      expect(result.uploaded).toBe(1);
      expect(run.scripts.find((script) => script.retire)?.retire?.map((entry) => entry.thumbprint)).toEqual([
        otherOld.thumbprint
      ]);
      expect(run.savedRecord().imported.map((entry) => entry.thumbprint)).toContain(oldCert.thumbprint);
      expect(run.certificateSyncDAL.removeCertificates).toHaveBeenCalledWith("sync", ["c4"]);
    }
  });

  test("only a sync that lists one of the same SSL entries has its connection read, once per connection", async () => {
    const onConnection = (id: string, connectionId: string, binding: typeof shop) => ({
      id,
      name: id,
      connectionId,
      destinationConfig: {},
      syncOptions: { iisBindings: [binding] },
      connection: { app: "winrm", orgId: "org", encryptedCredentials: Buffer.from(JSON.stringify({ host: "web-02" })) }
    });
    const run = harness({
      bindings: [shop],
      rows: [{ id: "row-1", certificateId: "c1" }],
      record: { imported: [] },
      otherSyncs: [
        onConnection("same-entry-1", "connection-b", { ...shop, siteName: "blog" }),
        onConnection("same-entry-2", "connection-b", { ...shop, siteName: "wiki" }),
        onConnection("other-port", "connection-c", { ...shop, port: 8443 })
      ]
    });
    await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: oldCert, certificateId: "c1" } }));
    expect(run.connectionAccessService.revealStored).toHaveBeenCalledTimes(1);
  });

  test("a binding another sync on the same server also lists is refused, on any connection, without naming that sync", async () => {
    // Another connection, in another application, that reaches the server named here.
    const otherSync = (host: string) => ({
      id: "other",
      name: "legacy-shop",
      destinationConfig: {},
      syncOptions: { iisBindings: [{ ...shop, siteName: "blog", hostname: "blog.example.com" }] },
      connection: { app: "winrm", orgId: "org", encryptedCredentials: Buffer.from(JSON.stringify({ host })) }
    });
    const clash = harness({
      bindings: [shop],
      rows: [{ id: "row-1", certificateId: "c1" }],
      record: { imported: [] },
      otherSyncs: [otherSync("WEB-01")]
    });
    await expect(
      clash.factory.syncCertificates(clash.pkiSync, asMap({ shop: { issued: oldCert, certificateId: "c1" } }))
    ).rejects.toThrow(
      "Binding https *:443 on site 'shop' uses the same SSL certificate entry as a binding of another sync on this server"
    );
    expect(clash.pkiSyncDAL.findByDestinationAndOrgId).toHaveBeenCalledWith("windows-certificate-store", "org");
    expect(executeWinRM).not.toHaveBeenCalled();

    const elsewhere = harness({
      bindings: [shop],
      rows: [{ id: "row-1", certificateId: "c1" }],
      record: { imported: [] },
      otherSyncs: [otherSync("web-02")]
    });
    const result = await elsewhere.factory.syncCertificates(
      elsewhere.pkiSync,
      asMap({ shop: { issued: oldCert, certificateId: "c1" } })
    );
    expect(result.uploaded).toBe(1);

    // A sync on an LDAP connection names its server itself.
    const ldap = harness({
      bindings: [shop],
      rows: [{ id: "row-1", certificateId: "c1" }],
      record: { imported: [] },
      otherSyncs: [
        { ...otherSync("unused"), destinationConfig: { host: "Web-01" }, connection: { app: "ldap", orgId: "org" } }
      ]
    });
    await expect(
      ldap.factory.syncCertificates(ldap.pkiSync, asMap({ shop: { issued: oldCert, certificateId: "c1" } }))
    ).rejects.toThrow("uses the same SSL certificate entry as a binding of another sync on this server");

    // The same host behind another gateway is another server.
    const otherGateway = harness({
      bindings: [shop],
      rows: [{ id: "row-1", certificateId: "c1" }],
      record: { imported: [] },
      otherSyncs: [
        { ...otherSync("web-01"), connection: { ...otherSync("web-01").connection, gatewayId: "gateway-2" } }
      ]
    });
    const separate = await otherGateway.factory.syncCertificates(
      otherGateway.pkiSync,
      asMap({ shop: { issued: oldCert, certificateId: "c1" } })
    );
    expect(separate.uploaded).toBe(1);

    // The same host through the same gateway, or the same gateway pool, is the same server.
    for (const route of [{ gatewayId: "gateway-1" }, { gatewayPoolId: "pool-1" }]) {
      const sameRoute = harness({
        bindings: [shop],
        rows: [{ id: "row-1", certificateId: "c1" }],
        record: { imported: [] },
        otherSyncs: [{ ...otherSync("web-01"), connection: { ...otherSync("web-01").connection, ...route } }]
      });
      Object.assign((sameRoute.pkiSync as unknown as { connection: object }).connection, route);
      // eslint-disable-next-line no-await-in-loop
      await expect(
        sameRoute.factory.syncCertificates(sameRoute.pkiSync, asMap({ shop: { issued: oldCert, certificateId: "c1" } }))
      ).rejects.toThrow("uses the same SSL certificate entry as a binding of another sync on this server");
    }

    // Two syncs on one LDAP connection name their own servers, so different hosts are different servers.
    const ldapPair = (otherHost: string) => {
      const run = harness({
        bindings: [shop],
        rows: [{ id: "row-1", certificateId: "c1" }],
        record: { imported: [] },
        otherSyncs: [
          {
            ...otherSync("unused"),
            connectionId: "connection",
            destinationConfig: { host: otherHost },
            connection: { app: "ldap", orgId: "org" }
          }
        ]
      });
      Object.assign(run.pkiSync, {
        destinationConfig: { store: "My", host: "web-01" },
        connection: { app: "ldap", orgId: "org", credentials: {} }
      });
      return run;
    };
    const ldapClash = ldapPair("WEB-01");
    await expect(
      ldapClash.factory.syncCertificates(ldapClash.pkiSync, asMap({ shop: { issued: oldCert, certificateId: "c1" } }))
    ).rejects.toThrow("uses the same SSL certificate entry as a binding of another sync on this server");
    const ldapApart = ldapPair("web-02");
    const apart = await ldapApart.factory.syncCertificates(
      ldapApart.pkiSync,
      asMap({ shop: { issued: oldCert, certificateId: "c1" } })
    );
    expect(apart.uploaded).toBe(1);

    // A sync whose server can't be told is never matched against syncs on other servers.
    const noHost = harness({
      bindings: [shop],
      rows: [{ id: "row-1", certificateId: "c1" }],
      record: { imported: [] },
      otherSyncs: [
        { ...otherSync("web-01"), connection: { app: "winrm", orgId: "org", encryptedCredentials: Buffer.from("{}") } }
      ]
    });
    (noHost.pkiSync as unknown as { connection: { credentials: Record<string, unknown> } }).connection.credentials = {};
    const unmatched = await noHost.factory.syncCertificates(
      noHost.pkiSync,
      asMap({ shop: { issued: oldCert, certificateId: "c1" } })
    );
    expect(unmatched.uploaded).toBe(1);

    // A sync on this sync's own connection reaches the same server without reading that connection again.
    const sameConnection = harness({
      bindings: [shop],
      rows: [{ id: "row-1", certificateId: "c1" }],
      record: { imported: [] },
      otherSyncs: [
        {
          ...otherSync("web-01"),
          connectionId: "connection",
          // A gateway read for the other sync that differs from the one this run uses.
          connection: {
            app: "winrm",
            orgId: "org",
            gatewayId: "stale-gateway",
            encryptedCredentials: Buffer.from("not json")
          }
        }
      ]
    });
    await expect(
      sameConnection.factory.syncCertificates(
        sameConnection.pkiSync,
        asMap({ shop: { issued: oldCert, certificateId: "c1" } })
      )
    ).rejects.toThrow("uses the same SSL certificate entry as a binding of another sync on this server");

    // A connection that can't be read is treated as another server, so it never blocks this sync.
    const unreadable = harness({
      bindings: [shop],
      rows: [{ id: "row-1", certificateId: "c1" }],
      record: { imported: [] },
      otherSyncs: [
        {
          ...otherSync("web-01"),
          connection: { app: "winrm", orgId: "org", encryptedCredentials: Buffer.from("not json") }
        }
      ]
    });
    const unblocked = await unreadable.factory.syncCertificates(
      unreadable.pkiSync,
      asMap({ shop: { issued: oldCert, certificateId: "c1" } })
    );
    expect(unblocked.uploaded).toBe(1);
  });
  test("on a different server the record starts again, so nothing from the last server is deleted there", async () => {
    const lastServer = "1f9a0c3e-1111-4c7e-9d7e-2b1f5d0c9a11|web-01";
    const record = {
      server: lastServer,
      imported: [
        { thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" },
        { thumbprint: "A".repeat(40), store: "My", certificateId: "c0" }
      ]
    };
    const run = harness({
      bindings: [shop],
      rows: [{ id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint }],
      record,
      canRemoveCertificates: true,
      keyResult: { server: "77d0c3e2-2222-4f1d-8c3b-5a9e7d1c2b33|web-02", present: false },
      installResult: { server: "77d0c3e2-2222-4f1d-8c3b-5a9e7d1c2b33|web-02", imported: true }
    });
    const result = await run.factory.syncCertificates(
      run.pkiSync,
      asMap({ shop: { issued: oldCert, certificateId: "c1" } })
    );

    const install = run.scripts.find((script) => script.pfx);
    expect(install?.server).toBeUndefined();
    expect(run.scripts.filter((script) => script.retire)).toEqual([]);
    expect(run.savedRecord()).toEqual({
      server: "77d0c3e2-2222-4f1d-8c3b-5a9e7d1c2b33|web-02",
      imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }]
    });
    expect(result.partialFailureMessage).toContain("web-01");
    expect(result.partialFailureMessage).toContain("web-02");

    const next = harness({
      bindings: [shop],
      rows: [{ id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint }],
      record: run.savedRecord(),
      keyResult: { server: "77d0c3e2-2222-4f1d-8c3b-5a9e7d1c2b33|web-02", present: true },
      installResult: { server: "77d0c3e2-2222-4f1d-8c3b-5a9e7d1c2b33|web-02" }
    });
    const again = await next.factory.syncCertificates(
      next.pkiSync,
      asMap({ shop: { issued: oldCert, certificateId: "c1" } })
    );
    expect(again.partialFailureMessage).toBeUndefined();
  });

  test("a copy the store already held is never recorded, so the sync never deletes it", async () => {
    const server = "1f9a0c3e-1111-4c7e-9d7e-2b1f5d0c9a11|web-01";
    const run = harness({
      bindings: [shop],
      rows: [{ id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint }],
      record: null,
      keyResult: { server, present: true },
      installResult: { server, imported: false }
    });
    const result = await run.factory.syncCertificates(
      run.pkiSync,
      asMap({ shop: { issued: oldCert, certificateId: "c1" } })
    );
    expect(result.partialFailureMessage).toBeUndefined();
    expect(run.savedRecord().imported).toEqual([]);
    expect(run.scripts.filter((script) => script.retire)).toEqual([]);

    const renewed = harness({
      bindings: [shop],
      rows: [{ id: "row-2", certificateId: "c2", externalIdentifier: oldCert.thumbprint }],
      record: run.savedRecord(),
      renewed: ["c1"],
      canRemoveCertificates: true,
      installResult: { server, imported: true }
    });
    await renewed.factory.syncCertificates(renewed.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c2" } }));
    expect(renewed.scripts.find((script) => script.retire)?.retire ?? []).toEqual([]);
    expect(renewed.savedRecord().imported.map((entry) => entry.thumbprint)).toEqual([newCert.thumbprint]);
  });

  test("with Remove certificates off, a renewal never deletes the old copy", async () => {
    const run = harness({
      bindings: [],
      rows: [{ id: "row-2", certificateId: "c2", externalIdentifier: oldCert.thumbprint }],
      record: { imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] },
      renewed: ["c1"],
      removeResult: { deleted: [0] }
    });
    await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c2" } }));
    expect(run.scripts.find((script) => script.retire)).toBeUndefined();
    expect(
      run
        .savedRecord()
        .imported.map((entry) => entry.thumbprint)
        .sort()
    ).toEqual([oldCert.thumbprint, newCert.thumbprint].sort());
  });

  test("a run deletes the copy a renewal replaced exactly when unlinking would remove it, whatever the sync saved", async () => {
    const unlinkRemoves = async (syncOptions: Record<string, unknown>) => {
      const queueRemoval = vi.fn(async () => undefined);
      await applyPkiSyncCertificateDiff(
        {
          id: "sync",
          name: "this",
          projectId: "project",
          destination: "windows-certificate-store",
          destinationConfig: {},
          syncOptions,
          isAutoSyncEnabled: true
        },
        { matched: [], toLink: [], toUnlink: [{ id: "c1", commonName: "shop" }] },
        {
          certificateSyncDAL: {
            primaryNode: () => PRIMARY,
            findByPkiSyncId: async () => [{ certificateId: "c1", externalIdentifier: oldCert.thumbprint }],
            transaction: async (write: (tx: unknown) => Promise<unknown>) => write({}),
            addCertificates: vi.fn(),
            removeCertificates: vi.fn()
          },
          pkiSyncQueue: { queuePkiSyncSyncCertificatesById: vi.fn(), queuePkiSyncRemoveCertificatesById: queueRemoval },
          auditLogService: { createAuditLog: vi.fn() },
          pkiApplicationDAL: { findById: vi.fn() }
        } as unknown as Parameters<typeof applyPkiSyncCertificateDiff>[2]
      );
      return queueRemoval.mock.calls.length > 0;
    };
    const runDeletes = async (saved: boolean | undefined) => {
      const run = harness({
        bindings: [],
        rows: [{ id: "row-2", certificateId: "c2", externalIdentifier: oldCert.thumbprint }],
        record: { imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] },
        renewed: ["c1"],
        canRemoveCertificates: saved,
        removeResult: { deleted: [0] }
      });
      const options = run.pkiSync.syncOptions as Record<string, unknown>;
      if (saved === undefined) delete options.canRemoveCertificates;
      await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c2" } }));
      return {
        run: Boolean(run.scripts.find((script) => script.retire)),
        unlink: await unlinkRemoves(options)
      };
    };
    expect(await runDeletes(true)).toEqual({ run: true, unlink: true });
    expect(await runDeletes(false)).toEqual({ run: false, unlink: false });
    expect(await runDeletes(undefined)).toEqual({ run: false, unlink: false });
  });

  test("the post-sync command gets the new thumbprint and runs before an old copy is deleted", async () => {
    const run = harness({
      bindings: [],
      rows: [{ id: "row-2", certificateId: "c2", externalIdentifier: oldCert.thumbprint }],
      record: { imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] },
      renewed: ["c1"],
      canRemoveCertificates: true,
      postSyncCommand: "Set-RdpCertificate {{thumbprint}}",
      removeResult: { deleted: [0] }
    });
    const result = await run.factory.syncCertificates(
      run.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c2" } })
    );
    const postSync = run.commands.findIndex((command) => command.startsWith("Set-RdpCertificate"));
    const remove = run.commands.findIndex((command) => command.includes('"retire":['));
    expect(run.commands[postSync]).toBe(`Set-RdpCertificate '${newCert.thumbprint}'`);
    expect(postSync).toBeGreaterThan(-1);
    expect(remove).toBeGreaterThan(postSync);
    expect(result.postSyncCommand?.status).toBe(PkiSyncStatus.Succeeded);
    expect(run.savedRecord().imported.map((entry) => entry.thumbprint)).toEqual([newCert.thumbprint]);
  });

  test("a failed post-sync command deletes nothing that run, and keeps the old copy recorded", async () => {
    const run = harness({
      bindings: [],
      rows: [{ id: "row-2", certificateId: "c2", externalIdentifier: oldCert.thumbprint }],
      record: { imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] },
      renewed: ["c1"],
      canRemoveCertificates: true,
      postSyncCommand: "Set-RdpCertificate {{thumbprint}}",
      postSyncExit: 1,
      removeResult: { deleted: [0] }
    });
    const result = await run.factory.syncCertificates(
      run.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c2" } })
    );
    expect(result.postSyncCommand?.status).toBe(PkiSyncStatus.Failed);
    expect(run.scripts.find((script) => script.retire)?.retire ?? []).toEqual([]);
    expect(
      run
        .savedRecord()
        .imported.map((entry) => entry.thumbprint)
        .sort()
    ).toEqual([oldCert.thumbprint, newCert.thumbprint].sort());
  });

  test("a copy another sync on the same server links or records stays recorded and is named on every run, never deleted", async () => {
    const server = "1f9a0c3e-1111-4c7e-9d7e-2b1f5d0c9a11|web-01";
    const otherSync = (overrides: Record<string, unknown>) => ({
      id: "other",
      name: "rdp",
      connectionId: "connection",
      destinationConfig: {},
      syncOptions: {},
      destinationState: null,
      connection: { app: "winrm", orgId: "org", encryptedCredentials: Buffer.from('{"host":"web-01"}') },
      links: [{ pkiSyncId: "other", certificateId: "c1", externalIdentifier: null }],
      ...overrides
    });
    const unlinked = (holders: Array<Record<string, unknown>>) =>
      harness({
        bindings: [],
        rows: [{ id: "row-2", certificateId: "c2" }],
        record: {
          server,
          imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }]
        },
        canRemoveCertificates: true,
        installResult: { server },
        removeResult: { deleted: [0] },
        holders
      });

    // The other sync linked the certificate and has not run yet, so only its connection says where it is.
    const notRunYet = unlinked([otherSync({})]);
    const kept = await notRunYet.factory.syncCertificates(
      notRunYet.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c2" } })
    );
    expect(notRunYet.scripts.find((script) => script.retire)).toBeUndefined();
    expect(
      notRunYet
        .savedRecord()
        .imported.map((entry) => entry.thumbprint)
        .sort()
    ).toEqual([oldCert.thumbprint, newCert.thumbprint].sort());
    expect(kept.details?.failedRemovals).toEqual([
      {
        name: oldCert.thumbprint,
        error: `Certificate ${oldCert.thumbprint} was left in the store because another Windows Server Certificate Store sync on this server links or records it. The sync tries again on every run and deletes it once no other sync uses it.`
      }
    ]);
    expect(notRunYet.pkiSyncDAL.findWindowsCertificateStoreSyncsHoldingCertificates).toHaveBeenCalledTimes(1);

    // The other sync recorded the copy on the same server.
    const recorded = unlinked([
      otherSync({
        links: [],
        connection: { app: "winrm", orgId: "org", encryptedCredentials: Buffer.from('{"host":"10.0.0.9"}') },
        destinationState: { server, imported: [{ thumbprint: oldCert.thumbprint, store: "My" }] }
      })
    ]);
    await recorded.factory.syncCertificates(
      recorded.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c2" } })
    );
    expect(recorded.scripts.find((script) => script.retire)).toBeUndefined();

    // A sync on another server holds its own copy, so this one is deleted.
    const elsewhere = unlinked([
      otherSync({ destinationState: { server: "77d0c3e2-2222-4f1d-8c3b-5a9e7d1c2b33|web-02", imported: [] } })
    ]);
    await elsewhere.factory.syncCertificates(
      elsewhere.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c2" } })
    );
    expect(elsewhere.scripts.find((script) => script.retire)?.retire?.map((entry) => entry.thumbprint)).toEqual([
      oldCert.thumbprint
    ]);
  });

  test("removing a certificate another sync on the same server records fails, naming it, and keeps it recorded", async () => {
    const server = "1f9a0c3e-1111-4c7e-9d7e-2b1f5d0c9a11|web-01";
    const removal = harness({
      bindings: [],
      rows: [{ id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint }],
      record: {
        server,
        imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }]
      },
      holders: [
        {
          id: "other",
          connectionId: "connection",
          destinationConfig: {},
          destinationState: { server, imported: [{ thumbprint: oldCert.thumbprint, store: "My" }] },
          connection: { app: "winrm", orgId: "org" },
          links: []
        }
      ]
    });
    await expect(
      removal.factory.removeCertificates(removal.pkiSync, ["shop"], {
        certificateMap: asMap({ shop: { issued: oldCert, certificateId: "c1" } })
      })
    ).rejects.toThrow(
      `Certificate ${oldCert.thumbprint} was left in the store because another Windows Server Certificate Store sync`
    );
    expect(removal.scripts.find((script) => script.retire)).toBeUndefined();
    expect(removal.savedRecord().imported).toEqual([
      { thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }
    ]);
    expect(removal.certificateSyncDAL.removeCertificates).toHaveBeenCalledWith("sync", ["c1"]);
  });

  test("a copy an entry still serves stays recorded and is named on every run, with each entry and who set it", async () => {
    const rdp = "{5d0a1f7e-0000-0000-0000-000000000000}";
    const run = harness({
      bindings: [],
      rows: [{ id: "row-2", certificateId: "c2", externalIdentifier: oldCert.thumbprint }],
      record: { imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] },
      renewed: ["c1"],
      canRemoveCertificates: true,
      removeResult: {
        stillBound: [
          { index: 0, entry: "ipport=0.0.0.0:8443", appId: IIS },
          { index: 0, entry: "ipport=0.0.0.0:3389", appId: rdp }
        ]
      }
    });
    const result = await run.factory.syncCertificates(
      run.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c2" } })
    );
    expect(result.details?.failedRemovals).toEqual([
      {
        name: oldCert.thumbprint,
        error: `Certificate ${oldCert.thumbprint} was left in the store because the SSL certificate entries for 0.0.0.0:8443, which IIS set, and 0.0.0.0:3389, which another program set (application ID ${rdp}), still serve it. The sync tries again on every run and deletes it once nothing serves it.`
      }
    ]);
    expect(
      run
        .savedRecord()
        .imported.map((entry) => entry.thumbprint)
        .sort()
    ).toEqual([oldCert.thumbprint, newCert.thumbprint].sort());
    expect(run.certificateSyncDAL.removeCertificates).not.toHaveBeenCalled();

    const next = harness({
      bindings: [],
      rows: [{ id: "row-2", certificateId: "c2", externalIdentifier: newCert.thumbprint }],
      record: run.savedRecord(),
      keyResult: { present: true },
      canRemoveCertificates: true,
      removeResult: { stillBound: [{ index: 0, entry: "ipport=0.0.0.0:3389", appId: rdp }] }
    });
    const again = await next.factory.syncCertificates(
      next.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c2" } })
    );
    expect(next.scripts.find((script) => script.retire)?.retire?.map((entry) => entry.thumbprint)).toEqual([
      oldCert.thumbprint
    ]);
    expect(again.details?.failedRemovals?.map((removal) => removal.name)).toEqual([oldCert.thumbprint]);
  });

  test("a copy an entry still serves is named with the IIS bindings on that entry", async () => {
    const run = harness({
      bindings: [],
      rows: [{ id: "row-2", certificateId: "c2", externalIdentifier: oldCert.thumbprint }],
      record: { imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }] },
      renewed: ["c1"],
      canRemoveCertificates: true,
      removeResult: {
        stillBound: [{ index: 0, entry: "ipport=0.0.0.0:8443", appId: IIS, uses: ["https *:8443 on site 'admin'"] }]
      }
    });
    const result = await run.factory.syncCertificates(
      run.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c2" } })
    );
    expect(result.details?.failedRemovals).toEqual([
      {
        name: oldCert.thumbprint,
        error: `Certificate ${oldCert.thumbprint} was left in the store because the SSL certificate entry for 0.0.0.0:8443, which IIS set, still serves it, for IIS binding https *:8443 on site 'admin'. The sync tries again on every run and deletes it once nothing serves it.`
      }
    ]);
  });

  describe("the key command, sent before every install", () => {
    const one = "guid-one|web-01";
    const two = "guid-two|web-02";
    const lost = { stderr: "The Gateway stopped the command after 90 seconds." };

    test("a copy the store held before an install whose report was lost is never recorded, so it is never deleted", async () => {
      const run = harness({
        bindings: [],
        rows: [{ id: "row-1", certificateId: "c1" }],
        record: { server: one, imported: [] },
        keyResult: { server: one, present: true },
        installExit: lost
      });
      await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));
      expect(run.savedRecord().imported).toEqual([]);
    });

    test("a copy the store didn't hold, whose install report was lost, is the sync's", async () => {
      const run = harness({
        bindings: [],
        rows: [{ id: "row-1", certificateId: "c1" }],
        record: { server: one, imported: [] },
        keyResult: { server: one, present: false },
        installExit: lost
      });
      await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));
      expect(run.savedRecord().imported).toEqual([
        { thumbprint: newCert.thumbprint, store: "My", certificateId: "c1" }
      ]);
    });

    test("a copy the store held before is not the sync's even when the install imported over it", async () => {
      const run = harness({
        bindings: [],
        rows: [{ id: "row-1", certificateId: "c1" }],
        record: { server: one, imported: [] },
        keyResult: { server: one, present: true },
        installResult: { server: one, imported: true }
      });
      await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));
      expect(run.savedRecord().imported).toEqual([]);
    });

    test("a first run on another server whose install report was lost starts that server's record with what it sent", async () => {
      const run = harness({
        bindings: [],
        rows: [{ id: "row-1", certificateId: "c1" }],
        record: {
          server: one,
          imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c0" }]
        },
        keyResult: { server: two, present: false },
        installExit: lost
      });
      const result = await run.factory.syncCertificates(
        run.pkiSync,
        asMap({ shop: { issued: newCert, certificateId: "c1" } })
      );
      expect(run.savedRecord()).toEqual({
        server: two,
        imported: [{ thumbprint: newCert.thumbprint, store: "My", certificateId: "c1" }]
      });
      expect(result.partialFailureMessage).toContain("The sync now reaches server web-02, not web-01");
    });
  });

  test("no command grows with the number of copies the record holds, and each removal command fits", async () => {
    const recordOf = (count: number) => ({
      imported: Array.from({ length: count }, (_, i) => ({
        thumbprint: i.toString(16).toUpperCase().padStart(40, "0"),
        store: "WebHosting",
        certificateId: `0b9e6c1a-0000-4000-8000-${String(i).padStart(12, "0")}`
      }))
    });
    const commandsFor = async (count: number, canRemoveCertificates: boolean) => {
      const run = harness({
        bindings: [shop],
        rows: [{ id: "row-1", certificateId: "c1" }],
        record: recordOf(count),
        canRemoveCertificates
      });
      await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));
      return run.commands;
    };
    const lengths = (commands: string[]) => commands.map((command) => command.length);
    expect(lengths(await commandsFor(2000, false))).toEqual(lengths(await commandsFor(0, false)));

    const removals = (await commandsFor(2000, true)).filter((command) => command.includes('"retire":['));
    expect(removals.length).toBeGreaterThan(1);
    removals.forEach((command) => expect(command.length).toBeLessThanOrEqual(WINDOWS_RUN_COMMAND_MAX_CHARS));
  });

  describe("the record", () => {
    test("one the schema can't read stops a run and a removal before anything reaches the server", async () => {
      const unreadable = { imported: [{ thumbprint: 7 }] } as unknown as { imported: unknown[] };
      const run = harness({
        bindings: [],
        rows: [{ id: "row-1", certificateId: "c1" }],
        record: unreadable,
        canRemoveCertificates: true
      });
      await expect(
        run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }))
      ).rejects.toThrow("could not read this sync's record of the certificates it imported");
      await expect(
        run.factory.removeCertificates(run.pkiSync, ["shop"], {
          certificateMap: asMap({ shop: { issued: newCert, certificateId: "c1" } })
        })
      ).rejects.toThrow("could not read this sync's record of the certificates it imported");
      expect(run.commands).toEqual([]);
      expect(run.pkiSyncDAL.updateDestinationState).not.toHaveBeenCalled();
      expect(run.certificateSyncDAL.removeCertificates).not.toHaveBeenCalled();
    });

    test("one in the old shape deletes nothing, and its fields are kept when the record is written back", async () => {
      const record = {
        installed: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }],
        bindings: [{ ...shop, created: true }],
        keyAccess: ["IIS_IUSRS"]
      } as unknown as { imported: unknown[] };
      const run = harness({
        bindings: [],
        rows: [{ id: "row-2", certificateId: "c2", externalIdentifier: oldCert.thumbprint }],
        record,
        renewed: ["c1"],
        canRemoveCertificates: true,
        removeResult: { deleted: [0] }
      });
      await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c2" } }));
      expect(run.scripts.find((script) => script.retire)).toBeUndefined();
      expect(run.savedRecord()).toEqual({
        ...record,
        imported: [{ thumbprint: newCert.thumbprint, store: "My", certificateId: "c2" }]
      });
    });
  });

  describe("two runs of the sync that overlap", () => {
    const one = "guid-one|web-01";

    test("the run that saves last keeps the copy the other imported", async () => {
      let row: Record<string, unknown> = {};
      const run = harness({
        bindings: [shop],
        rows: [{ id: "row-1", certificateId: "c1" }],
        record: { server: one, imported: [] },
        keyResult: { server: one, present: true },
        installResult: () => {
          // The other run imported the copy and saved its record first.
          Object.assign(row, {
            destinationState: {
              server: one,
              imported: [{ thumbprint: newCert.thumbprint, store: "My", certificateId: "c1" }]
            }
          });
          return { imported: false };
        }
      });
      row = (await run.pkiSyncDAL.findById()) as Record<string, unknown>;
      await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));
      expect(run.savedRecord()).toEqual({
        server: one,
        imported: [{ thumbprint: newCert.thumbprint, store: "My", certificateId: "c1" }]
      });
    });

    test("two runs started together keep the copy only one of them imported", async () => {
      let installs = 0;
      const run = harness({
        bindings: [shop],
        rows: [{ id: "row-1", certificateId: "c1" }],
        record: { server: one, imported: [] },
        keyResult: { server: one, present: false },
        installResult: () => {
          installs += 1;
          return { imported: installs === 1 };
        }
      });
      // Every read of the sync's row waits for the other run to read too, and gets the row as it was then.
      const waiting: (() => void)[] = [];
      const readRow = run.pkiSyncDAL.findById.getMockImplementation()!;
      run.pkiSyncDAL.findById.mockImplementation(async () => {
        await new Promise<void>((resolve) => {
          waiting.push(resolve);
          if (waiting.length === 2) waiting.splice(0).forEach((release) => release());
        });
        return { ...(await readRow()) };
      });
      const map = asMap({ shop: { issued: newCert, certificateId: "c1" } });
      await Promise.all([
        run.factory.syncCertificates(run.pkiSync, map),
        run.factory.syncCertificates(run.pkiSync, map)
      ]);
      expect(installs).toBe(2);
      expect(run.savedRecord()).toEqual({
        server: one,
        imported: [{ thumbprint: newCert.thumbprint, store: "My", certificateId: "c1" }]
      });
    });

    test("a run on a new server keeps the copy an overlapping run imported there, whatever the old server held", async () => {
      const two = "guid-two|web-02";
      let installs = 0;
      const run = harness({
        bindings: [shop],
        rows: [{ id: "row-1", certificateId: "c1", externalIdentifier: newCert.thumbprint }],
        record: { server: one, imported: [{ thumbprint: newCert.thumbprint, store: "My", certificateId: "c1" }] },
        keyResult: { server: two, present: false },
        installResult: () => {
          installs += 1;
          return { imported: installs === 1 };
        }
      });
      const map = asMap({ shop: { issued: newCert, certificateId: "c1" } });
      await Promise.all([
        run.factory.syncCertificates(run.pkiSync, map),
        run.factory.syncCertificates(run.pkiSync, map)
      ]);
      expect(run.savedRecord()).toEqual({
        server: two,
        imported: [{ thumbprint: newCert.thumbprint, store: "My", certificateId: "c1" }]
      });
    });

    test("a run that read the record the other run had not changed writes its own over it", async () => {
      const run = harness({
        bindings: [shop],
        rows: [{ id: "row-1", certificateId: "c1" }],
        record: { server: one, imported: [] },
        keyResult: { server: one, present: false }
      });
      await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));
      expect(run.savedRecord().imported).toEqual([
        { thumbprint: newCert.thumbprint, store: "My", certificateId: "c1" }
      ]);
    });

    test("records a planned import before sending the install so an interrupted run stays managed on retry", async () => {
      const run = harness({
        bindings: [shop],
        rows: [{ id: "row-1", certificateId: "c1" }],
        record: { server: one, imported: [] },
        keyResult: { server: one, present: false },
        installResult: () => {
          throw new Error("worker crashed mid-install");
        }
      });
      // Even if the final saveDestinationState never runs (process killed mid-install), the pre-install save already
      // recorded the planned import.
      const originalUpdate = run.pkiSyncDAL.updateDestinationState.getMockImplementation()!;
      let saves = 0;
      run.pkiSyncDAL.updateDestinationState.mockImplementation(async (id, fn) => {
        saves += 1;
        if (saves === 2) throw new Error("process killed before final save");
        return originalUpdate(id, fn);
      });

      await expect(
        run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }))
      ).rejects.toThrow("process killed before final save");

      expect(run.savedRecord()).toEqual({
        server: one,
        imported: [expect.objectContaining({ thumbprint: newCert.thumbprint, store: "My", certificateId: "c1" })]
      });
    });

    test("clears its own planned import when Windows reports imported: false on a preflight failure", async () => {
      const run = harness({
        bindings: [shop],
        rows: [{ id: "row-1", certificateId: "c1" }],
        record: { server: one, imported: [] },
        keyResult: { server: one, present: false },
        installExit: {
          stderr: "Site 'Shop' was not found in IIS.",
          report: { server: one, imported: false }
        }
      });

      await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));

      expect(run.savedRecord()).toEqual({
        server: one,
        imported: []
      });
    });

    test("a run that reports imported: false does not erase a copy an overlapping run imported", async () => {
      let installs = 0;
      const run = harness({
        bindings: [shop],
        rows: [{ id: "row-1", certificateId: "c1" }],
        record: { server: one, imported: [] },
        keyResult: { server: one, present: false },
        installResult: () => {
          installs += 1;
          return { server: one, imported: installs === 2 };
        }
      });
      const waiting: (() => void)[] = [];
      const readRow = run.pkiSyncDAL.findById.getMockImplementation()!;
      run.pkiSyncDAL.findById.mockImplementation(async () => {
        const { promise, resolve } = Promise.withResolvers<void>();
        waiting.push(resolve);
        if (waiting.length === 2) waiting.splice(0).forEach((release) => release());
        await promise;
        return { ...(await readRow()) };
      });
      const map = asMap({ shop: { issued: newCert, certificateId: "c1" } });
      await Promise.all([
        run.factory.syncCertificates(run.pkiSync, map),
        run.factory.syncCertificates(run.pkiSync, map)
      ]);
      expect(run.savedRecord()).toEqual({
        server: one,
        imported: [{ thumbprint: newCert.thumbprint, store: "My", certificateId: "c1" }]
      });
    });

    test("two syncs on the same server targeting different stores (My vs WebHosting) do not block each other's cleanup", async () => {
      const otherSync = {
        id: "other-sync",
        connectionId: "conn-1",
        destinationConfig: { store: "WebHosting" },
        connection: { app: "winrm", orgId: "org-1", gatewayId: "gateway" },
        destinationState: {
          server: one,
          imported: [{ thumbprint: oldCert.thumbprint, store: "WebHosting", certificateId: "c-old" }]
        },
        links: [{ pkiSyncId: "other-sync", certificateId: "c-old", externalIdentifier: oldCert.thumbprint }]
      };
      const run = harness({
        bindings: [],
        canRemoveCertificates: true,
        rows: [{ id: "row-new", certificateId: "c-new" }],
        record: { server: one, imported: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c-old" }] },
        keyResult: { server: one, present: false },
        holders: [otherSync],
        removeResult: { deleted: [0] }
      });

      const res = await run.factory.syncCertificates(
        run.pkiSync,
        asMap({ shop: { issued: newCert, certificateId: "c-new" } })
      );
      expect(res.details?.failedRemovals).toBeUndefined();
      expect(run.savedRecord().imported).toEqual([
        { thumbprint: newCert.thumbprint, store: "My", certificateId: "c-new" }
      ]);
    });
  });
});
