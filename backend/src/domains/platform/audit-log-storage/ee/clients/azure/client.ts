import type { RawAxiosRequestHeaders } from "axios";

import { request } from "@app/lib/config/request";

import type { TStreamEventPayload } from "../../../ce/services/dependencies";
import { LogProvider } from "../../models/audit-log-stream";
import { TAzureCredentials } from "../../models/providers/azure-credentials";
import { LOG_PROVIDER_NAMES } from "../../models/providers/provider-names";
import type { TLogStreamCredentials, TLogStreamProviderClient } from "../../services/dependencies";
import { AUDIT_LOG_STREAM_BATCH_TIMEOUT, hostOf, LogStreamHttp } from "../log-stream-http";

const asAzureCredentials = (credentials: TLogStreamCredentials) => credentials as TAzureCredentials;

const toAzureEvent = (event: { createdAt?: Date | string } & Record<string, unknown>) => ({
  ...event,
  TimeGenerated: (event.createdAt ? new Date(event.createdAt) : new Date()).toISOString()
});

const streamUrl = ({ dceUrl, dcrId, cltName }: TAzureCredentials) =>
  `${dceUrl}/dataCollectionRules/${dcrId}/streams/Custom-${cltName}_CL?api-version=2023-01-01`;

// Azure Monitor's Logs Ingestion API, through a data collection rule.
export class AzureClient implements TLogStreamProviderClient {
  readonly option = { name: LOG_PROVIDER_NAMES[LogProvider.Azure], provider: LogProvider.Azure };

  readonly batchLimit = { maxLogs: 400, maxBytes: 700 * 1024 };

  constructor(private readonly http: LogStreamHttp) {}

  async validateCredentials(credentials: TLogStreamCredentials): Promise<TLogStreamCredentials> {
    const azure = asAzureCredentials(credentials);
    const headers = await AzureClient.streamHeaders(azure);
    await this.http.testSend(this.option.name, streamUrl(azure), [toAzureEvent({ ping: "ok" })], headers);
    return credentials;
  }

  async sendBatch(credentials: TLogStreamCredentials, events: TStreamEventPayload[]): Promise<void> {
    if (events.length === 0) return;
    const azure = asAzureCredentials(credentials);
    const headers = await AzureClient.streamHeaders(azure);
    await this.http.post(streamUrl(azure), events.map(toAzureEvent), {
      headers,
      timeout: AUDIT_LOG_STREAM_BATCH_TIMEOUT
    });
  }

  // eslint-disable-next-line class-methods-use-this
  destinationHost(credentials: TLogStreamCredentials): string {
    return hostOf(asAzureCredentials(credentials).dceUrl);
  }

  private static async streamHeaders({
    tenantId,
    clientId,
    clientSecret
  }: TAzureCredentials): Promise<RawAxiosRequestHeaders> {
    const { data } = await request.post<{ access_token: string }>(
      `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`,
      new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope: "https://monitor.azure.com/.default"
      }),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" } }
    );
    return { "Content-Type": "application/json", Authorization: `Bearer ${data.access_token}` };
  }
}
