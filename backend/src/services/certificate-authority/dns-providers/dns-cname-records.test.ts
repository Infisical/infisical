import { AxiosError, AxiosResponse } from "axios";

import { TAppConnection } from "@app/services/app-connection/app-connection-types";

import { AcmeDnsProvider } from "../acme/acme-certificate-authority-enums";
import { DNS_CNAME_RECORD_PROVIDERS } from "./dns-cname-records";
import { TDnsTxtRecordProviderDeps } from "./dns-txt-records";

const {
  route53UpsertRecord,
  route53DeleteRecord,
  requestGet,
  requestPost,
  requestPut,
  requestDelete,
  paginateCloudflare,
  listDNSMadeEasyRecords,
  getPowerDnsZoneRrset,
  patchPowerDnsZoneRrsets,
  ultraDnsGet,
  ultraDnsPost,
  ultraDnsPut,
  ultraDnsDelete,
  updateCnameRecord
} = vi.hoisted(() => ({
  route53UpsertRecord: vi.fn(),
  route53DeleteRecord: vi.fn(),
  requestGet: vi.fn(),
  requestPost: vi.fn(),
  requestPut: vi.fn(),
  requestDelete: vi.fn(),
  paginateCloudflare: vi.fn(),
  listDNSMadeEasyRecords: vi.fn(),
  getPowerDnsZoneRrset: vi.fn(),
  patchPowerDnsZoneRrsets: vi.fn(),
  ultraDnsGet: vi.fn(),
  ultraDnsPost: vi.fn(),
  ultraDnsPut: vi.fn(),
  ultraDnsDelete: vi.fn(),
  updateCnameRecord: vi.fn()
}));

