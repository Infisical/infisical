import { computeLocationFingerprint } from "./pki-discovery-fns";
import { resolveHost, scanHost, THostScanDeps, writeHostFile } from "./pki-discovery-host-scan-fns";
import { rescanInstallation } from "./pki-discovery-rescan-fns";
import { HostCertificateFileStatus, PkiInstallationLocationType } from "./pki-discovery-types";

vi.mock("./pki-discovery-host-scan-fns", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveHost: vi.fn(),
  loadKeystorePasswords: vi.fn(async () => []),
  scanHost: vi.fn(),
  writeHostFile: vi.fn()
}));

vi.mock("@app/lib/logger", () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));

describe("rescanInstallation", () => {
  test("reads the installation on the primary, since its password was just written", async () => {
    const primary = { kind: "primary" };
    const findById = vi.fn().mockResolvedValue(undefined);
    const deps = {
      pkiCertificateInstallationDAL: { findById, primaryNode: vi.fn(() => primary) }
    } as unknown as THostScanDeps;

    await rescanInstallation("8d3b0b0e-6a1f-4f4e-9c55-2f1f7a0b6c10", deps);

    expect(findById).toHaveBeenCalledWith("8d3b0b0e-6a1f-4f4e-9c55-2f1f7a0b6c10", primary);
  });

  test("an unexpected failure is recorded as a product message, never the raw error", async () => {
    const installation = {
      id: "8d3b0b0e-6a1f-4f4e-9c55-2f1f7a0b6c10",
      projectId: "c2a1f0e9-8d7c-4b6a-9f5e-4d3c2b1a0f9e",
      locationType: PkiInstallationLocationType.Keystore,
      locationDetails: { connectionId: "5f0c8a52-1b9e-4c2d-8f4a-7e6d5c4b3a21", filePath: "/etc/ssl/app.p12" },
      metadata: {}
    };
    const updateUnlessSeenAfter = vi.fn().mockResolvedValue(undefined);
    const deps = {
      pkiCertificateInstallationDAL: {
        findById: vi.fn().mockResolvedValue(installation),
        primaryNode: vi.fn(),
        updateUnlessSeenAfter
      },
      projectDAL: { findById: vi.fn().mockRejectedValue(new Error("connect ECONNREFUSED 10.0.0.4:5432")) }
    } as unknown as THostScanDeps;

    await rescanInstallation(installation.id, deps);

    expect(updateUnlessSeenAfter).toHaveBeenCalledWith(installation.id, expect.any(Date), {
      metadata: expect.objectContaining({
        lastError: "The scan failed unexpectedly. The next scan checks it again."
      }) as unknown
    });
  });
});

describe("a rescan whose first read of the installation fails", () => {
  const recordedAfter = async (failedReads: number) => {
    const findById = vi.fn().mockResolvedValue({ id: "installation-1", metadata: { keystoreStatus: "locked" } });
    for (let read = 0; read < failedReads; read += 1)
      findById.mockRejectedValueOnce(new Error("Connection terminated"));
    const updateUnlessSeenAfter = vi.fn();
    vi.useFakeTimers();
    try {
      const rescan = rescanInstallation("installation-1", {
        pkiCertificateInstallationDAL: { findById, primaryNode: () => "primary", updateUnlessSeenAfter }
      } as unknown as THostScanDeps);
      await Promise.all([rescan, vi.advanceTimersByTimeAsync(60_000)]);
    } finally {
      vi.useRealTimers();
    }
    return updateUnlessSeenAfter;
  };

  test.each([
    ["once", 1],
    ["and so does the first try at recording that", 2]
  ])("%s, still says on the installation that it failed", async (_case, failedReads) => {
    const updateUnlessSeenAfter = await recordedAfter(failedReads);

    expect(updateUnlessSeenAfter).toHaveBeenCalledExactlyOnceWith("installation-1", expect.any(Date), {
      metadata: {
        keystoreStatus: "locked",
        lastCheckedAt: expect.any(String) as unknown,
        lastError: "The scan failed unexpectedly. The next scan checks it again."
      }
    });
  });
});

