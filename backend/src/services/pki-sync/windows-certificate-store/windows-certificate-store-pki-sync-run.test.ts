import nodeCrypto from "node:crypto";

import * as x509 from "@peculiar/x509";
import { beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

import { executeWinRMGatewayOperation } from "@app/services/app-connection/winrm";
import { generatePkcs12FromCertificate } from "@app/services/certificate/certificate-fns";

import { PkiSyncStatus } from "../pki-sync-enums";
import { TCertificateMap, TPkiSyncWithCredentials } from "../pki-sync-types";
import { windowsCertificateStorePkiSyncFactory } from "./windows-certificate-store-pki-sync-fns";
import { STORE_SYNC_RESULT_MARKER } from "./windows-certificate-store-pki-sync-script";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/services/app-connection/winrm", () => ({ executeWinRMGatewayOperation: vi.fn() }));
vi.mock("../pki-sync-winrm-target-fns", () => ({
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
  thumbprint?: string;
  accounts?: string[];
  secret?: string;
  secretFile?: string;
  revoke?: string[];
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
  installResult = {},
  installExit,
  accounts = []
}: {
  bindings: (typeof shop)[];
  rows: TRow[];
  record: { installed: unknown[]; bindings: unknown[]; keyAccess?: string[] };
  removeStatus?: string;
  renewed?: string[];
  removeResult?: Record<string, unknown>;
  installResult?: Record<string, unknown> | ((input: TScriptInput) => Record<string, unknown>);
  // An install script that exits with an error, and what it printed before it did.
  installExit?: { stderr: string; report?: Record<string, unknown> };
  accounts?: string[];
}) => {
  const syncRow: Record<string, unknown> = {
    id: "sync",
    destinationState: record,
    removeStatus
  };
  const scripts: TScriptInput[] = [];

  vi.mocked(executeWinRMGatewayOperation).mockImplementation(async (operation) => {
    const { command } = (operation as unknown as { params: { command: string } }).params;
    const literal = /ConvertFrom-Json '((?:[^']|'')*)'/.exec(command);
    const input = JSON.parse((literal?.[1] ?? "{}").split("''").join("'")) as TScriptInput;
    scripts.push(input);
    if (input.pfx && installExit) {
      const report = installExit.report ? `${STORE_SYNC_RESULT_MARKER}${JSON.stringify(installExit.report)}` : "";
      return { exitCode: 1, stderr: installExit.stderr, stdout: report } as never;
    }
    const result = input.pfx
      ? {
          createdBindings: [],
          unboundBindings: [],
          deleted: [],
          stillBound: [],
          undeletable: [],
          released: [],
          ...(typeof installResult === "function" ? installResult(input) : installResult)
        }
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
    destinationConfig: { store: "My" },
    syncOptions: {
      iisBindings: bindings,
      canRemoveCertificates: false,
      privateKeyAccess: accounts.map((identity) => ({ identity }))
    }
  } as unknown as TPkiSyncWithCredentials;

  const savedRecord = () =>
    syncRow.destinationState as {
      installed: { thumbprint: string }[];
      bindings: { created?: boolean }[];
      keyAccess: string[];
    };
  return { factory, pkiSync, scripts, certificateSyncDAL, certificateDAL, pkiSyncDAL, savedRecord };
};

const asMap = (entries: Record<string, { issued: TIssued; certificateId: string }>): TCertificateMap =>
  Object.fromEntries(
    Object.entries(entries).map(([name, { issued, certificateId }]) => [
      name,
      { cert: issued.cert, privateKey: issued.privateKey, certificateId, commonName: name }
    ])
  ) as unknown as TCertificateMap;

