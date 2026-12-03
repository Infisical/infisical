import { z } from "zod";

import {
  CreateWindowsCertificateStorePkiSyncSchema,
  WindowsCertificateStoreDestinationStateSchema,
  WindowsCertificateStorePkiSyncConfigSchema,
  WindowsCertificateStorePkiSyncListItemSchema,
  WindowsCertificateStorePkiSyncOptionsSchema,
  WindowsCertificateStorePkiSyncSchema,
  WindowsIisBindingSchema
} from "./windows-certificate-store-pki-sync-schemas";

export type TWindowsCertificateStorePkiSync = z.infer<typeof WindowsCertificateStorePkiSyncSchema>;

export type TWindowsCertificateStorePkiSyncConfig = z.infer<typeof WindowsCertificateStorePkiSyncConfigSchema>;

export type TWindowsCertificateStorePkiSyncOptions = z.infer<typeof WindowsCertificateStorePkiSyncOptionsSchema>;

export type TWindowsCertificateStorePkiSyncListItem = z.infer<typeof WindowsCertificateStorePkiSyncListItemSchema>;

export type TCreateWindowsCertificateStorePkiSync = z.infer<typeof CreateWindowsCertificateStorePkiSyncSchema>;

export type TWindowsIisBinding = z.infer<typeof WindowsIisBindingSchema>;

// What a certificate_syncs row records for this destination: the certificate's thumbprint and the store it went into.
export type TWindowsCertificateStoreSyncMetadata = { thumbprint?: string; store?: string };

export type TWindowsCertificateStoreDestinationState = z.infer<typeof WindowsCertificateStoreDestinationStateSchema>;

export type TStoreInstalledCertificate = TWindowsCertificateStoreDestinationState["installed"][number];

export type TStoreManagedBinding = TWindowsCertificateStoreDestinationState["bindings"][number];