describe("a rescan that ends after a newer password was saved", () => {
  const FILE = "/etc/ssl/app.p12";
  const HOST = { hostIdentifier: "web-01", fingerprintGatewayKey: "gateway-1" };
  const WRONG = Buffer.from("wrong");
  const RIGHT = Buffer.from("right");

  // Runs one rescan, with `passwordAfter` saved while the server is being read.
  const rescan = async ({
    passwordAfter = WRONG,
    files,
    hasUnsaved = false
  }: {
    passwordAfter?: Buffer | null;
    files: object[];
    hasUnsaved?: boolean;
  }) => {
    const row = {
      id: "installation-1",
      projectId: "project-1",
      locationType: PkiInstallationLocationType.Keystore,
      locationDetails: { connectionId: "connection-1", filePath: FILE },
      locationFingerprint: computeLocationFingerprint(
        PkiInstallationLocationType.Keystore,
        { hostIdentifier: HOST.hostIdentifier, filePath: FILE },
        HOST.fingerprintGatewayKey
      ),
      encryptedCredentials: WRONG as Buffer | null,
      metadata: {}
    };
    const readAt: { current?: Date } = {};
    vi.mocked(resolveHost).mockResolvedValue(HOST as unknown as Awaited<ReturnType<typeof resolveHost>>);
    vi.mocked(writeHostFile).mockReset().mockResolvedValue({ installationId: row.id, certificateIds: [], hasUnsaved });
    vi.mocked(scanHost).mockImplementation(async () => {
      readAt.current = new Date();
      await new Promise((resolve) => {
        setTimeout(resolve, 5);
      });
      row.encryptedCredentials = passwordAfter;
      return { host: { hostname: "web-01" }, files } as unknown as Awaited<ReturnType<typeof scanHost>>;
    });
    const updateUnlessSeenAfter = vi.fn(async () => undefined);
    await rescanInstallation(row.id, {
      pkiCertificateInstallationDAL: {
        findById: async () => ({ ...row }),
        primaryNode: () => "primary",
        updateUnlessSeenAfter
      },
      projectDAL: { findById: async () => ({ orgId: "org-1" }) },
      pkiDiscoveryInstallationDAL: { findLatestLinkByInstallationId: async () => undefined },
      connectionAccessService: { findById: async () => ({ id: "connection-1" }) },
      kmsDataKeyService: { getProjectCertificateKmsKeyId: async () => "kms-1" },
      kmsKeyService: { encryptWithKmsKey: async () => vi.fn() }
    } as unknown as THostScanDeps);
    return { updateUnlessSeenAfter, readAt: readAt.current as Date };
  };
  const found = [{ path: FILE, realPath: FILE, status: HostCertificateFileStatus.Ok }];

  test.each([
    ["result", found],
    ["error", []]
  ])("doesn't write its %s over the newer rescan's", async (_case, files) => {
    const { updateUnlessSeenAfter } = await rescan({
      files,
      passwordAfter: RIGHT
    });

    expect(writeHostFile).not.toHaveBeenCalled();
    expect(updateUnlessSeenAfter).not.toHaveBeenCalled();
  });

  test("still writes when the password was only cleared, because clearing starts no rescan", async () => {
    await rescan({
      files: found,
      passwordAfter: null
    });

    expect(writeHostFile).toHaveBeenCalledTimes(1);
  });

  test("dates what it writes from before it read the server, so a scan that started later wins", async () => {
    const { readAt } = await rescan({ files: found });

    expect(vi.mocked(writeHostFile).mock.calls[0][2].scanTime.getTime()).toBeLessThanOrEqual(readAt.getTime());
  });

  test("says on the installation when a certificate of the file couldn't be saved", async () => {
    const { updateUnlessSeenAfter } = await rescan({ files: found, hasUnsaved: true });

    expect(updateUnlessSeenAfter).toHaveBeenCalledExactlyOnceWith("installation-1", expect.any(Date), {
      metadata: {
        lastCheckedAt: expect.any(String) as unknown,
        lastError: "Infisical could not save everything it found in this file. The next scan reads it again."
      }
    });
  });

  test("dates its error the same way", async () => {
    const { readAt, updateUnlessSeenAfter } = await rescan({ files: [] });

    const [[id, seenAt]] = updateUnlessSeenAfter.mock.calls as unknown as [[string, Date]];
    expect(id).toBe("installation-1");
    expect(seenAt.getTime()).toBeLessThanOrEqual(readAt.getTime());
  });
});
