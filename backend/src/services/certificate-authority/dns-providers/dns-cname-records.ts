import { isAxiosError } from "axios";

import { request } from "@app/lib/config/request";
import { normalizeDnsName } from "@app/lib/dns-update";
import { logger } from "@app/lib/logger";
import { TAppConnection } from "@app/services/app-connection/app-connection-types";
import { TAwsConnection } from "@app/services/app-connection/aws/aws-connection-types";
import {
  getAzureDnsConnectionAccessToken,
  validateAzureDnsZoneResourceId
} from "@app/services/app-connection/azure-dns/azure-dns-connection-fns";
import { TAzureDnsConnection } from "@app/services/app-connection/azure-dns/azure-dns-connection-types";
import {
  getCloudflareErrorMessage,
  paginateCloudflare
} from "@app/services/app-connection/cloudflare/cloudflare-connection-fns";
import { TCloudflareConnection } from "@app/services/app-connection/cloudflare/cloudflare-connection-types";
import {
  getDNSMadeEasyUrl,
  listDNSMadeEasyRecords,
  makeDNSMadeEasyAuthHeaders
} from "@app/services/app-connection/dns-made-easy/dns-made-easy-connection-fns";
import { TDNSMadeEasyConnection } from "@app/services/app-connection/dns-made-easy/dns-made-easy-connection-types";
import { TGcpConnection } from "@app/services/app-connection/gcp/gcp-connection-types";
import {
  getPowerDnsZoneRrset,
  patchPowerDnsZoneRrsets,
  POWERDNS_REQUEST_TIMEOUT_MS
} from "@app/services/app-connection/powerdns/powerdns-connection-fns";
import {
  TPowerDnsConnection,
  TPowerDnsConnectionConfig
} from "@app/services/app-connection/powerdns/powerdns-connection-types";
import {
  executeWithRfc2136Client,
  getRfc2136ErrorMessage,
  TRfc2136Connection
} from "@app/services/app-connection/rfc2136";
import {
  getUltraDNSAccessToken,
  getUltraDNSErrorMessage,
  getUltraDNSUrl,
  ULTRADNS_REQUEST_TIMEOUT_MS,
  ultraDNSSingleAttemptRequest
} from "@app/services/app-connection/ultradns/ultradns-connection-fns";
import { TUltraDNSConnection } from "@app/services/app-connection/ultradns/ultradns-connection-types";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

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
      const { apiToken } = (connection as TCloudflareConnection).credentials;
      const normalizedFqdn = normalizeDnsName(fqdn);
      const normalizedTarget = normalizeDnsName(target);
      const baseUrl = `${IntegrationUrls.CLOUDFLARE_API_URL}/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records`;
      const headers = {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
        Accept: "application/json"
      };
      try {
        const existingRecords = await paginateCloudflare<{ id: string; content: string }>(baseUrl, {
          apiToken,
          params: { type: "CNAME", name: normalizedFqdn }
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
          await request.put(`${baseUrl}/${encodeURIComponent(existingRecords[0].id)}`, payload, {
            headers,
            signal: abortSignal,
            timeout: REQUEST_TIMEOUT_MS
          });
          return;
        }
        await request.post(baseUrl, payload, { headers, signal: abortSignal, timeout: REQUEST_TIMEOUT_MS });
      } catch (error) {
        throw new Error(getCloudflareErrorMessage(error));
      }
    },
    deleteCnameRecord: async (connection, { zoneId, fqdn, target }) => {
      const { apiToken } = (connection as TCloudflareConnection).credentials;
      const normalizedFqdn = normalizeDnsName(fqdn);
      const normalizedTarget = normalizeDnsName(target);
      const baseUrl = `${IntegrationUrls.CLOUDFLARE_API_URL}/client/v4/zones/${encodeURIComponent(zoneId)}/dns_records`;
      try {
        const existingRecords = await paginateCloudflare<{ id: string; content: string }>(baseUrl, {
          apiToken,
          params: { type: "CNAME", name: normalizedFqdn }
        });
        const match = existingRecords.find((rec) => isSameHost(rec.content, normalizedTarget));
        if (!match) return;
        await request.delete(`${baseUrl}/${encodeURIComponent(match.id)}`, {
          headers: { Authorization: `Bearer ${apiToken}`, Accept: "application/json" },
          timeout: REQUEST_TIMEOUT_MS
        });
      } catch (error) {
        throw new Error(getCloudflareErrorMessage(error));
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
        const existingRecords = await listDNSMadeEasyRecords(dmeConnection, {
          zoneId: record.zoneId,
          type: "CNAME",
          name
        });
        if (existingRecords.some((rec) => isSameHost(rec.value, targetFqdn))) return;

        for (const existing of existingRecords) {
          // eslint-disable-next-line no-await-in-loop
          await request.delete(
            getDNSMadeEasyUrl(`/V2.0/dns/managed/${encodeURIComponent(record.zoneId)}/records/${existing.id}`),
            {
              headers: { ...makeDNSMadeEasyAuthHeaders(apiKey, secretKey), Accept: "application/json" },
              signal: abortSignal,
              timeout: REQUEST_TIMEOUT_MS
            }
          );
        }

        await request.post(
          getDNSMadeEasyUrl(`/V2.0/dns/managed/${encodeURIComponent(record.zoneId)}/records`),
          {
            type: "CNAME",
            name,
            value: targetFqdn,
            ttl: CNAME_RECORD_TTL_SECONDS
          },
          {
            headers: {
              ...makeDNSMadeEasyAuthHeaders(apiKey, secretKey),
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
      const existingRecords = await listDNSMadeEasyRecords(dmeConnection, {
        zoneId: record.zoneId,
        type: "CNAME",
        name
      });
      const match = existingRecords.find((rec) => isSameHost(rec.value, record.target));
      if (!match) return;
      await request.delete(
        getDNSMadeEasyUrl(`/V2.0/dns/managed/${encodeURIComponent(record.zoneId)}/records/${match.id}`),
        {
          headers: { ...makeDNSMadeEasyAuthHeaders(apiKey, secretKey), Accept: "application/json" },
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
            const accessToken = await getAzureDnsConnectionAccessToken(azureConnection, oidcIssuerService);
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
          const accessToken = await getAzureDnsConnectionAccessToken(azureConnection, oidcIssuerService);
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
    upsertCnameRecord: async (connection, record, { gatewayV2Service, gatewayPoolService, keyStore, abortSignal }) => {
      const powerDnsConnection = connection as TPowerDnsConnection;
      const config = powerDnsConnection as unknown as TPowerDnsConnectionConfig;
      const name = toFqdn(record.fqdn);
      const zoneId = toFqdn(record.zoneId);
      const targetFqdn = toFqdn(record.target);
      const gatewayDeps = { gatewayV2Service, gatewayPoolService };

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
          const existing = await getPowerDnsZoneRrset(config, { zoneId, name, type: "CNAME" }, gatewayDeps);
          if (existing?.records?.some((entry) => isSameHost(entry.content, targetFqdn))) return;
          await patchPowerDnsZoneRrsets(
            config,
            {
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
            },
            gatewayDeps
          );
        }
      );
    },
    deleteCnameRecord: async (connection, record, { gatewayV2Service, gatewayPoolService, keyStore }) => {
      const powerDnsConnection = connection as TPowerDnsConnection;
      const config = powerDnsConnection as unknown as TPowerDnsConnectionConfig;
      const name = toFqdn(record.fqdn);
      const zoneId = toFqdn(record.zoneId);
      const targetFqdn = toFqdn(record.target);
      const gatewayDeps = { gatewayV2Service, gatewayPoolService };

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
          const existing = await getPowerDnsZoneRrset(config, { zoneId, name, type: "CNAME" }, gatewayDeps);
          if (!existing?.records?.some((entry) => isSameHost(entry.content, targetFqdn))) return;
          await patchPowerDnsZoneRrsets(
            config,
            { zoneId, rrsets: [{ name, type: "CNAME", changetype: "DELETE" }] },
            gatewayDeps
          );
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
    upsertCnameRecord: async (connection, record, { gatewayV2Service, gatewayPoolService, abortSignal }) => {
      const rfcConnection = connection as TRfc2136Connection;
      try {
        await executeWithRfc2136Client(
          rfcConnection,
          { gatewayV2Service, gatewayPoolService },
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
        throw new Error(getRfc2136ErrorMessage(error, rfcConnection.credentials.tsigSecret));
      }
    },
    deleteCnameRecord: async (connection, record, { gatewayV2Service, gatewayPoolService }) => {
      const rfcConnection = connection as TRfc2136Connection;
      try {
        await executeWithRfc2136Client(rfcConnection, { gatewayV2Service, gatewayPoolService }, async (client) => {
          await client.updateCnameRecord({
            zone: normalizeDnsName(record.zoneName),
            name: normalizeDnsName(record.fqdn),
            target: normalizeDnsName(record.target),
            ttl: CNAME_RECORD_TTL_SECONDS,
            action: "delete"
          });
        });
      } catch (error) {
        logger.warn(
          { zoneName: record.zoneName, fqdn: record.fqdn, err: error },
          `Failed to delete RFC 2136 CNAME record: ${getRfc2136ErrorMessage(error, rfcConnection.credentials.tsigSecret)}`
        );
      }
    }
  },
  [AcmeDnsProvider.UltraDNS]: {
    upsertCnameRecord: async (connection, record, { keyStore, abortSignal }) => {
      const ultraConnection = connection as TUltraDNSConnection;
      const { username, password, environment } = ultraConnection.credentials;
      const zoneId = toFqdn(record.zoneName);
      const name = toFqdn(record.fqdn);
      const targetFqdn = toFqdn(record.target);
      const url = getUltraDNSUrl(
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
            const accessToken = await getUltraDNSAccessToken(
              environment,
              username,
              password,
              ultraDNSSingleAttemptRequest
            );
            const headers = {
              Authorization: `Bearer ${accessToken}`,
              "Content-Type": "application/json",
              Accept: "application/json"
            };
            let existing: string[] = [];
            try {
              const { data } = await ultraDNSSingleAttemptRequest.get<{ rrSets?: { rdata?: string[] }[] }>(url, {
                headers
              });
              existing = data.rrSets?.[0]?.rdata ?? [];
            } catch (error) {
              if (!isAxiosError(error) || error.response?.status !== 404) throw error;
            }
            if (existing.some((entry) => isSameHost(entry, targetFqdn))) return;
            const body = { ttl: CNAME_RECORD_TTL_SECONDS, rdata: [targetFqdn] };
            if (existing.length > 0) {
              await ultraDNSSingleAttemptRequest.put(url, body, { headers });
            } else {
              await ultraDNSSingleAttemptRequest.post(url, body, { headers });
            }
          }
        );
      } catch (error) {
        throw new Error(`Failed to upsert UltraDNS CNAME record '${name}': ${getUltraDNSErrorMessage(error)}`);
      }
    },
    deleteCnameRecord: async (connection, record, { keyStore }) => {
      const ultraConnection = connection as TUltraDNSConnection;
      const { username, password, environment } = ultraConnection.credentials;
      const zoneId = toFqdn(record.zoneName);
      const name = toFqdn(record.fqdn);
      const targetFqdn = toFqdn(record.target);
      const url = getUltraDNSUrl(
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
            const accessToken = await getUltraDNSAccessToken(
              environment,
              username,
              password,
              ultraDNSSingleAttemptRequest
            );
            const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };
            let existing: string[] = [];
            try {
              const { data } = await ultraDNSSingleAttemptRequest.get<{ rrSets?: { rdata?: string[] }[] }>(url, {
                headers
              });
              existing = data.rrSets?.[0]?.rdata ?? [];
            } catch (error) {
              if (isAxiosError(error) && error.response?.status === 404) return;
              throw error;
            }
            if (!existing.some((entry) => isSameHost(entry, targetFqdn))) return;
            await ultraDNSSingleAttemptRequest.delete(url, { headers });
          }
        );
      } catch (error) {
        throw new Error(`Failed to delete UltraDNS CNAME record '${name}': ${getUltraDNSErrorMessage(error)}`);
      }
    }
  }
};