vi.mock("@app/lib/delay", () => ({ delay: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("@app/lib/config/request", () => ({
  request: { get: requestGet, post: requestPost, put: requestPut, delete: requestDelete }
}));
vi.mock("./route53", () => ({
  route53UpsertRecord,
  route53DeleteRecord
}));
vi.mock("@app/services/app-connection/cloudflare/cloudflare-connection-fns", () => ({
  paginateCloudflare,
  getCloudflareErrorMessage: (err: Error) => err.message
}));
vi.mock("@app/services/app-connection/dns-made-easy/dns-made-easy-connection-fns", () => ({
  getDNSMadeEasyUrl: (path: string) => `https://api.dnsmadeeasy.com${path}`,
  makeDNSMadeEasyAuthHeaders: () => ({ "x-dnsme-apiKey": "k" }),
  listDNSMadeEasyRecords
}));
vi.mock("@app/services/app-connection/azure-dns/azure-dns-connection-fns", () => ({
  getAzureDnsConnectionAccessToken: vi.fn().mockResolvedValue("azure-token"),
  validateAzureDnsZoneResourceId: vi.fn()
}));
vi.mock("@app/services/app-connection/gcp/gcp-connection-fns", () => ({
  getGcpConnectionAuthToken: vi.fn().mockResolvedValue("gcp-token")
}));
vi.mock("@app/services/app-connection/powerdns/powerdns-connection-fns", () => ({
  getPowerDnsZoneRrset,
  patchPowerDnsZoneRrsets,
  POWERDNS_REQUEST_TIMEOUT_MS: 30_000
}));
vi.mock("@app/services/app-connection/ultradns/ultradns-connection-fns", () => ({
  getUltraDNSAccessToken: vi.fn().mockResolvedValue("ultra-token"),
  getUltraDNSErrorMessage: (err: Error) => err.message,
  getUltraDNSUrl: (_env: unknown, path: string) => `https://api.ultradns.com${path}`,
  ULTRADNS_REQUEST_TIMEOUT_MS: 30_000,
  ultraDNSSingleAttemptRequest: {
    get: ultraDnsGet,
    post: ultraDnsPost,
    put: ultraDnsPut,
    delete: ultraDnsDelete
  }
}));
vi.mock("@app/services/app-connection/rfc2136", () => ({
  executeWithRfc2136Client: vi.fn(
    async (_conn, _deps, fn: (client: { updateCnameRecord: typeof updateCnameRecord }) => Promise<void>) =>
      fn({ updateCnameRecord })
  ),
  getRfc2136ErrorMessage: (err: Error) => err.message
}));

const RECORD = {
  zoneId: "zone-1",
  zoneName: "example.com",
  fqdn: "_abc123.app.example.com",
  target: "def456.comodoca.com"
};

const makeDeps = () =>
  ({
    instanceConfigService: {},
    oidcIssuerService: {},
    gatewayConnectionService: {},
    gatewayRoutingService: {},
    keyStore: { acquireLock: vi.fn().mockResolvedValue({ release: vi.fn().mockResolvedValue(undefined) }) }
  }) as unknown as TDnsTxtRecordProviderDeps;

const makeConn = (credentials: Record<string, unknown> = {}) =>
  ({ id: "conn-1", credentials }) as unknown as TAppConnection;

const notFoundAxios = () =>
  new AxiosError("Not Found", "ERR_BAD_REQUEST", undefined, undefined, {
    status: 404,
    statusText: "Not Found",
    headers: {},
    data: {}
  } as AxiosResponse);

const statusAxios = (status: number) =>
  new AxiosError("Conflict", "ERR_BAD_REQUEST", undefined, undefined, {
    status,
    statusText: "Conflict",
    headers: {},
    data: {}
  } as AxiosResponse);

describe("DNS_CNAME_RECORD_PROVIDERS", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("Route 53 upserts and deletes CNAME with trailing dots", async () => {
    const deps = makeDeps();
    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.Route53].upsertCnameRecord(makeConn(), RECORD, deps);
    expect(route53UpsertRecord).toHaveBeenCalledWith(
      expect.anything(),
      "zone-1",
      expect.objectContaining({
        name: "_abc123.app.example.com.",
        type: "CNAME",
        value: "def456.comodoca.com."
      }),
      deps.instanceConfigService
    );

    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.Route53].deleteCnameRecord(makeConn(), RECORD, deps);
    expect(route53DeleteRecord).toHaveBeenCalledWith(
      expect.anything(),
      "zone-1",
      expect.objectContaining({
        name: "_abc123.app.example.com.",
        type: "CNAME",
        value: "def456.comodoca.com."
      }),
      deps.instanceConfigService
    );
  });

  test("Cloudflare creates unproxied CNAME and deletes only matching target", async () => {
    const deps = makeDeps();
    const conn = makeConn({ apiToken: "cf-tok" });
    paginateCloudflare.mockResolvedValueOnce([]);
    requestPost.mockResolvedValueOnce({ data: { success: true } });

    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.Cloudflare].upsertCnameRecord(conn, RECORD, deps);
    expect(requestPost).toHaveBeenCalledWith(
      expect.stringContaining("/zones/zone-1/dns_records"),
      expect.objectContaining({
        type: "CNAME",
        name: "_abc123.app.example.com",
        content: "def456.comodoca.com",
        proxied: false
      }),
      expect.anything()
    );

    paginateCloudflare.mockResolvedValueOnce([
      { id: "rec-1", content: "other.example.net" },
      { id: "rec-2", content: "def456.comodoca.com." }
    ]);
    requestDelete.mockResolvedValueOnce({ data: { success: true } });
    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.Cloudflare].deleteCnameRecord(conn, RECORD, deps);
    expect(requestDelete).toHaveBeenCalledTimes(1);
    expect(requestDelete.mock.calls[0][0]).toContain("/dns_records/rec-2");
  });

  test("DNS Made Easy upserts with relative name and trailing dot target, deletes matching only", async () => {
    const deps = makeDeps();
    const conn = makeConn({ apiKey: "k", secretKey: "s" });
    listDNSMadeEasyRecords.mockResolvedValueOnce([]);
    requestPost.mockResolvedValueOnce({ data: {} });

    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.DNSMadeEasy].upsertCnameRecord(conn, RECORD, deps);
    expect(requestPost).toHaveBeenCalledWith(
      expect.stringContaining("/V2.0/dns/managed/zone-1/records"),
      expect.objectContaining({
        name: "_abc123.app",
        type: "CNAME",
        value: "def456.comodoca.com."
      }),
      expect.anything()
    );

    listDNSMadeEasyRecords.mockResolvedValueOnce([{ id: 99, name: "_abc123.app", value: "def456.comodoca.com." }]);
    requestDelete.mockResolvedValueOnce({ data: {} });
    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.DNSMadeEasy].deleteCnameRecord(conn, RECORD, deps);
    expect(requestDelete).toHaveBeenCalledWith(
      expect.stringContaining("/V2.0/dns/managed/zone-1/records/99"),
      expect.anything()
    );
  });

  test("Azure DNS upserts CNAMERecord and ignores 404 on delete", async () => {
    const deps = makeDeps();
    const zoneId = "/subscriptions/s/resourceGroups/rg/providers/Microsoft.Network/dnszones/example.com";
    const record = { ...RECORD, zoneId };
    requestGet.mockRejectedValueOnce(notFoundAxios());
    requestPut.mockResolvedValueOnce({ data: {} });

    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.AzureDNS].upsertCnameRecord(makeConn(), record, deps);
    expect(requestPut).toHaveBeenCalledWith(
      expect.stringContaining("/CNAME/_abc123.app?api-version="),
      expect.objectContaining({
        properties: expect.objectContaining({ CNAMERecord: { cname: "def456.comodoca.com" } }) as unknown
      }),
      expect.anything()
    );

    requestGet.mockRejectedValueOnce(notFoundAxios());
    await expect(
      DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.AzureDNS].deleteCnameRecord(makeConn(), record, deps)
    ).resolves.toBeUndefined();
    expect(requestDelete).not.toHaveBeenCalled();
  });

  test("PowerDNS replaces RRset on upsert and deletes only when target matches", async () => {
    const deps = makeDeps();
    patchPowerDnsZoneRrsets.mockResolvedValue(undefined);

    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.PowerDns].upsertCnameRecord(makeConn(), RECORD, deps);
    expect(patchPowerDnsZoneRrsets).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        zoneId: "zone-1.",
        rrsets: [
          expect.objectContaining({
            name: "_abc123.app.example.com.",
            type: "CNAME",
            changetype: "REPLACE",
            records: [{ content: "def456.comodoca.com.", disabled: false }]
          })
        ]
      }),
      expect.anything()
    );

    getPowerDnsZoneRrset.mockResolvedValueOnce({
      records: [{ content: "def456.comodoca.com.", disabled: false }]
    });
    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.PowerDns].deleteCnameRecord(makeConn(), RECORD, deps);
    expect(patchPowerDnsZoneRrsets).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        zoneId: "zone-1.",
        rrsets: [{ name: "_abc123.app.example.com.", type: "CNAME", changetype: "DELETE" }]
      }),
      expect.anything()
    );
  });

  test("GCP Cloud DNS creates change with additions and deletes matching CNAME", async () => {
    const deps = makeDeps();
    const record = { ...RECORD, zoneId: "projects/my-proj/managedZones/my-zone" };
    requestGet.mockRejectedValueOnce(notFoundAxios());
    requestPost.mockResolvedValueOnce({ data: {} });

    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.GcpCloudDns].upsertCnameRecord(makeConn(), record, deps);
    expect(requestPost).toHaveBeenCalledWith(
      expect.stringContaining("/projects/my-proj/managedZones/my-zone/changes"),
      expect.objectContaining({
        additions: [
          expect.objectContaining({
            name: "_abc123.app.example.com.",
            type: "CNAME",
            rrdatas: ["def456.comodoca.com."]
          })
        ]
      }),
      expect.anything()
    );

    requestGet.mockResolvedValueOnce({
      data: {
        name: "_abc123.app.example.com.",
        type: "CNAME",
        ttl: 60,
        rrdatas: ["def456.comodoca.com."]
      }
    });
    requestPost.mockResolvedValueOnce({ data: {} });
    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.GcpCloudDns].deleteCnameRecord(makeConn(), record, deps);
    expect(requestPost).toHaveBeenLastCalledWith(
      expect.stringContaining("/changes"),
      expect.objectContaining({ deletions: expect.any(Array) as unknown }),
      expect.anything()
    );
  });

  test("GCP Cloud DNS retries a 409 conflict on the change and then succeeds", async () => {
    const deps = makeDeps();
    const record = { ...RECORD, zoneId: "projects/my-proj/managedZones/my-zone" };
    requestPost.mockClear();
    requestGet.mockRejectedValueOnce(notFoundAxios()).mockRejectedValueOnce(notFoundAxios());
    requestPost.mockRejectedValueOnce(statusAxios(409)).mockResolvedValueOnce({ data: {} });

    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.GcpCloudDns].upsertCnameRecord(makeConn(), record, deps);
    expect(requestPost).toHaveBeenCalledTimes(2);
  });

  test("GCP Cloud DNS upsert makes no change when the CNAME already points to the target", async () => {
    const deps = makeDeps();
    const record = { ...RECORD, zoneId: "projects/my-proj/managedZones/my-zone" };
    requestPost.mockClear();
    requestGet.mockResolvedValueOnce({
      data: { name: "_abc123.app.example.com.", type: "CNAME", ttl: 60, rrdatas: ["def456.comodoca.com."] }
    });

    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.GcpCloudDns].upsertCnameRecord(makeConn(), record, deps);
    expect(requestPost).not.toHaveBeenCalled();
  });

  test("GCP Cloud DNS delete makes no change when the CNAME points elsewhere", async () => {
    const deps = makeDeps();
    const record = { ...RECORD, zoneId: "projects/my-proj/managedZones/my-zone" };
    requestPost.mockClear();
    requestGet.mockResolvedValueOnce({
      data: { name: "_abc123.app.example.com.", type: "CNAME", ttl: 60, rrdatas: ["other.example.net."] }
    });

    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.GcpCloudDns].deleteCnameRecord(makeConn(), record, deps);
    expect(requestPost).not.toHaveBeenCalled();
  });

  test("UltraDNS creates CNAME when missing and deletes matching target", async () => {
    const deps = makeDeps();
    ultraDnsGet.mockRejectedValueOnce(notFoundAxios());
    ultraDnsPost.mockResolvedValueOnce({ data: {} });

    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.UltraDNS].upsertCnameRecord(makeConn(), RECORD, deps);
    expect(ultraDnsPost).toHaveBeenCalledWith(
      expect.stringContaining("/zones/example.com./rrsets/CNAME/"),
      expect.objectContaining({ rdata: ["def456.comodoca.com."] }),
      expect.anything()
    );

    ultraDnsGet.mockResolvedValueOnce({ data: { rrSets: [{ rdata: ["def456.comodoca.com."] }] } });
    ultraDnsDelete.mockResolvedValueOnce({ data: {} });
    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.UltraDNS].deleteCnameRecord(makeConn(), RECORD, deps);
    expect(ultraDnsDelete).toHaveBeenCalledWith(
      expect.stringContaining("/zones/example.com./rrsets/CNAME/"),
      expect.anything()
    );
  });

  test("RFC 2136 delegates upsert and delete to updateCnameRecord", async () => {
    const deps = makeDeps();
    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.Rfc2136].upsertCnameRecord(makeConn(), RECORD, deps);
    expect(updateCnameRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        zone: "example.com",
        name: "_abc123.app.example.com",
        target: "def456.comodoca.com",
        action: "add"
      })
    );

    await DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.Rfc2136].deleteCnameRecord(makeConn(), RECORD, deps);
    expect(updateCnameRecord).toHaveBeenLastCalledWith(
      expect.objectContaining({
        zone: "example.com",
        name: "_abc123.app.example.com",
        target: "def456.comodoca.com",
        action: "delete"
      })
    );
  });

  test("RFC 2136 rejects when the delete fails so the cleanup can retry it", async () => {
    updateCnameRecord.mockRejectedValueOnce(new Error("REFUSED"));
    await expect(
      DNS_CNAME_RECORD_PROVIDERS[AcmeDnsProvider.Rfc2136].deleteCnameRecord(makeConn(), RECORD, makeDeps())
    ).rejects.toThrow("REFUSED");
  });
});
