import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

export const AGENT_VAULT_CONNECTION_PROVIDERS: readonly AppConnectionProvider[] = [
  AppConnectionProvider.AWS,
  AppConnectionProvider.GitHub
];
