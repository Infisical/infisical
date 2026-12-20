import { LogProvider } from "../models/audit-log-stream";
import type { TLogStreamProviderClients } from "../services/dependencies";
import { AzureClient } from "./azure/client";
import { CriblClient } from "./cribl/client";
import { CustomClient } from "./custom/client";
import { DatadogClient } from "./datadog/client";
import { LogStreamHttp } from "./log-stream-http";
import { SplunkClient } from "./splunk/client";
import { SumoLogicClient } from "./sumo-logic/client";

export type TLogStreamClientsConfig = {
  // AUDIT_LOG_STREAM_ALLOW_INTERNAL_IP: lets a self-hosted instance stream to a destination on its own network.
  allowInternalIp: boolean;
  // SITE_URL, which Datadog and Splunk events name as their host.
  siteUrl: string | undefined;
  // NODE_ENV, which Datadog events carry as their env tag.
  nodeEnv: string | undefined;
};

// One client per provider, built once and shared by stream administration and delivery.
export const createLogStreamProviderClients = ({
  allowInternalIp,
  siteUrl,
  nodeEnv
}: TLogStreamClientsConfig): TLogStreamProviderClients => {
  const http = new LogStreamHttp(allowInternalIp);
  return {
    [LogProvider.Azure]: new AzureClient(http),
    [LogProvider.Cribl]: new CriblClient(http),
    [LogProvider.Custom]: new CustomClient(http),
    [LogProvider.Datadog]: new DatadogClient(http, siteUrl, nodeEnv),
    [LogProvider.Splunk]: new SplunkClient(http, siteUrl),
    [LogProvider.SumoLogic]: new SumoLogicClient(http)
  };
};
