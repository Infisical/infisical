import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

// Agent Vault brokers requests with AWS credentials only.
export const AGENT_VAULT_CONNECTION_PROVIDERS: readonly AppConnectionProvider[] = [AppConnectionProvider.AWS];
