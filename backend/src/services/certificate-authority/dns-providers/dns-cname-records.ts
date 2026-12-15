import { isAxiosError } from "axios";

import {
  TAppConnection,
  TAwsConnection,
  AzureDnsClient,
  validateAzureDnsZoneResourceId,
  TAzureDnsConnection,
  CloudflareClient,
  cloudflareErrorMessage,
  TCloudflareConnection,
  DnsMadeEasyClient,
  dnsMadeEasyAuthHeaders,
  dnsMadeEasyUrl,
  TDNSMadeEasyConnection,
  TGcpConnection,
  PowerDnsClient,
  POWERDNS_REQUEST_TIMEOUT_MS,
  TPowerDnsConnection,
  TPowerDnsConnectionConfig,
  Rfc2136Client,
  rfc2136ErrorMessage,
  TRfc2136Connection,
  UltraDnsClient,
  ultraDnsErrorMessage,
  ultraDnsUrl,
  ULTRADNS_REQUEST_TIMEOUT_MS,
  ultraDnsSingleAttemptRequest,
  TUltraDNSConnection
} from "@app/domains/platform/app-connections/ce/module";
import { request } from "@app/lib/config/request";
import { normalizeDnsName } from "@app/lib/dns-update";

import { AcmeDnsProvider } from "../acme/acme-certificate-authority-enums";
import { withDnsRecordLock } from "../acme/dns-providers/dns-record-lock";
import { applyGcpRecordChange, validateGcpCloudDnsZone } from "../acme/dns-providers/gcp-cloud-dns";
import { TDnsTxtRecordProviderDeps } from "./dns-txt-records";
import { route53DeleteRecord, route53UpsertRecord } from "./route53";

const CNAME_RECORD_TTL_SECONDS = 60;
const REQUEST_TIMEOUT_MS = 30_000;
const AZURE_RECORD_LOCK_TTL_MS = 60_000;
const POWERDNS_RECORD_LOCK_TTL_MS = POWERDNS_REQUEST_TIMEOUT_MS * 2 + 30_000;
const ULTRADNS_RECORD_LOCK_TTL_MS = ULTRADNS_REQUEST_TIMEOUT_MS * 4 + 30_000;

export type TDnsCnameRecord = {
  zoneId: string;
  zoneName: string;
  fqdn: string;
  target: string;
};

type TDnsCnameWriteDeps = TDnsTxtRecordProviderDeps & { abortSignal?: AbortSignal };

type TDnsCnameRecordProvider = {
  upsertCnameRecord: (connection: TAppConnection, record: TDnsCnameRecord, deps: TDnsCnameWriteDeps) => Promise<void>;
  deleteCnameRecord: (
    connection: TAppConnection,
    record: TDnsCnameRecord,
    deps: TDnsTxtRecordProviderDeps
  ) => Promise<void>;
};

const toFqdn = (name: string) => {
  const normalized = normalizeDnsName(name);
  return `${normalized}.`;
};

const toRelativeName = ({ fqdn, zoneName }: Pick<TDnsCnameRecord, "fqdn" | "zoneName">) => {
  const normalizedFqdn = normalizeDnsName(fqdn);
  const normalizedZone = normalizeDnsName(zoneName);
  const suffix = `.${normalizedZone}`;
  if (!normalizedFqdn.endsWith(suffix)) {
    throw new Error(`DNS record '${normalizedFqdn}' is not inside zone '${normalizedZone}'.`);
  }
  return normalizedFqdn.slice(0, -suffix.length);
};

const isSameHost = (a: string | undefined, b: string | undefined) =>
  Boolean(a && b && normalizeDnsName(a) === normalizeDnsName(b));

