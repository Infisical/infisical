import { LogProvider } from "../audit-log-stream";

// What the API's provider options and stream alerts call each provider.
export const LOG_PROVIDER_NAMES = {
  [LogProvider.Azure]: "Azure",
  [LogProvider.Cribl]: "Cribl",
  [LogProvider.Custom]: "Custom",
  [LogProvider.Datadog]: "Datadog",
  [LogProvider.Splunk]: "Splunk",
  [LogProvider.SumoLogic]: "Sumo Logic"
} as const satisfies Record<LogProvider, string>;
