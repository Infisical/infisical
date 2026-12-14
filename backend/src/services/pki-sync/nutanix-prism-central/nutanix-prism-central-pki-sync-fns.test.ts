import { inferPrivateKeyAlgorithm, nutanixPrismCentralPkiSyncFactory } from "./nutanix-prism-central-pki-sync-fns";

const nutanixRequest = vi.hoisted(() => vi.fn());

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

vi.mock(
  "@app/services/app-connection/nutanix-prism-central/nutanix-prism-central-connection-fns",
  async (importActual) => ({
    ...(await importActual<object>()),
    executeNutanixOperationWithGateway: (
      _config: unknown,
      _gatewayV2Service: unknown,
      operation: (makeRequest: unknown) => unknown
    ) => operation(nutanixRequest)
  })
);

// Self-signed test fixtures (CN=test.example.com), one per key type.
const RSA_2048_CERT = `-----BEGIN CERTIFICATE-----
MIIDFzCCAf+gAwIBAgIUDqpI0Zx8l2MdDtty5rF6ou54cl8wDQYJKoZIhvcNAQEL
BQAwGzEZMBcGA1UEAwwQdGVzdC5leGFtcGxlLmNvbTAeFw0yNjA3MTIyMzQ2NTha
Fw0yNjA4MTEyMzQ2NThaMBsxGTAXBgNVBAMMEHRlc3QuZXhhbXBsZS5jb20wggEi
MA0GCSqGSIb3DQEBAQUAA4IBDwAwggEKAoIBAQCpB1rvOeqnjUyUeWWeFAVVymUa
ze2gCxnqYhOQG7t/PVKut9LcJOu3yYmGIaV8wRvbE8xnWv6RSgHuXbgziemZfrI9
LIuD5fUsnlTzfhBwQkGCgDV0DYYlMb0f/B8oRWmDKHn3Zejh5b+fpwe41tgPuBnE
jW7L0gb/CtsHsr7QpkZewuz+g2pGgzbI4syPo2nBBjqrv3dfCTexuGFsBeZD0OIO
4dlArQbpKrbm7wcXi0sdVT8veepcXlnU8Qif/sd78wcdKuGQJZIHWMTZlcMiveBB
phiQDGhkYzQZEq7HSMkd6Dgfclgn1f/hc1N326B8kXZjkciFlRybKenMcK8rAgMB
AAGjUzBRMB0GA1UdDgQWBBREK/Jx0N6wDougrnOq3ifqOODIJTAfBgNVHSMEGDAW
gBREK/Jx0N6wDougrnOq3ifqOODIJTAPBgNVHRMBAf8EBTADAQH/MA0GCSqGSIb3
DQEBCwUAA4IBAQBG+j9s+BUfhHv9JkZ/x6AVonE9PvWv25kaZljriktpox6J0aMU
blPmgouMcrOsr5kfRIb3JwN4M+hB8QerehRycoH7dyYwLRTZZMPVBTRCu8Ce9QJ6
Otr88IlSE49AeEPsEEYeVlL05aZTjR7x6k3z3QPE8FmiH5nElF9+u+TpVFEbryUv
64ML4anl+Dxagzpbtvq9vC8hrzO0GdY2ECifH/du87jXQwWnfXIbIM0xaBawTg3s
g71pOhA9HR15UmiIzm6wdePL0l6Cco8aPqjNnt1bx+VME+o0GlfKUfi67hm0R7vN
HuaFiqKa4+S/hnc9Ke43tW6iaZX6LzTruKRE
-----END CERTIFICATE-----`;