describe("Windows Server IIS sync run", () => {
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

  test("the .pfx password reaches the server in a command of its own, before the install", async () => {
    const run = harness({ bindings: [shop], rows: [], record: { installed: [], bindings: [] } });
    await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));

    const stage = run.scripts.findIndex((script) => script.secret);
    const install = run.scripts.findIndex((script) => script.pfx);
    expect(stage).toBeGreaterThan(-1);
    expect(install).toBeGreaterThan(stage);
    expect(run.scripts[stage].pfx).toBeUndefined();
    expect(JSON.stringify(run.scripts[install])).not.toContain(run.scripts[stage].secret);
  });

  test("each install stages its password in a file named afresh, which the install reads from", async () => {
    const stagedFile = async () => {
      const run = harness({ bindings: [shop], rows: [], record: { installed: [], bindings: [] } });
      await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));
      const stage = run.scripts.find((script) => script.secret);
      const install = run.scripts.find((script) => script.pfx);
      expect(stage?.secretFile).toMatch(/^infisical-pki-sync-sync-[0-9a-f]{32}$/);
      expect(install?.secretFile).toBe(stage?.secretFile);
      return stage?.secretFile;
    };
    const first = await stagedFile();
    expect(await stagedFile()).not.toBe(first);
  });

  test("an install too large to send stages nothing on the server", async () => {
    const run = harness({ bindings: [shop], rows: [], record: { installed: [], bindings: [] } });
    vi.mocked(generatePkcs12FromCertificate).mockResolvedValueOnce(Buffer.alloc(30000));
    const result = await run.factory.syncCertificates(
      run.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c1" } })
    );

    expect(executeWinRMGatewayOperation).not.toHaveBeenCalled();
    expect(result.details?.failedUploads?.[0].error).toContain("too large to send through the Gateway");
  });

  test("an account taken out of the settings loses key access on the next sync, and the record follows", async () => {
    const record = { installed: [], bindings: [], keyAccess: ["CORP\\svc-old", "CORP\\svc-web"] };
    const run = harness({ bindings: [], rows: [], record, accounts: ["corp\\svc-web"] });
    await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));

    expect(run.scripts.find((script) => script.pfx)?.revoke).toEqual(["CORP\\svc-old"]);
    expect(run.savedRecord().keyAccess).toEqual(["corp\\svc-web"]);

    const emptied = harness({ bindings: [], rows: [], record: run.savedRecord(), accounts: [] });
    await emptied.factory.syncCertificates(emptied.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));
    expect(emptied.scripts.find((script) => script.pfx)?.revoke).toEqual(["corp\\svc-web"]);
    expect(emptied.savedRecord().keyAccess).toEqual([]);
  });

  test("an account taken out of the settings stays recorded until a run installs every certificate the sync holds", async () => {
    const record = { installed: [], bindings: [], keyAccess: ["CORP\\svc-old", "CORP\\svc-web"] };
    const missingData = { cert: "", privateKey: "", certificateId: "c2", commonName: "missing" };

    const empty = harness({ bindings: [], rows: [], record, accounts: ["corp\\svc-web"] });
    await empty.factory.syncCertificates(empty.pkiSync, {} as TCertificateMap);
    expect(empty.savedRecord().keyAccess).toEqual(["CORP\\svc-old", "CORP\\svc-web"]);

    const allSkipped = harness({ bindings: [], rows: [], record, accounts: ["corp\\svc-web"] });
    await allSkipped.factory.syncCertificates(allSkipped.pkiSync, {
      missing: missingData
    } as unknown as TCertificateMap);
    expect(allSkipped.scripts.some((script) => script.pfx)).toBe(false);
    expect(allSkipped.savedRecord().keyAccess).toEqual(["CORP\\svc-old", "CORP\\svc-web"]);

    const partlySkipped = harness({ bindings: [], rows: [], record, accounts: ["corp\\svc-web"] });
    await partlySkipped.factory.syncCertificates(partlySkipped.pkiSync, {
      ...asMap({ shop: { issued: newCert, certificateId: "c1" } }),
      missing: missingData
    } as unknown as TCertificateMap);
    expect(partlySkipped.scripts.find((script) => script.pfx)?.revoke).toEqual(["CORP\\svc-old"]);
    expect(partlySkipped.savedRecord().keyAccess).toEqual(["CORP\\svc-old", "CORP\\svc-web"]);
  });

  test("an account taken out of the settings stays recorded while the sync keeps a copy this run did not install", async () => {
    const older = { thumbprint: oldCert.thumbprint, store: "My", certificateId: "c-old" };
    const record = { installed: [older], bindings: [], keyAccess: ["CORP\\svc-old"] };

    const kept = harness({ bindings: [], rows: [], record, accounts: [] });
    await kept.factory.syncCertificates(kept.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));
    expect(kept.scripts.find((script) => script.pfx)?.revoke).toEqual(["CORP\\svc-old"]);
    expect(kept.savedRecord().installed.map((entry) => entry.thumbprint)).toContain(oldCert.thumbprint);
    expect(kept.savedRecord().keyAccess).toEqual(["CORP\\svc-old"]);

    const saved = kept.savedRecord();
    const gone = harness({
      bindings: [],
      rows: [],
      record: {
        ...saved,
        installed: saved.installed.map((entry) =>
          entry.thumbprint === oldCert.thumbprint ? { ...entry, removalRequested: true } : entry
        )
      },
      accounts: [],
      removeResult: { deleted: [0] }
    });
    await gone.factory.syncCertificates(gone.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));
    expect(gone.savedRecord().installed.map((entry) => entry.thumbprint)).toEqual([newCert.thumbprint]);
    expect(gone.savedRecord().keyAccess).toEqual([]);
  });

  test("an account the sync gave Read is recorded, and loses it once taken out of the settings", async () => {
    const granting = harness({
      bindings: [],
      rows: [],
      record: { installed: [], bindings: [] },
      accounts: ["CORP\\svc-web"],
      installResult: { grantedKeyAccess: ["CORP\\svc-web"] }
    });
    await granting.factory.syncCertificates(
      granting.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c1" } })
    );
    expect(granting.scripts.find((script) => script.pfx)?.accounts).toEqual(["CORP\\svc-web"]);
    expect(granting.savedRecord().keyAccess).toEqual(["CORP\\svc-web"]);

    const unlisted = harness({ bindings: [], rows: [], record: granting.savedRecord(), accounts: [] });
    await unlisted.factory.syncCertificates(
      unlisted.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c1" } })
    );
    expect(unlisted.scripts.find((script) => script.pfx)?.revoke).toEqual(["CORP\\svc-web"]);
    expect(unlisted.savedRecord().keyAccess).toEqual([]);
  });

  test("an account that already had Read on the key is never recorded, so taking it out of the settings leaves its access alone", async () => {
    // The script gives nothing to an account whose own rules on the key already allow Read (exactly Read, or Full
    // control), and reports no grant for it.
    const listed = harness({
      bindings: [],
      rows: [],
      record: { installed: [], bindings: [] },
      accounts: ["CORP\\svc-web"],
      installResult: { grantedKeyAccess: [] }
    });
    await listed.factory.syncCertificates(listed.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));
    expect(listed.savedRecord().keyAccess).toEqual([]);

    const unlisted = harness({ bindings: [], rows: [], record: listed.savedRecord(), accounts: [] });
    await unlisted.factory.syncCertificates(
      unlisted.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c1" } })
    );
    expect(unlisted.scripts.find((script) => script.pfx)?.revoke).toEqual([]);
    expect(unlisted.savedRecord().keyAccess).toEqual([]);
  });

  test("an account stays recorded on a later run that finds its Read already there from the sync's own grant", async () => {
    const run = harness({
      bindings: [],
      rows: [],
      record: { installed: [], bindings: [], keyAccess: ["CORP\\svc-web"] },
      accounts: ["corp\\svc-web", "CORP\\svc-new"],
      installResult: { grantedKeyAccess: ["CORP\\svc-new"] }
    });
    await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));
    expect(run.scripts.find((script) => script.pfx)?.revoke).toEqual([]);
    expect(run.savedRecord().keyAccess).toEqual(["corp\\svc-web", "CORP\\svc-new"]);
  });

  test("an account is recorded when the sync gave it Read on any one of the certificates it installs", async () => {
    const run = harness({
      bindings: [],
      rows: [],
      record: { installed: [], bindings: [] },
      accounts: ["CORP\\svc-web"],
      installResult: (input) => ({ grantedKeyAccess: input.thumbprint === newCert.thumbprint ? ["CORP\\svc-web"] : [] })
    });
    await run.factory.syncCertificates(
      run.pkiSync,
      asMap({ shop: { issued: oldCert, certificateId: "c1" }, admin: { issued: newCert, certificateId: "c2" } })
    );
    expect(run.scripts.filter((script) => script.pfx)).toHaveLength(2);
    expect(run.savedRecord().keyAccess).toEqual(["CORP\\svc-web"]);
  });

  test("an install that fails after giving key access records only the accounts it reported giving it to", async () => {
    const run = harness({
      bindings: [shop],
      rows: [],
      record: { installed: [], bindings: [], keyAccess: ["CORP\\svc-old"] },
      accounts: ["CORP\\svc-web", "CORP\\svc-own"],
      installExit: {
        stderr: "Binding https *:443 on site 'shop' served nothing after the swap.",
        report: { grantedKeyAccess: "CORP\\svc-web" }
      }
    });
    const result = await run.factory.syncCertificates(
      run.pkiSync,
      asMap({ shop: { issued: newCert, certificateId: "c1" } })
    );
    expect(result.details?.failedUploads?.[0].error).toContain("served nothing after the swap");
    expect(run.savedRecord().keyAccess).toEqual(["CORP\\svc-old", "CORP\\svc-web"]);
  });

  test("an install that fails without saying what it changed records every listed account", async () => {
    const run = harness({
      bindings: [],
      rows: [],
      record: { installed: [], bindings: [], keyAccess: ["CORP\\svc-old"] },
      accounts: ["CORP\\svc-web"],
      installExit: { stderr: "The Gateway stopped the command after 90 seconds." }
    });
    await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c1" } }));
    expect(run.savedRecord().keyAccess).toEqual(["CORP\\svc-old", "CORP\\svc-web"]);
  });

  test("a removal retried with nothing selected still deletes the copies the first attempt marked", async () => {
    const rows = [{ id: "row-1", certificateId: "c1", externalIdentifier: oldCert.thumbprint }];
    const record = { installed: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }], bindings: [] };
    const first = harness({ bindings: [], rows, record });
    vi.mocked(executeWinRMGatewayOperation).mockRejectedValueOnce(new Error("WinRM connection refused"));
    await expect(
      first.factory.removeCertificates(first.pkiSync, ["shop"], {
        certificateMap: asMap({ shop: { issued: oldCert, certificateId: "c1" } })
      })
    ).rejects.toThrow();

    const retry = harness({ bindings: [], rows: [], record: first.savedRecord(), removeResult: { deleted: [0] } });
    await retry.factory.removeCertificates(retry.pkiSync, [], { certificateMap: {} });
    expect(retry.scripts.find((script) => script.retire)?.retire?.map((entry) => entry.thumbprint)).toEqual([
      oldCert.thumbprint
    ]);
    expect(retry.savedRecord().installed).toEqual([]);
  });

  test("a recorded thumbprint that a renewal replaces is followed wherever the sync now delivers", async () => {
    const rows = [{ id: "row-1", certificateId: "c2", externalIdentifier: oldCert.thumbprint }];
    const record = {
      installed: [{ thumbprint: oldCert.thumbprint, store: "My", certificateId: "c1" }],
      bindings: [{ ...shop, created: false }]
    };
    const run = harness({ bindings: [shop], rows, record, renewed: ["c1"], removeResult: { deleted: [0] } });

    await run.factory.syncCertificates(run.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c2" } }));

    expect(run.scripts.find((script) => script.pfx)?.managed).toEqual([oldCert.thumbprint]);
    expect(run.scripts.find((script) => script.pfx)?.replaces).toEqual([oldCert.thumbprint]);
    expect(run.savedRecord().installed.map((entry) => entry.thumbprint)).toEqual([newCert.thumbprint]);
  });

  test("a binding found in IIS with no certificate is never recorded as created by the sync", async () => {
    const rows = [{ id: "row-1", certificateId: "c2" }];
    const record = { installed: [], bindings: [{ ...shop, created: true }] };

    const found = harness({ bindings: [shop], rows, record, installResult: { unboundBindings: [0] } });
    await found.factory.syncCertificates(found.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c2" } }));
    expect(found.savedRecord().bindings.map((binding) => binding.created)).toEqual([false]);

    const serving = harness({ bindings: [shop], rows, record });
    await serving.factory.syncCertificates(serving.pkiSync, asMap({ shop: { issued: newCert, certificateId: "c2" } }));
    expect(serving.savedRecord().bindings.map((binding) => binding.created)).toEqual([true]);
  });
});
