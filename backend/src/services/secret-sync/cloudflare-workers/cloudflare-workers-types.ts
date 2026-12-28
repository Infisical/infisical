import z from "zod";

import { TCloudflareConnection } from "@app/domains/platform/app-connections/ce/module";

import {
  CloudflareWorkersSyncListItemSchema,
  CloudflareWorkersSyncSchema,
  CreateCloudflareWorkersSyncSchema
} from "./cloudflare-workers-schemas";

export type TCloudflareWorkersSyncListItem = z.infer<typeof CloudflareWorkersSyncListItemSchema>;

export type TCloudflareWorkersSync = z.infer<typeof CloudflareWorkersSyncSchema>;

export type TCloudflareWorkersSyncInput = z.infer<typeof CreateCloudflareWorkersSyncSchema>;

export type TCloudflareWorkersSyncWithCredentials = TCloudflareWorkersSync & {
  connection: TCloudflareConnection;
};
