import { z } from "zod";

import { TCloudflareConnection } from "@app/domains/platform/app-connections/ce/module";

import {
  CloudflareCustomCertificatePkiSyncConfigSchema,
  CloudflareCustomCertificatePkiSyncSchema,
  CreateCloudflareCustomCertificatePkiSyncSchema,
  UpdateCloudflareCustomCertificatePkiSyncSchema
} from "./cloudflare-custom-certificate-pki-sync-schemas";

export type TCloudflareCustomCertificatePkiSyncConfig = z.infer<typeof CloudflareCustomCertificatePkiSyncConfigSchema>;

export type TCloudflareCustomCertificatePkiSync = z.infer<typeof CloudflareCustomCertificatePkiSyncSchema>;

export type TCloudflareCustomCertificatePkiSyncInput = z.infer<typeof CreateCloudflareCustomCertificatePkiSyncSchema>;

export type TCloudflareCustomCertificatePkiSyncUpdate = z.infer<typeof UpdateCloudflareCustomCertificatePkiSyncSchema>;

export type TCloudflareCustomCertificatePkiSyncWithCredentials = TCloudflareCustomCertificatePkiSync & {
  connection: TCloudflareConnection;
};