const RSA_4096_CERT = `-----BEGIN CERTIFICATE-----
MIIFFzCCAv+gAwIBAgIUbl0TxmCEMfEYIgbdf9e57hh8jlQwDQYJKoZIhvcNAQEL
BQAwGzEZMBcGA1UEAwwQdGVzdC5leGFtcGxlLmNvbTAeFw0yNjA3MTIyMzQ2NTha
Fw0yNjA4MTEyMzQ2NThaMBsxGTAXBgNVBAMMEHRlc3QuZXhhbXBsZS5jb20wggIi
MA0GCSqGSIb3DQEBAQUAA4ICDwAwggIKAoICAQCeToJ8dUJOYJlXmc1rlJ4RSr8e
hhwNKhCTujm/rXGkOMW1Hlgt+MOSqSFbrakw++eE3Ljq1tE1d2TMZuuS/kAgQq01
eXKe0glkc9Djh6TismRbTUfT5rDvf14IdS16aeq/Il2RqeXoYsFM6ar9PhDELXFI
a7lcUlbTEPGUnGpI2PvbdrF0nahn3OpGr2hXWX4s4IWoKzKkNcoSovK6r+ioKNgR
94L2htxURNe1IQrIFd2tGFCaw8s9PlJ7pnpqVNFj6SGgPZHbljSI+1WfCkNNX+Zy
7uBCTBnLeNuHb7fRJvYpgO+8eUGwoktC23JCan1dxO49WjRnQ6Z3O+I4TFaHJn2q
5hxjorcUGKWMy3skBs8ydGhEI2ayTqmcl2u3tudyR8Xm1fiuHEL7ZCb/eL8lApUV
QtQ/lyNBYRgRRWmAZZxKxcxYKIKl2oIixTy6kSkVjBxoAv/Lqqavrs7C8xYTXTZj
aiwAW4eIb8Vs8qA6xh7cj2/VNNgBLZK0ii4+GitQAFYCZU26vSeNThvnj1reeWTz
WZ1O07Rhwl0Q8JHy3CqmqTwjRw4oQ6tn01FcI1Jh4WpFeEjtdhkjDBKxLWpxS0fS
IWzCkqsHydTXo/x25dQatiziO47OMdcQ6eZtgQcKNn8wt5KIyKlzZqHNaGVRyleM
3KZRdY5PnKgPM591dQIDAQABo1MwUTAdBgNVHQ4EFgQUSkOVw+77mOm2SdOquy3P
lwDaqSUwHwYDVR0jBBgwFoAUSkOVw+77mOm2SdOquy3PlwDaqSUwDwYDVR0TAQH/
BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAgEAZM6ImsUgqjZ+F6dlz2ZLPFyBt0zW
1h4PRWR2zk6bTH3flpQneXskFu7ibi04wyXB+vO32WwNkQxYEqv2hpUE3etrtcmE
NUhAWMFEiOwiLF1gCTvvQCGkmb5IBDK8Qh+3O5Rd0jAsfzw6AWnh/3TCgpw8tdAB
5KWx4vYkBVQfPbItFKfWHP19vf+bFfAGSbqYLAMTXtvSrBAjyEo/WILO8E63zIql
/j6aToszuA/Vw3iCGScvb3LYyxkIhZM5kBHO9jVSKy0puMDDPpTODkBGWVhbRej7
ts7p2h3/GDS77cazv/O5P+z2Vlt+AvVe7PyVBVSsXH8tvlEMs5b/zAC/7WSxLseL
GlqrQRKvg9obG39InAZRYRb3Id80z2F6YyezJc2UViyzSwq0ybCLK7vWTsFmjTJ3
+LhZEup48eTd8u2z5/YVzguE8ge2xMsYWaWsBF9XxwYegT9nQgrLMN2N75ZO0kr1
IHM/Ul/x5jqlszBZrwIbZGQu1UD3kKfluVan3Bfya5EFcpY0Vg2Vo9IKh8CAHacN
+WLCZjYG75foVKY0xI6pNMlPEg73kgx7Jq0Z1H6R+sabimmBEUnAenG446daXt8b
B+c7KG+/8aNNBogYnQ2iZ0mU/qquPeyqujuFnKmIFHrhFrmgs4vGQEZYwBzEicQc
JxJdJb5aXCjQ+Qs=
-----END CERTIFICATE-----`;

const ECDSA_P256_CERT = `-----BEGIN CERTIFICATE-----
MIIBjDCCATGgAwIBAgIUCXOa685pmbwZ/s2yaGhJF/jp8RIwCgYIKoZIzj0EAwIw
GzEZMBcGA1UEAwwQdGVzdC5leGFtcGxlLmNvbTAeFw0yNjA3MTIyMzQ2NThaFw0y
NjA4MTEyMzQ2NThaMBsxGTAXBgNVBAMMEHRlc3QuZXhhbXBsZS5jb20wWTATBgcq
hkjOPQIBBggqhkjOPQMBBwNCAATiSy976SW4PBRYlBOU07spBPyQo+L+WOaUaZna
qkoetRZKMg6wR2dKa0knfD0gm4frVC4LzoWp1pwuc1p7OmiJo1MwUTAdBgNVHQ4E
FgQU6l1hlXztvbJCrU+pN9OI9lWjpyMwHwYDVR0jBBgwFoAU6l1hlXztvbJCrU+p
N9OI9lWjpyMwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNJADBGAiEAryu7
frjQzqCjKxzSZ6Gza+Y8B7IiMh84WCVyzVAycUICIQCUjOCBXpEamDoqu7ZlX2ot
3liltK7qQadO0N+Jy4ULPQ==
-----END CERTIFICATE-----`;

