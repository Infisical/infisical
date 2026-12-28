import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

// What PAM projects offer in the connection picker: ticket checks, incidents and device posture.
export const PAM_CONNECTION_PROVIDERS: readonly AppConnectionProvider[] = [
  AppConnectionProvider.Jira,
  AppConnectionProvider.IncidentIo,
  AppConnectionProvider.SentinelOne,
  AppConnectionProvider.Linear
];
