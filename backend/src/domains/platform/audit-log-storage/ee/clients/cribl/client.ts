import type { RawAxiosRequestHeaders } from "axios";

import type { TStreamEventPayload } from "../../../ce/services/dependencies";
import { LogProvider } from "../../models/audit-log-stream";
import { TCriblCredentials } from "../../models/providers/cribl-credentials";
import { LOG_PROVIDER_NAMES } from "../../models/providers/provider-names";
import type { TLogStreamCredentials, TLogStreamProviderClient } from "../../services/dependencies";
import { AUDIT_LOG_STREAM_BATCH_TIMEOUT, AUDIT_LOG_STREAM_TIMEOUT, hostOf, LogStreamHttp } from "../log-stream-http";

const asCriblCredentials = (credentials: TLogStreamCredentials) => credentials as TCriblCredentials;

const headersOf = ({ token }: TCriblCredentials, contentType: string): RawAxiosRequestHeaders => ({
  "Content-Type": contentType,
  Authorization: `Bearer ${token}`
});

export class CriblClient implements TLogStreamProviderClient {
  readonly option = { name: LOG_PROVIDER_NAMES[LogProvider.Cribl], provider: LogProvider.Cribl };

  readonly batchLimit = { maxLogs: 900, maxBytes: 4 * 1024 * 1024 };

  constructor(private readonly http: LogStreamHttp) {}

  async validateCredentials(credentials: TLogStreamCredentials): Promise<TLogStreamCredentials> {
    const cribl = asCriblCredentials(credentials);
    await this.http.testSend(
      this.option.name,
      cribl.url,
      JSON.stringify({ ping: "ok" }),
      headersOf(cribl, "application/json")
    );
    return credentials;
  }

  // A batch is newline-delimited JSON, which Cribl's HTTP source ingests.
  async sendBatch(credentials: TLogStreamCredentials, events: TStreamEventPayload[]): Promise<void> {
    if (events.length === 0) return;
    const cribl = asCriblCredentials(credentials);
    await this.http.post(cribl.url, events.map((event) => JSON.stringify(event)).join("\n"), {
      headers: headersOf(cribl, "application/x-ndjson"),
      timeout: AUDIT_LOG_STREAM_BATCH_TIMEOUT
    });
  }

  async sendOne(credentials: TLogStreamCredentials, event: TStreamEventPayload): Promise<void> {
    const cribl = asCriblCredentials(credentials);
    await this.http.post(cribl.url, JSON.stringify(event), {
      headers: headersOf(cribl, "application/json"),
      timeout: AUDIT_LOG_STREAM_TIMEOUT
    });
  }

  // eslint-disable-next-line class-methods-use-this
  destinationHost(credentials: TLogStreamCredentials): string {
    return hostOf(asCriblCredentials(credentials).url);
  }
}
