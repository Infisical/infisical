import { F5BigIpProfileType } from "./f5-big-ip-pki-sync-constants";
import { buildManagedCertNamePattern, f5BigIpPkiSyncFactory } from "./f5-big-ip-pki-sync-fns";

const f5Request = vi.hoisted(() => vi.fn());

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/services/app-connection/f5-big-ip/f5-big-ip-connection-fns", async (importActual) => ({
  ...(await importActual<object>()),
  executeF5BigIpOperationWithGateway: (
    _config: unknown,
    _gatewayV2Service: unknown,
    operation: (makeRequest: unknown) => unknown
  ) => operation(f5Request)
}));

const HEX = "550e8400e29b41d4a716446655440000";

describe("F5 BIG-IP buildManagedCertNamePattern (orphan cleanup detection)", () => {
  describe("default pattern (no schema configured)", () => {
    const pattern = buildManagedCertNamePattern(undefined);

    test("matches default Infisical names and their renewal suffixes", () => {
      expect(pattern.test(`Infisical-${HEX}`)).toBe(true);
      expect(pattern.test(`Infisical-${HEX}-chain`)).toBe(true);
    });

    // Deletion safety: never treat a non-Infisical object as managed.
    test("does NOT match unrelated certificate objects", () => {
      expect(pattern.test("prod-clientssl-cert")).toBe(false);
      expect(pattern.test(`Other-${HEX}`)).toBe(false);
    });
  });

  describe('schema "{{commonName}}-{{certificateId}}" (FQDN naming)', () => {
    const pattern = buildManagedCertNamePattern("{{commonName}}-{{certificateId}}");

    test("matches FQDN-based names anchored by the cert ID", () => {
      expect(pattern.test(`app.example.com-${HEX}`)).toBe(true);
    });

    test("still requires the trailing 32-hex cert ID", () => {
      expect(pattern.test("app.example.com-nothex")).toBe(false);
    });
  });

  describe("schema with application ID", () => {
    const pattern = buildManagedCertNamePattern("{{applicationId}}-{{certificateId}}");

    test("matches names built from the application + cert UUID placeholders", () => {
      expect(pattern.test(`${HEX}-${HEX}`)).toBe(true);
      expect(pattern.test(`nothex-${HEX}`)).toBe(false);
    });
  });
});

describe("F5 BIG-IP Server SSL profile binding", () => {
  const SERVER_SSL_PROFILE_URL = "https://bigip.example.com:443/mgmt/tm/ltm/profile/server-ssl/~Common~upstream-mtls";

  const runSync = async (
    retainedDestinationIdentifiers?: Set<string>,
    certificateMap: Record<string, unknown> = {
      classical: { cert: "classical-pem", privateKey: "key-pem", certificateId: "classical-cert" }
    }
  ) => {
    f5Request.mockReset();
    f5Request.mockImplementation(async ({ method, url }: { method: string; url: string }) => {
      if (url.endsWith("/mgmt/shared/authn/login")) return { token: { token: "token" } };
      if (method === "GET" && url.includes("/sys/file/ssl-cert")) {
        return { items: [{ name: "serving-cert", partition: "Common" }] };
      }
      if (method === "GET" && url === SERVER_SSL_PROFILE_URL) return { cert: "/Common/serving-cert" };
      return {};
    });
    const updateById = vi.fn();
    const factory = f5BigIpPkiSyncFactory({
      certificateSyncDAL: {
        findByPkiSyncId: vi.fn().mockResolvedValue([
          { certificateId: "composite-renewal", externalIdentifier: "serving-cert" },
          { certificateId: "classical-cert", externalIdentifier: null }
        ]),
        removeCertificates: vi.fn(),
        addCertificates: vi.fn(),
        findByPkiSyncAndCertificate: vi.fn().mockResolvedValue({ id: "row-1" }),
        updateById,
        updateSyncStatus: vi.fn(),
        findExternalIdentifiersInUse: vi.fn().mockResolvedValue(new Set<string>())
      } as never,
      certificateDAL: { findById: vi.fn().mockResolvedValue(undefined) } as never
    });

    const result = await factory.syncCertificates(
      {
        id: "sync-1",
        destination: "f5-big-ip",
        destinationConfig: {
          partition: "Common",
          profileType: F5BigIpProfileType.ServerSsl,
          profileName: "upstream-mtls"
        },
        syncOptions: { canRemoveCertificates: true },
        connection: {
          credentials: { hostname: "bigip.example.com", port: 443, username: "admin", password: "secret" },
          gatewayId: null,
          gatewayPoolId: null
        },
        retainedDestinationIdentifiers
      } as never,
      certificateMap as never
    );

    const binds = f5Request.mock.calls
      .map((call) => call[0] as { method: string; url: string })
      .filter((req) => req.method === "PATCH" && req.url === SERVER_SSL_PROFILE_URL);
    const profileReads = f5Request.mock.calls
      .map((call) => call[0] as { method: string; url: string })
      .filter((req) => req.method === "GET" && req.url === SERVER_SSL_PROFILE_URL);
    return { binds, profileReads, result, updateById };
  };

  test("keeps the profile bound to a certificate retained for a skipped composite renewal", async () => {
    const { binds } = await runSync(new Set(["serving-cert"]));

    expect(binds).toHaveLength(0);
  });

  test("reports a certificate it uploaded but did not bind as skipped, not synced", async () => {
    const { result, updateById } = await runSync(new Set(["serving-cert"]));

    expect(result.uploaded).toBe(0);
    expect(result.details?.skippedCertificates?.map(({ name }) => name)).toEqual(["classical"]);
    expect(result.details?.skippedCertificates?.[0].reason).toMatch(
      /not bound to the Server SSL profile "upstream-mtls"/
    );
    expect(updateById).toHaveBeenCalledWith("row-1", expect.objectContaining({ syncStatus: "failed" }));
  });

  test("skips the profile lookup when every certificate was skipped, so it can't block cleanup", async () => {
    const { profileReads } = await runSync(new Set(["serving-cert"]), {});

    expect(profileReads).toHaveLength(0);
  });

  test("binds the uploaded certificate when nothing is retained", async () => {
    const { binds, result } = await runSync();

    expect(binds).toHaveLength(1);
    expect(result.uploaded).toBe(1);
  });
});
