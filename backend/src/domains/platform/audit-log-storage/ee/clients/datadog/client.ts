import type { RawAxiosRequestHeaders } from "axios";

import type { TStreamEventPayload } from "../../../ce/services/dependencies";
import { LogProvider } from "../../models/audit-log-stream";
import { TDatadogCredentials } from "../../models/providers/datadog-credentials";
import { LOG_PROVIDER_NAMES } from "../../models/providers/provider-names";
import type { TLogStreamCredentials, TLogStreamProviderClient } from "../../services/dependencies";
import { AUDIT_LOG_STREAM_BATCH_TIMEOUT, hostOf, LogStreamHttp } from "../log-stream-http";

const asDatadogCredentials = (credentials: TLogStreamCredentials) => credentials as TDatadogCredentials;

const headersOf = ({ token }: TDatadogCredentials): RawAxiosRequestHeaders => ({
  "Content-Type": "application/json",
  "DD-API-KEY": token
});

export class DatadogClient implements TLogStreamProviderClient {
  readonly option = { name: LOG_PROVIDER_NAMES[LogProvider.Datadog], provider: LogProvider.Datadog };

  readonly batchLimit = { maxLogs: 900, maxBytes: 4 * 1024 * 1024 };

  constructor(
    private readonly http: LogStreamHttp,
    private readonly siteUrl: string | undefined,
    private readonly nodeEnv: string | undefined
  ) {}

  async validateCredentials(credentials: TLogStreamCredentials): Promise<TLogStreamCredentials> {
    const datadog = asDatadogCredentials(credentials);
    await this.http.testSend(this.option.name, datadog.url, this.toDatadogEvent({ ping: "ok" }), headersOf(datadog));
    return credentials;
  }

  async sendBatch(credentials: TLogStreamCredentials, events: TStreamEventPayload[]): Promise<void> {
    if (events.length === 0) return;
    const datadog = asDatadogCredentials(credentials);
    await this.http.post(
      datadog.url,
      events.map((event) => this.toDatadogEvent(event)),
      { headers: headersOf(datadog), timeout: AUDIT_LOG_STREAM_BATCH_TIMEOUT }
    );
  }

  // eslint-disable-next-line class-methods-use-this
  destinationHost(credentials: TLogStreamCredentials): string {
    return hostOf(asDatadogCredentials(credentials).url);
  }

  private toDatadogEvent(event: Record<string, unknown>) {
    return {
      ...event,
      hostname: new URL(this.siteUrl || "http://infisical").hostname,
      ddsource: "infisical",
      service: "infisical",
      ddtags: `env:${this.nodeEnv || "unknown"}`
    };
  }
}