const getProviderApiErrorMessage = (providerName: string, error: unknown): string => {
  if (isAxiosError(error)) {
    const data = error.response?.data as { error?: { message?: string } | string[] } | undefined;
    if (Array.isArray(data?.error) && typeof data.error[0] === "string" && data.error[0].trim()) {
      return `${providerName}: ${data.error[0]}`;
    }
    if (!Array.isArray(data?.error) && typeof data?.error?.message === "string" && data.error.message.trim()) {
      return `${providerName}: ${data.error.message}`;
    }
  }
  return error instanceof Error ? error.message : String(error);
};

type TAzureCnameRecordSet = {
  etag?: string;
  properties?: { TTL?: number; metadata?: Record<string, string>; CNAMERecord?: { cname?: string } };
};

export const DNS_CNAME_RECORD_PROVIDERS: Record<AcmeDnsProvider, TDnsCnameRecordProvider> = {
  [AcmeDnsProvider.Route53]: {
    upsertCnameRecord: async (connection, { zoneId, fqdn, target }, { instanceConfigService }) => {
      await route53UpsertRecord(
        connection as TAwsConnection,
        zoneId,
        {
          name: toFqdn(fqdn),
          type: "CNAME",
          value: toFqdn(target),
          ttl: CNAME_RECORD_TTL_SECONDS
        },
        instanceConfigService
      );
    },
    deleteCnameRecord: async (connection, { zoneId, fqdn, target }, { instanceConfigService }) => {
      try {
        await route53DeleteRecord(
          connection as TAwsConnection,
          zoneId,
          {
            name: toFqdn(fqdn),
            type: "CNAME",
            value: toFqdn(target),
            ttl: CNAME_RECORD_TTL_SECONDS
          },
          instanceConfigService
        );
      } catch (error) {
        if (error instanceof Error && error.name === "InvalidChangeBatch") {
          return;
        }
        throw error;
      }
    }
  },
  [AcmeDnsProvider.Cloudflare]: {
    upsertCnameRecord: async (connection, { zoneId, fqdn, target }, { abortSignal }) => {
      const client = new CloudflareClient(connection as TCloudflareConnection);
      const normalizedFqdn = normalizeDnsName(fqdn);
      const normalizedTarget = normalizeDnsName(target);
      try {
        const existingRecords = await client.listDnsRecords<{ id: string; content: string }>(zoneId, {
          type: "CNAME",
          name: normalizedFqdn
        });
        if (existingRecords.some((rec) => isSameHost(rec.content, normalizedTarget))) return;

        const payload = {
          type: "CNAME",
          name: normalizedFqdn,
          content: normalizedTarget,
          ttl: CNAME_RECORD_TTL_SECONDS,
          proxied: false
        };
        if (existingRecords.length > 0) {
          await client.updateDnsRecord(zoneId, existingRecords[0].id, payload, {
            signal: abortSignal,
            timeout: REQUEST_TIMEOUT_MS
          });
          return;
        }
        await client.createDnsRecord(zoneId, payload, { signal: abortSignal, timeout: REQUEST_TIMEOUT_MS });
      } catch (error) {
        throw new Error(cloudflareErrorMessage(error));
      }
    },
    deleteCnameRecord: async (connection, { zoneId, fqdn, target }) => {
      const client = new CloudflareClient(connection as TCloudflareConnection);
      const normalizedFqdn = normalizeDnsName(fqdn);
      const normalizedTarget = normalizeDnsName(target);
      try {
        const existingRecords = await client.listDnsRecords<{ id: string; content: string }>(zoneId, {
          type: "CNAME",
          name: normalizedFqdn
        });
        const match = existingRecords.find((rec) => isSameHost(rec.content, normalizedTarget));
        if (!match) return;
        await client.deleteDnsRecord(zoneId, match.id, { timeout: REQUEST_TIMEOUT_MS });
      } catch (error) {
        throw new Error(cloudflareErrorMessage(error));
      }
    }
  },
  [AcmeDnsProvider.DNSMadeEasy]: {
    upsertCnameRecord: async (connection, record, { abortSignal }) => {
      const dmeConnection = connection as TDNSMadeEasyConnection;
      const { apiKey, secretKey } = dmeConnection.credentials;
      const name = toRelativeName(record);
      const targetFqdn = toFqdn(record.target);
      try {
        const existingRecords = await new DnsMadeEasyClient(dmeConnection).listRecords({
          zoneId: record.zoneId,
          type: "CNAME",
          name
        });
        if (existingRecords.some((rec) => isSameHost(rec.value, targetFqdn))) return;

        for (const existing of existingRecords) {
          // eslint-disable-next-line no-await-in-loop
          await request.delete(
            dnsMadeEasyUrl(`/V2.0/dns/managed/${encodeURIComponent(record.zoneId)}/records/${existing.id}`),
            {
              headers: { ...dnsMadeEasyAuthHeaders(apiKey, secretKey), Accept: "application/json" },
              signal: abortSignal,
              timeout: REQUEST_TIMEOUT_MS
            }
          );
        }

        await request.post(
          dnsMadeEasyUrl(`/V2.0/dns/managed/${encodeURIComponent(record.zoneId)}/records`),
          {
            type: "CNAME",
            name,
            value: targetFqdn,
            ttl: CNAME_RECORD_TTL_SECONDS
          },
          {
            headers: {
              ...dnsMadeEasyAuthHeaders(apiKey, secretKey),
              "Content-Type": "application/json",
              Accept: "application/json"
            },
            signal: abortSignal,
            timeout: REQUEST_TIMEOUT_MS
          }
        );
      } catch (error) {
        throw new Error(getProviderApiErrorMessage("DNS Made Easy", error));
      }
    },
    deleteCnameRecord: async (connection, record) => {
      const dmeConnection = connection as TDNSMadeEasyConnection;
      const { apiKey, secretKey } = dmeConnection.credentials;
      const name = toRelativeName(record);
      const existingRecords = await new DnsMadeEasyClient(dmeConnection).listRecords({
        zoneId: record.zoneId,
        type: "CNAME",
        name
      });
      const match = existingRecords.find((rec) => isSameHost(rec.value, record.target));
      if (!match) return;
      await request.delete(
        dnsMadeEasyUrl(`/V2.0/dns/managed/${encodeURIComponent(record.zoneId)}/records/${match.id}`),
        {
          headers: { ...dnsMadeEasyAuthHeaders(apiKey, secretKey), Accept: "application/json" },
          timeout: REQUEST_TIMEOUT_MS
        }
      );
    }
  },
  [AcmeDnsProvider.AzureDNS]: {
    upsertCnameRecord: async (connection, record, { oidcIssuerService, keyStore, abortSignal }) => {
      const azureConnection = connection as TAzureDnsConnection;
      validateAzureDnsZoneResourceId(record.zoneId);
      const relativeName = toRelativeName(record);
      const normalizedTarget = normalizeDnsName(record.target);
      const recordUrl = `https://management.azure.com${record.zoneId}/CNAME/${encodeURIComponent(relativeName)}?api-version=2018-05-01`;

      try {
        await withDnsRecordLock(
          {
            providerName: "Azure DNS",
            connectionId: azureConnection.id,
            zoneId: record.zoneId,
            name: relativeName,
            lockTtlMs: AZURE_RECORD_LOCK_TTL_MS,
            abortSignal
          },
          keyStore,
          async () => {
            const accessToken = await new AzureDnsClient(azureConnection, oidcIssuerService).getAccessToken();
            const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };
            let existing: TAzureCnameRecordSet | undefined;
            try {
              existing = (
                await request.get<TAzureCnameRecordSet>(recordUrl, {
                  headers,
                  timeout: REQUEST_TIMEOUT_MS,
                  signal: abortSignal
                })
              ).data;
            } catch (error) {
              if (!isAxiosError(error) || error.response?.status !== 404) throw error;
            }
            if (isSameHost(existing?.properties?.CNAMERecord?.cname, normalizedTarget)) return;

            await request.put(
              recordUrl,
              {
                properties: {
                  ...(existing?.properties?.metadata ? { metadata: existing.properties.metadata } : {}),
                  TTL: existing?.properties?.TTL ?? CNAME_RECORD_TTL_SECONDS,
                  CNAMERecord: { cname: normalizedTarget }
                }
              },
              {
                headers: {
                  ...headers,
                  "Content-Type": "application/json",
                  ...(existing?.etag ? { "If-Match": existing.etag } : {}),
                  ...(existing ? {} : { "If-None-Match": "*" })
                },
                timeout: REQUEST_TIMEOUT_MS,
                signal: abortSignal
              }
            );
          }
        );
      } catch (error) {
        throw new Error(getProviderApiErrorMessage("Azure DNS", error));
      }
    },
    deleteCnameRecord: async (connection, record, { oidcIssuerService, keyStore }) => {
      const azureConnection = connection as TAzureDnsConnection;
      validateAzureDnsZoneResourceId(record.zoneId);
      const relativeName = toRelativeName(record);
      const normalizedTarget = normalizeDnsName(record.target);
      const recordUrl = `https://management.azure.com${record.zoneId}/CNAME/${encodeURIComponent(relativeName)}?api-version=2018-05-01`;

      await withDnsRecordLock(
        {
          providerName: "Azure DNS",
          connectionId: azureConnection.id,
          zoneId: record.zoneId,
          name: relativeName,
          lockTtlMs: AZURE_RECORD_LOCK_TTL_MS
        },
        keyStore,
        async () => {
          const accessToken = await new AzureDnsClient(azureConnection, oidcIssuerService).getAccessToken();
          const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };
          let existing: TAzureCnameRecordSet;
          try {
            existing = (await request.get<TAzureCnameRecordSet>(recordUrl, { headers, timeout: REQUEST_TIMEOUT_MS }))
              .data;
          } catch (error) {
            if (isAxiosError(error) && error.response?.status === 404) return;
            throw error;
          }
          if (!isSameHost(existing.properties?.CNAMERecord?.cname, normalizedTarget)) return;
          await request.delete(recordUrl, {
            headers: { ...headers, ...(existing.etag ? { "If-Match": existing.etag } : {}) },
            timeout: REQUEST_TIMEOUT_MS
          });
        }
      );
    }
  },
  [AcmeDnsProvider.PowerDns]: {
    upsertCnameRecord: async (
      connection,
      record,
      { gatewayConnectionService, gatewayRoutingService, keyStore, abortSignal }
    ) => {
      const powerDnsConnection = connection as TPowerDnsConnection;
      const client = new PowerDnsClient(powerDnsConnection as unknown as TPowerDnsConnectionConfig, {
        gatewayConnectionService,
        gatewayRoutingService
      });
      const name = toFqdn(record.fqdn);
      const zoneId = toFqdn(record.zoneId);
      const targetFqdn = toFqdn(record.target);

      await withDnsRecordLock(
        {
          providerName: "PowerDNS",
          connectionId: powerDnsConnection.id,
          zoneId,
          name,
          lockTtlMs: POWERDNS_RECORD_LOCK_TTL_MS,
          abortSignal
        },
        keyStore,
        async () => {
          const existing = await client.getZoneRrset({ zoneId, name, type: "CNAME" });
          if (existing?.records?.some((entry) => isSameHost(entry.content, targetFqdn))) return;
          await client.patchZoneRrsets({
            zoneId,
            rrsets: [
              {
                name,
                type: "CNAME",
                ttl: CNAME_RECORD_TTL_SECONDS,
                changetype: "REPLACE",
                records: [{ content: targetFqdn, disabled: false }]
              }
            ]
          });
        }
      );
    },
    deleteCnameRecord: async (connection, record, { gatewayConnectionService, gatewayRoutingService, keyStore }) => {
      const powerDnsConnection = connection as TPowerDnsConnection;
      const client = new PowerDnsClient(powerDnsConnection as unknown as TPowerDnsConnectionConfig, {
        gatewayConnectionService,
        gatewayRoutingService
      });
      const name = toFqdn(record.fqdn);
      const zoneId = toFqdn(record.zoneId);
      const targetFqdn = toFqdn(record.target);

      await withDnsRecordLock(
        {
          providerName: "PowerDNS",
          connectionId: powerDnsConnection.id,
          zoneId,
          name,
          lockTtlMs: POWERDNS_RECORD_LOCK_TTL_MS
        },
        keyStore,
        async () => {
          const existing = await client.getZoneRrset({ zoneId, name, type: "CNAME" });
          if (!existing?.records?.some((entry) => isSameHost(entry.content, targetFqdn))) return;
          await client.patchZoneRrsets({ zoneId, rrsets: [{ name, type: "CNAME", changetype: "DELETE" }] });
        }
      );
    }
  },
  [AcmeDnsProvider.GcpCloudDns]: {
    upsertCnameRecord: async (connection, record, deps) => {
      validateGcpCloudDnsZone(record.zoneId);
      const targetFqdn = toFqdn(record.target);

      try {
        await applyGcpRecordChange(
          connection as TGcpConnection,
          deps,
          record.zoneId,
          toFqdn(record.fqdn),
          "CNAME",
          (fqdn, existing) => {
            if (existing?.rrdatas.some((value) => isSameHost(value, targetFqdn))) return null;
            return {
              ...(existing ? { deletions: [existing] } : {}),
              additions: [{ name: fqdn, type: "CNAME", ttl: CNAME_RECORD_TTL_SECONDS, rrdatas: [targetFqdn] }]
            };
          },
          deps.keyStore,
          deps.abortSignal
        );
      } catch (error) {
        throw new Error(getProviderApiErrorMessage("Google Cloud DNS", error));
      }
    },
    deleteCnameRecord: async (connection, record, deps) => {
      validateGcpCloudDnsZone(record.zoneId);
      const targetFqdn = toFqdn(record.target);

      await applyGcpRecordChange(
        connection as TGcpConnection,
        deps,
        record.zoneId,
        toFqdn(record.fqdn),
        "CNAME",
        (_fqdn, existing) =>
          existing?.rrdatas.some((value) => isSameHost(value, targetFqdn)) ? { deletions: [existing] } : null,
        deps.keyStore
      );
    }
  },
  [AcmeDnsProvider.Rfc2136]: {
    upsertCnameRecord: async (connection, record, { gatewayConnectionService, gatewayRoutingService, abortSignal }) => {
      const rfcConnection = connection as TRfc2136Connection;
      try {
        await new Rfc2136Client(rfcConnection, { gatewayConnectionService, gatewayRoutingService }).execute(
          async (client) => {
            await client.updateCnameRecord({
              zone: normalizeDnsName(record.zoneName),
              name: normalizeDnsName(record.fqdn),
              target: normalizeDnsName(record.target),
              ttl: CNAME_RECORD_TTL_SECONDS,
              action: "add"
            });
          },
          abortSignal
        );
      } catch (error) {
        throw new Error(rfc2136ErrorMessage(error, rfcConnection.credentials.tsigSecret));
      }
    },
    deleteCnameRecord: async (connection, record, { gatewayConnectionService, gatewayRoutingService }) => {
      const rfcConnection = connection as TRfc2136Connection;
      try {
        await new Rfc2136Client(rfcConnection, { gatewayConnectionService, gatewayRoutingService }).execute(
          async (client) => {
            await client.updateCnameRecord({
              zone: normalizeDnsName(record.zoneName),
              name: normalizeDnsName(record.fqdn),
              target: normalizeDnsName(record.target),
              ttl: CNAME_RECORD_TTL_SECONDS,
              action: "delete"
            });
          }
        );
      } catch (error) {
        throw new Error(rfc2136ErrorMessage(error, rfcConnection.credentials.tsigSecret));
      }
    }
  },
  [AcmeDnsProvider.UltraDNS]: {
    upsertCnameRecord: async (connection, record, { keyStore, abortSignal }) => {
      const ultraConnection = connection as TUltraDNSConnection;
      const { environment } = ultraConnection.credentials;
      const zoneId = toFqdn(record.zoneName);
      const name = toFqdn(record.fqdn);
      const targetFqdn = toFqdn(record.target);
      const url = ultraDnsUrl(
        environment,
        `/v1/zones/${encodeURIComponent(zoneId)}/rrsets/CNAME/${encodeURIComponent(name)}`
      );

      try {
        await withDnsRecordLock(
          {
            providerName: "UltraDNS",
            connectionId: ultraConnection.id,
            zoneId,
            name,
            lockTtlMs: ULTRADNS_RECORD_LOCK_TTL_MS,
            abortSignal
          },
          keyStore,
          async () => {
            const accessToken = await new UltraDnsClient(ultraConnection).getAccessToken(ultraDnsSingleAttemptRequest);
            const headers = {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json",
              Accept: "application/json"
            };
            let existing: string[] = [];
            try {
              const { data } = await ultraDnsSingleAttemptRequest.get<{ rrSets?: { rdata?: string[] }[] }>(url, {
                headers
              });
              existing = data.rrSets?.[0]?.rdata ?? [];
            } catch (error) {
              if (!isAxiosError(error) || error.response?.status !== 404) throw error;
            }
            if (existing.some((entry) => isSameHost(entry, targetFqdn))) return;
            const body = { ttl: CNAME_RECORD_TTL_SECONDS, rdata: [targetFqdn] };
            if (existing.length > 0) {
              await ultraDnsSingleAttemptRequest.put(url, body, { headers });
            } else {
              await ultraDnsSingleAttemptRequest.post(url, body, { headers });
            }
          }
        );
      } catch (error) {
        throw new Error(`Failed to upsert UltraDNS CNAME record '${name}': ${ultraDnsErrorMessage(error)}`);
      }
    },
    deleteCnameRecord: async (connection, record, { keyStore }) => {
      const ultraConnection = connection as TUltraDNSConnection;
      const { environment } = ultraConnection.credentials;
      const zoneId = toFqdn(record.zoneName);
      const name = toFqdn(record.fqdn);
      const targetFqdn = toFqdn(record.target);
      const url = ultraDnsUrl(
        environment,
        `/v1/zones/${encodeURIComponent(zoneId)}/rrsets/CNAME/${encodeURIComponent(name)}`
      );

      try {
        await withDnsRecordLock(
          {
            providerName: "UltraDNS",
            connectionId: ultraConnection.id,
            zoneId,
            name,
            lockTtlMs: ULTRADNS_RECORD_LOCK_TTL_MS
          },
          keyStore,
          async () => {
            const accessToken = await new UltraDnsClient(ultraConnection).getAccessToken(ultraDnsSingleAttemptRequest);
            const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };
            let existing: string[] = [];
            try {
              const { data } = await ultraDnsSingleAttemptRequest.get<{ rrSets?: { rdata?: string[] }[] }>(url, {
                headers
              });
              existing = data.rrSets?.[0]?.rdata ?? [];
            } catch (error) {
              if (isAxiosError(error) && error.response?.status === 404) return;
              throw error;
            }
            if (!existing.some((entry) => isSameHost(entry, targetFqdn))) return;
            await ultraDnsSingleAttemptRequest.delete(url, { headers });
          }
        );
      } catch (error) {
        throw new Error(`Failed to delete UltraDNS CNAME record '${name}': ${ultraDnsErrorMessage(error)}`);
      }
    }
  }
};
