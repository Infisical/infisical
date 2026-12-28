import { z } from "zod";

import { TAzureAppConfigurationConnection } from "@app/domains/platform/app-connections/ce/module";

import {
  AzureAppConfigurationSyncListItemSchema,
  AzureAppConfigurationSyncSchema,
  CreateAzureAppConfigurationSyncSchema
} from "./azure-app-configuration-sync-schemas";

export type TAzureAppConfigurationSync = z.infer<typeof AzureAppConfigurationSyncSchema>;

export type TAzureAppConfigurationSyncInput = z.infer<typeof CreateAzureAppConfigurationSyncSchema>;

export type TAzureAppConfigurationSyncListItem = z.infer<typeof AzureAppConfigurationSyncListItemSchema>;

export type TAzureAppConfigurationSyncWithCredentials = TAzureAppConfigurationSync & {
  connection: TAzureAppConfigurationConnection;
};
