import type { RawAxiosRequestHeaders } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";

import type { TStreamEventPayload } from "../../../ce/services/dependencies";
import { LogProvider } from "../../models/audit-log-stream";
import { LOG_PROVIDER_NAMES } from "../../models/providers/provider-names";
import { SPLUNK_DEFAULT_HEC_PORT, TSplunkCredentials } from "../../models/providers/splunk-credentials";
import type { TLogStreamCredentials, TLogStreamProviderClient } from "../../services/dependencies";
import { AUDIT_LOG_STREAM_BATCH_TIMEOUT, LogStreamHttp } from "../log-stream-http";

const asSplunkCredentials = (credentials: TLogStreamCredentials) => credentials as TSplunkCredentials;

// The instant Splunk should report the event at. Delivery can lag the event by minutes (retry backoff) or by months
// during a backfill, so stamping the send time would misdate the record. The send time stands in only for a payload
// with no usable createdAt.
const eventTimestamp = (event: { createdAt?: Date | string | null }): Date => {
  if (!event.createdAt) return new Date();
  const createdAt = new Date(event.createdAt);
  return Number.isNaN(createdAt.getTime()) ? new Date() : createdAt;
};

const collectorUrl = ({ hostname, port }: TSplunkCredentials) => {
  let parsedHostname: string;
  try {
    parsedHostname = new URL(`https://${hostname}`).hostname;
  } catch (error) {
    throw new RuleViolationError({
      message: `Invalid Splunk hostname provided: ${(error as Error).message}`,
      cause: error
    });
  }
  return `https://${parsedHostname}:${port ?? SPLUNK_DEFAULT_HEC_PORT}/services/collector/event`;
};

const headersOf = ({ token }: TSplunkCredentials): RawAxiosRequestHeaders => ({
  "Content-Type": "application/json",
  Authorization: `Splunk ${token}`
});

// Splunk's HTTP Event Collector.
export class SplunkClient implements TLogStreamProviderClient {
  readonly option = { name: LOG_PROVIDER_NAMES[LogProvider.Splunk], provider: LogProvider.Splunk };

  readonly batchLimit = { maxLogs: 400, maxBytes: 700 * 1024 };

  constructor(
    private readonly http: LogStreamHttp,
    private readonly siteUrl: string | undefined
  ) {}

  async validateCredentials(credentials: TLogStreamCredentials): Promise<TLogStreamCredentials> {
    const splunk = asSplunkCredentials(credentials);
    await this.http.testSend(
      this.option.name,
      collectorUrl(splunk),
      this.toHecEvent({ ping: "ok" }),
      headersOf(splunk)
    );
    return credentials;
  }

  // The port is optional, so an update that leaves it out keeps the stream's port rather than falling back to the
  // default HEC port.
  // eslint-disable-next-line class-methods-use-this
  async restoreMaskedValues(
    credentials: TLogStreamCredentials,
    readStored: () => Promise<TLogStreamCredentials>
  ): Promise<TLogStreamCredentials> {
    if (asSplunkCredentials(credentials).port !== undefined) return credentials;
    const stored = asSplunkCredentials(await readStored());
    return { ...credentials, port: stored.port };
  }

  async sendBatch(credentials: TLogStreamCredentials, events: TStreamEventPayload[]): Promise<void> {
    if (events.length === 0) return;
    const splunk = asSplunkCredentials(credentials);
    // HEC takes several events as concatenated JSON objects, which is not itself JSON. Axios' default transform
    // re-stringifies a JSON-typed string body it cannot parse, wrapping the batch in one quoted string HEC rejects, so
    // the body goes out as built.
    const body = events.map((event) => JSON.stringify(this.toHecEvent(event))).join("");
    await this.http.post(collectorUrl(splunk), body, {
      headers: headersOf(splunk),
      timeout: AUDIT_LOG_STREAM_BATCH_TIMEOUT,
      transformRequest: [(data: unknown) => data]
    });
  }

  // eslint-disable-next-line class-methods-use-this
  destinationHost(credentials: TLogStreamCredentials): string {
    return asSplunkCredentials(credentials).hostname;
  }

  private toHecEvent(event: Record<string, unknown> & { createdAt?: Date | string }) {
    return {
      time: eventTimestamp(event).getTime() / 1000,
      ...(this.siteUrl && { host: new URL(this.siteUrl).host }),
      source: "infisical",
      sourcetype: "_json",
      event
    };
  }
}