const ECDSA_P384_CERT = `-----BEGIN CERTIFICATE-----
MIIByDCCAU6gAwIBAgIUDHBaOqjb83DG5qvvL51UCtyqOOkwCgYIKoZIzj0EAwIw
GzEZMBcGA1UEAwwQdGVzdC5leGFtcGxlLmNvbTAeFw0yNjA3MTIyMzQ2NThaFw0y
NjA4MTEyMzQ2NThaMBsxGTAXBgNVBAMMEHRlc3QuZXhhbXBsZS5jb20wdjAQBgcq
hkjOPQIBBgUrgQQAIgNiAAQzDte65Oc/gbSWloqxZYTjnL0NRJ/5652t6/XFK0mM
cq94BskfVrO/bo9WKxmRyAnIxcoJfrfC8MVqrOu5YcIcHLk8gKF9CHHHkBtZkSap
dmRjJ3XvIQW12JJuyUf7IAGjUzBRMB0GA1UdDgQWBBRXHC9AkU+uMB+wl8VWCsjU
6Dm9+zAfBgNVHSMEGDAWgBRXHC9AkU+uMB+wl8VWCsjU6Dm9+zAPBgNVHRMBAf8E
BTADAQH/MAoGCCqGSM49BAMCA2gAMGUCMGbj7HKNjOSL8JVCz/9TgaBxIGJqfHtf
dKpNs6FWts4sGPBvSk0INt83fjcMPUHmZQIxAIN6OBJvmO4RYahdgLEGHJfPurFk
UbXqfKTdWeP2EZFlB6hEi94AuEQMOizmxiFG4w==
-----END CERTIFICATE-----`;

const ECDSA_P521_CERT = `-----BEGIN CERTIFICATE-----
MIICEzCCAXSgAwIBAgIUZeyOdA6HBTjbtINNJ0NHh7cYH30wCgYIKoZIzj0EAwIw
GzEZMBcGA1UEAwwQdGVzdC5leGFtcGxlLmNvbTAeFw0yNjA3MTIyMzQ2NThaFw0y
NjA4MTEyMzQ2NThaMBsxGTAXBgNVBAMMEHRlc3QuZXhhbXBsZS5jb20wgZswEAYH
KoZIzj0CAQYFK4EEACMDgYYABAGQrGhyaNm2FI74xdUoG361wuFXQvwV3HrfGbmQ
tbvmKr9D3QMfug8R+7jl/MZFmEUVUcL0bdidHrlqjvEqMQpeSgBLvDsPUaGe2cR+
conyhEaM5/w5J1qIlWflyIi55TeTHdtcpMxF/recTWZV/JE/NLKjjqBEfyJdHsJw
deH8Re4GZ6NTMFEwHQYDVR0OBBYEFGaUoY30ZgpwjREIBlDWfs3fwZxNMB8GA1Ud
IwQYMBaAFGaUoY30ZgpwjREIBlDWfs3fwZxNMA8GA1UdEwEB/wQFMAMBAf8wCgYI
KoZIzj0EAwIDgYwAMIGIAkIBb8EddmsEE/WyzXhG6J/bV+JmUOxndXvOFdyeuALD
LsERjoyuukzlEgiCqBUK4pIH+/yGvX9ioYMj/0hXbmKXQwgCQgExK3TnUEP3/PlB
Y4ci4qdqKxCFlfpVH9CW9xQzL/UtTSDK7ySNLUFnw7/61yy0gIpiPvja1X7P7JBW
KakO8G+LBA==
-----END CERTIFICATE-----`;

const ED25519_CERT = `-----BEGIN CERTIFICATE-----
MIIBSjCB/aADAgECAhQbvHVc+sN1qwnparoPZxQG8W0vlDAFBgMrZXAwGzEZMBcG
A1UEAwwQdGVzdC5leGFtcGxlLmNvbTAeFw0yNjA3MTIyMzQ2NThaFw0yNjA4MTEy
MzQ2NThaMBsxGTAXBgNVBAMMEHRlc3QuZXhhbXBsZS5jb20wKjAFBgMrZXADIQCS
YloLs5kerImWCnUqLDe7BKfkzyHhVIwGrpJUANxmVKNTMFEwHQYDVR0OBBYEFDCX
74yjKLKzr4bdY3vNVT9MWO1/MB8GA1UdIwQYMBaAFDCX74yjKLKzr4bdY3vNVT9M
WO1/MA8GA1UdEwEB/wQFMAMBAf8wBQYDK2VwA0EAGs70evkONrhGHprInx3+7XDr
Xzl4HDUUfphE2Rge6DSszFZsHEnW50xI9yAYxKgypLpSUScj04Z2yvbMLRrZDA==
-----END CERTIFICATE-----`;

