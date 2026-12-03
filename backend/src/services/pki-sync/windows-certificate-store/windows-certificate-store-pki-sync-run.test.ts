import nodeCrypto from "node:crypto";

import * as x509 from "@peculiar/x509";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { executeWinRMGatewayOperation } from "@app/services/app-connection/winrm";

import { PkiSyncStatus } from "../pki-sync-enums";
import { TCertificateMap, TPkiSyncWithCredentials } from "../pki-sync-types";
import { windowsCertificateStorePkiSyncFactory } from "./windows-certificate-store-pki-sync-fns";
import { STORE_SYNC_RESULT_MARKER } from "./windows-certificate-store-pki-sync-script";

vi.mock("@app/services/app-connection/winrm", () => ({ executeWinRMGatewayOperation: vi.fn() }));
vi.mock("../windows-server/windows-server-pki-sync-fns", () => ({
  buildWinRMTarget: vi.fn(async () => ({ credentials: { host: "web-01" }, gatewayId: "gateway" }))
}));
vi.mock("@app/services/certificate/certificate-fns", () => ({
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
  pfx?: string;
  retire?: { thumbprint: string }[];
  release?: { siteName: string }[];
  managed: string[];
  replaces?: string[];
};

const shop = { siteName: "shop", ipAddress: "*", port: 443, hostname: "", sni: false };
const admin = { siteName: "admin", ipAddress: "*", port: 8443, hostname: "", sni: false };

const harness = ({
  bindings,
  rows,
  record,
  removeStatus,
  renewed = [],
  removeResult = {},
  serverHost = "web-01"
}: {
  bindings: (typeof shop)[];
  rows: TRow[];
  record: { installed: unknown[]; bindings: unknown[] };
  removeStatus?: string;
  renewed?: string[];
  removeResult?: Record<string, unknown>;
  serverHost?: string;
}) => {
  const syncRow: Record<string, unknown> = {
    id: "sync",
    destinationState: { server: "web-01@gw", ...record },
    removeStatus
  };
  const scripts: TScriptInput[] = [];

  vi.mocked(executeWinRMGatewayOperation).mockImplementation(async (operation) => {
    const { command } = (operation as unknown as { params: { command: string } }).params;
    const literal = /ConvertFrom-Json '((?:[^']|'')*)'/.exec(command);
    const input = JSON.parse((literal?.[1] ?? "{}").split("''").join("'")) as TScriptInput;
    scripts.push(input);
    const result = input.pfx
      ? { createdBindings: [], deleted: [], stillBound: [], undeletable: [], released: [] }
      : {
          deleted: [],
          stillBound: [],
          undeletable: [],
          released: (input.release ?? []).map((_, i) => i),
          ...removeResult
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
    findActiveCertificatesByIds: vi.fn(async () => []),
    find: vi.fn(async () => renewed.map((id) => ({ id, renewedByCertificateId: "replacement" })))
  };
  const pkiSyncDAL = {
    primaryNode: () => PRIMARY,
    findById: vi.fn(async () => syncRow),
    updateById: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      Object.assign(syncRow, patch);
      if (typeof patch.destinationState === "string") syncRow.destinationState = JSON.parse(patch.destinationState);
    })
  };

  const factory = windowsCertificateStorePkiSyncFactory({
    certificateSyncDAL,
    certificateDAL,
    pkiSyncDAL,
    gatewayV2Service: { getGatewayById: vi.fn(async () => ({ name: "gateway" })) },
    keyStore: {}
  } as unknown as Parameters<typeof windowsCertificateStorePkiSyncFactory>[0]);

  const pkiSync = {
    id: "sync",
    connection: { app: AppConnection.WinRM, credentials: { host: serverHost }, gatewayId: "gw" },
    destinationConfig: { store: "My" },
    syncOptions: { iisBindings: bindings, canRemoveCertificates: false }
  } as unknown as TPkiSyncWithCredentials;

  const savedRecord = () =>
    syncRow.destinationState as { server?: string; installed: { thumbprint: string }[]; bindings: unknown[] };
  return { factory, pkiSync, scripts, certificateSyncDAL, certificateDAL, pkiSyncDAL, savedRecord };
};

