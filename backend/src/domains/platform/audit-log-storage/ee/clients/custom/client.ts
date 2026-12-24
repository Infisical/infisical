import type { RawAxiosRequestHeaders } from "axios";

import type { TStreamEventPayload } from "../../../ce/services/dependencies";
import { LogProvider, MASKED_CREDENTIAL_VALUE } from "../../models/audit-log-stream";
import { TCustomCredentials } from "../../models/providers/custom-credentials";
import { LOG_PROVIDER_NAMES } from "../../models/providers/provider-names";
import type { TLogStreamCredentials, TLogStreamProviderClient } from "../../services/dependencies";
import { AUDIT_LOG_STREAM_BATCH_TIMEOUT, AUDIT_LOG_STREAM_TIMEOUT, hostOf, LogStreamHttp } from "../log-stream-http";

const asCustomCredentials = (credentials: TLogStreamCredentials) => credentials as TCustomCredentials;

const headersOf = ({ headers }: TCustomCredentials): RawAxiosRequestHeaders => {
  const streamHeaders: RawAxiosRequestHeaders = { "Content-Type": "application/json" };
  headers.forEach(({ key, value }) => {
    streamHeaders[key] = value;
  });
  return streamHeaders;
};

export class CustomClient implements TLogStreamProviderClient {
  readonly option = { name: LOG_PROVIDER_NAMES[LogProvider.Custom], provider: LogProvider.Custom };

  readonly batchLimit = { maxLogs: 400, maxBytes: 700 * 1024 };

  constructor(private readonly http: LogStreamHttp) {}

  async validateCredentials(credentials: TLogStreamCredentials): Promise<TLogStreamCredentials> {
    const custom = asCustomCredentials(credentials);
    await this.http.testSend("upstream source", custom.url, { ping: "ok" }, headersOf(custom));
    return credentials;
  }

  // Reads show every header value masked, so an update sends the mask back for each header it keeps. A masked header
  // the stream no longer has a value for is dropped.
  // eslint-disable-next-line class-methods-use-this
  async restoreMaskedValues(
    credentials: TLogStreamCredentials,
    readStored: () => Promise<TLogStreamCredentials>
  ): Promise<TLogStreamCredentials> {
    const { headers } = asCustomCredentials(credentials);
    if (!Array.isArray(headers) || !headers.some((header) => header.value === MASKED_CREDENTIAL_VALUE)) {
      return credentials;
    }

    const stored = asCustomCredentials(await readStored());
    const storedValues = new Map(stored.headers.map((header) => [header.key, header.value]));
    return {
      ...credentials,
      headers: headers.flatMap((header) => {
        if (header.value !== MASKED_CREDENTIAL_VALUE) return [header];
        const value = storedValues.get(header.key);
        return value ? [{ key: header.key, value }] : [];
      })
    };
  }

  async sendBatch(credentials: TLogStreamCredentials, events: TStreamEventPayload[]): Promise<void> {
    if (events.length === 0) return;
    const custom = asCustomCredentials(credentials);
    await this.http.post(custom.url, events, { headers: headersOf(custom), timeout: AUDIT_LOG_STREAM_BATCH_TIMEOUT });
  }

  async sendOne(credentials: TLogStreamCredentials, event: TStreamEventPayload): Promise<void> {
    const custom = asCustomCredentials(credentials);
    await this.http.post(custom.url, event, { headers: headersOf(custom), timeout: AUDIT_LOG_STREAM_TIMEOUT });
  }

  // eslint-disable-next-line class-methods-use-this
  destinationHost(credentials: TLogStreamCredentials): string {
    return hostOf(asCustomCredentials(credentials).url);
  }
}