describe("Nutanix Prism Central inferPrivateKeyAlgorithm", () => {
  test("detects RSA 2048", () => {
    expect(inferPrivateKeyAlgorithm(RSA_2048_CERT)).toBe("RSA_2048");
  });

  test("detects RSA 4096", () => {
    expect(inferPrivateKeyAlgorithm(RSA_4096_CERT)).toBe("RSA_4096");
  });

  test("detects ECDSA P-256", () => {
    expect(inferPrivateKeyAlgorithm(ECDSA_P256_CERT)).toBe("ECDSA_256");
  });

  test("detects ECDSA P-384", () => {
    expect(inferPrivateKeyAlgorithm(ECDSA_P384_CERT)).toBe("ECDSA_384");
  });

  test("detects ECDSA P-521", () => {
    expect(inferPrivateKeyAlgorithm(ECDSA_P521_CERT)).toBe("ECDSA_521");
  });

  test("rejects algorithms Nutanix does not support (Ed25519)", () => {
    expect(() => inferPrivateKeyAlgorithm(ED25519_CERT)).toThrow(/not supported by Nutanix Prism Central/);
  });

  test("rejects unparseable certificate content", () => {
    expect(() => inferPrivateKeyAlgorithm("not a certificate")).toThrow(/Failed to parse certificate/);
  });
});

describe("Nutanix Prism Central cluster certificate slot", () => {
  const servingRecord = { id: "rec-serving", certificateId: "serving-cert-id", externalIdentifier: "cluster-1" };
  const compositeRenewalRecord = {
    id: "rec-composite",
    certificateId: "composite-renewal-id",
    externalIdentifier: "cluster-1"
  };
  const retainedSync = {
    retainedDestinationIdentifiers: new Set(["cluster-1"]),
    retainedCertificateIds: new Set(["serving-cert-id", "composite-renewal-id"])
  };

  const runSync = async (retention: object, syncRecords: object[]) => {
    nutanixRequest.mockReset();
    nutanixRequest.mockResolvedValue({ headers: {}, data: { data: {} } });
    const updateById = vi.fn();
    const factory = nutanixPrismCentralPkiSyncFactory({
      certificateSyncDAL: {
        findByPkiSyncId: vi.fn().mockResolvedValue(syncRecords),
        findByPkiSyncAndCertificate: vi.fn().mockResolvedValue({ id: "row-1" }),
        updateById,
        addCertificates: vi.fn(),
        removeCertificates: vi.fn(),
        updateSyncStatus: vi.fn()
      } as never,
      certificateDAL: { findById: vi.fn().mockResolvedValue(undefined) } as never
    });
    const result = await factory.syncCertificates(
      {
        id: "sync-1",
        destinationConfig: { clusterId: "cluster-1" },
        connection: {
          credentials: { hostname: "pc.example.com" },
          gatewayId: null,
          gatewayPoolId: null,
          method: "api-key"
        },
        ...retention
      } as never,
      {
        classical: {
          cert: RSA_2048_CERT,
          privateKey: "-----BEGIN PRIVATE KEY-----",
          certificateId: "classical-cert-id"
        }
      } as never
    );
    return { result, updateById };
  };

  test("keeps the serving certificate when it is retained for a skipped composite renewal", async () => {
    const { result } = await runSync(retainedSync, [servingRecord, compositeRenewalRecord]);

    expect(nutanixRequest).not.toHaveBeenCalled();
    expect(result).toMatchObject({ uploaded: 0, skipped: 1 });
    expect(result.details?.skippedCertificates?.[0].reason).toMatch(/until that certificate expires or is revoked/);
  });

  test("replaces the slot when the retained certificate is not the one serving it", async () => {
    const { result } = await runSync(retainedSync, [
      servingRecord,
      compositeRenewalRecord,
      { id: "rec-newer", certificateId: "newer-classical-id", externalIdentifier: "cluster-1" }
    ]);

    expect(nutanixRequest).toHaveBeenCalledWith(expect.objectContaining({ method: "PUT" }));
    expect(result).toMatchObject({ uploaded: 1 });
  });

  test("replaces the serving certificate when nothing is retained", async () => {
    const { result } = await runSync({}, [servingRecord]);

    expect(nutanixRequest).toHaveBeenCalledWith(expect.objectContaining({ method: "PUT" }));
    expect(result).toMatchObject({ uploaded: 1 });
  });

  test("leaves the cluster ID only on the record of the certificate it just uploaded", async () => {
    const { updateById } = await runSync({}, [servingRecord, compositeRenewalRecord]);

    expect(updateById).toHaveBeenCalledWith("rec-serving", { externalIdentifier: null });
    expect(updateById).toHaveBeenCalledWith("rec-composite", { externalIdentifier: null });
  });
});