const asMap = (entries: Record<string, { issued: TIssued; certificateId: string }>): TCertificateMap =>
  Object.fromEntries(
    Object.entries(entries).map(([name, { issued, certificateId }]) => [
      name,
      { cert: issued.cert, privateKey: issued.privateKey, certificateId, commonName: name }
    ])
  ) as unknown as TCertificateMap;

const removeMessages = (run: ReturnType<typeof harness>) =>
  run.pkiSyncDAL.updateById.mock.calls
    .map(([, patch]) => (patch as { lastRemoveMessage?: string | null }).lastRemoveMessage)
    .filter((message): message is string => typeof message === "string");

describe("Windows Certificate Store sync run", () => {
  let oldCert: TIssued;
  let newCert: TIssued;

  beforeAll(async () => {
    [oldCert, newCert] = await Promise.all([issue("shop.example.com"), issue("shop.example.com")]);
  });

  beforeEach(() => {
    vi.mocked(executeWinRMGatewayOperation).mockReset();
  });

  test("installs a first certificate and records it, reading what it decides from on the primary", async () => {
    const run = harness({
      bindings: [shop],
      rows: [{ id: "row-1", certificateId: "c1" }],
      record: { installed: [], bindings: [] }
    });
    const result = await run.factory.syncCertificates(
      run.pkiSync,
      asMap({ shop: { issued: oldCert, certificateId: "c1" } })
    );

    expect(result.uploaded).toBe(1);
    expect(run.savedRecord().installed.map((entry) => entry.thumbprint)).toEqual([oldCert.thumbprint]);
    expect(run.savedRecord().bindings).toHaveLength(1);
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
      record: { installed: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }], bindings: [] },
      renewed: ["c1"],
      removeResult: { stillBound: [0] }
    });
    const result = await run.factory.syncCertificates(
      run.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c2" } })
    );

    expect(run.certificateSyncDAL.removeCertificates).not.toHaveBeenCalled();
    expect(
      run
        .savedRecord()
        .installed.map((entry) => entry.thumbprint)
        .sort()
    ).toEqual([oldCert.thumbprint, newCert.thumbprint].sort());
    expect(result.failedRemovals).toBeUndefined();
    expect(result.details?.failedRemovals).toHaveLength(1);
    expect(result.partialFailureMessage).toContain("The sync could not finish cleaning up the server. ");
    expect(result.removed).toBeUndefined();
    expect(run.certificateDAL.findActiveCertificatesByIds).toHaveBeenCalledWith(["c1"], PRIMARY);
    expect(run.certificateDAL.find).toHaveBeenCalledWith({ $in: { id: ["c1"] } }, { tx: PRIMARY });
  });

  test("a binding taken out of the settings is released even after this run moved it to the new certificate", async () => {
    const recorded = (binding: typeof shop) => ({ ...binding, created: false });
    const run = harness({
      bindings: [shop],
      rows: [
        { id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint },
        { id: "row-2", certificateId: "c2", externalIdentifier: oldCert.thumbprint }
      ],
      record: {
        installed: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }],
        bindings: [recorded(shop), recorded(admin)]
      },
      renewed: ["c1"],
      removeResult: { deleted: [0] }
    });
    await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c2" } }));

    const remove = run.scripts.find((script) => script.retire);
    expect(remove?.release?.map((binding) => binding.siteName)).toEqual(["admin"]);
    expect(remove?.managed).toContain(newCert.thumbprint);
    expect(run.savedRecord().bindings).toEqual([recorded(shop)]);
  });

  test("a sync with bindings moves everything it installed, and a store-only sync left with one certificate does not", async () => {
    const others = [
      { thumbprint: "A".repeat(40), store: "My", certificateId: "other-a" },
      { thumbprint: "B".repeat(40), store: "My", certificateId: "other-b" }
    ];
    const rows = [{ id: "row-1", certificateId: "c2" }];

    const storeOnly = harness({ bindings: [], rows, record: { installed: others, bindings: [] } });
    await storeOnly.factory.syncCertificates(
      storeOnly.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c2" } })
    );
    expect(storeOnly.scripts.find((script) => script.pfx)?.replaces).toEqual([]);

    const bound = harness({ bindings: [shop], rows, record: { installed: others, bindings: [] } });
    await bound.factory.syncCertificates(bound.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c2" } }));
    expect(bound.scripts.find((script) => script.pfx)?.replaces?.sort()).toEqual(["A".repeat(40), "B".repeat(40)]);
  });

  test("a removal a binding refuses unlinks the certificate, keeps its copy marked, and the next sync finishes it", async () => {
    const rows = [{ id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint }];
    const record = { installed: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }], bindings: [] };

    const removal = harness({ bindings: [shop], rows, record, removeResult: { stillBound: [0] } });
    await expect(
      removal.factory.removeCertificates(removal.pkiSync, ["shop"], {
        certificateMap: asMap({ shop: { issued: oldCert, certificateId: "c1" } })
      })
    ).rejects.toThrow("because an HTTPS binding still uses it");
    expect(removal.certificateSyncDAL.removeCertificates).toHaveBeenCalledWith("sync", ["c1"]);
    expect(removal.savedRecord().installed).toEqual([{ ...record.installed[0], removalRequested: true }]);

    const next = harness({
      bindings: [shop],
      rows: [],
      record: removal.savedRecord(),
      removeStatus: PkiSyncStatus.Failed,
      removeResult: { deleted: [0] }
    });
    await next.factory.syncCertificates(next.pkiSync, {} as TCertificateMap);
    expect(next.savedRecord().installed).toEqual([]);
    expect(next.pkiSyncDAL.updateById).toHaveBeenCalledWith(
      "sync",
      expect.objectContaining({ removeStatus: PkiSyncStatus.Succeeded, lastRemoveMessage: null })
    );
  });

  test("a sync pointed at another server ignores the old server's record and says a removal's leftovers stay on the old server", async () => {
    const rows = [{ id: "row-1", certificateId: "c2", externalIdentifier: oldCert.thumbprint }];
    const record = {
      installed: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1", removalRequested: true }],
      bindings: [{ ...shop, created: false }]
    };
    const run = harness({ bindings: [shop], rows, record, serverHost: "web-02", removeStatus: PkiSyncStatus.Failed });

    await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c2" } }));

    expect(run.scripts.filter((script) => !script.pfx)).toEqual([]);
    expect(run.scripts.find((script) => script.pfx)?.managed).toEqual([]);
    expect(run.scripts.find((script) => script.pfx)?.replaces).toEqual([]);
    expect(run.savedRecord().server).toBe("web-02@gw");
    expect(run.savedRecord().installed.map((entry) => entry.thumbprint)).toEqual([newCert.thumbprint]);
    expect(run.pkiSyncDAL.updateById).not.toHaveBeenCalledWith(
      "sync",
      expect.objectContaining({ removeStatus: PkiSyncStatus.Succeeded })
    );
    expect(removeMessages(run)).toEqual([expect.stringContaining("delivers to a different server")]);
  });

  test("a move to another server leaves a removal failure that marked nothing for deletion", async () => {
    const run = harness({
      bindings: [shop],
      rows: [{ id: "row-1", certificateId: "c2" }],
      record: { installed: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }], bindings: [] },
      serverHost: "web-02",
      removeStatus: PkiSyncStatus.Failed
    });

    await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c2" } }));

    expect(removeMessages(run)).toEqual([]);
  });
});
