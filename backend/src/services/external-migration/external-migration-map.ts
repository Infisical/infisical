import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

export const EXTERNAL_MIGRATION_APP_CONNECTIONS: readonly AppConnectionProvider[] = [
  AppConnectionProvider.HCVault,
  AppConnectionProvider.Doppler
] as const;
