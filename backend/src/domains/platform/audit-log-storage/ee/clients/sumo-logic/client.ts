import type { RawAxiosRequestHeaders } from "axios";

import type { TStreamEventPayload } from "../../../ce/services/dependencies";
import { LogProvider, MASKED_CREDENTIAL_VALUE } from "../../models/audit-log-stream";
import { LOG_PROVIDER_NAMES } from "../../models/providers/provider-names";
import { TSumoLogicCredentials } from "../../models/providers/sumo-logic-credentials";
import type { TLogStreamCredentials, TLogStreamProviderClient } from "../../services/dependencies";
import { AUDIT_LOG_STREAM_BATCH_TIMEOUT, hostOf, LogStreamHttp } from "../log-stream-http";

const headersOf = ({ token }: TSumoLogicCredentials, contentType: string): RawAxiosRequestHeaders => ({
  "Content-Type": contentType,
  "x-sumo-token": token
});

export class SumoLogicClient implements TLogStreamProviderClient {
  readonly option = { name: LOG_PROVIDER_NAMES[LogProvider.SumoLogic], provider: LogProvider.SumoLogic };

  readonly batchLimit = { maxLogs: 900, maxBytes: 700 * 1024 };

  constructor(private readonly http: LogStreamHttp) {}

  async validateCredentials(credentials: TLogStreamCredentials): Promise<TLogStreamCredentials> {
    const sumoLogic = credentials as TSumoLogicCredentials;
    await this.http.testSend(
      this.option.name,
      sumoLogic.url,
      JSON.stringify({ ping: "ok" }),
      headersOf(sumoLogic, "application/json")
    );
    return credentials;
  }

  // Reads show the token masked, so an update that keeps it sends the mask back.
  // eslint-disable-next-line class-methods-use-this
  async restoreMaskedValues(
    credentials: TLogStreamCredentials,
    readStored: () => Promise<TLogStreamCredentials>
  ): Promise<TLogStreamCredentials> {
    if ((credentials as TSumoLogicCredentials).token !== MASKED_CREDENTIAL_VALUE) return credentials;
    const stored = (await readStored()) as TSumoLogicCredentials;
    return { ...credentials, token: stored.token };
  }

  async sendBatch(credentials: TLogStreamCredentials, events: TStreamEventPayload[]): Promise<void> {
    if (events.length === 0) return;
    const sumoLogic = credentials as TSumoLogicCredentials;
    await this.http.post(sumoLogic.url, events.map((event) => JSON.stringify(event)).join("\n"), {
      headers: headersOf(sumoLogic, "application/x-ndjson"),
      timeout: AUDIT_LOG_STREAM_BATCH_TIMEOUT
    });
  }

  // eslint-disable-next-line class-methods-use-this
  destinationHost(credentials: TLogStreamCredentials): string {
    return hostOf((credentials as TSumoLogicCredentials).url);
  }
}
