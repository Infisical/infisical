import { AppConnection } from "@app/hooks/api/appConnections/enums";

import { PkiSync, WindowsCertificateStoreName } from "../enums";
import { TRootPkiSync } from "./common";

export type TWindowsIisBinding = {
  siteName: string;
  ipAddress: string;
  port: number;
  hostname?: string;
  sni: boolean;
};

export type TWindowsCertificateStorePkiSync = TRootPkiSync & {
  destination: PkiSync.WindowsCertificateStore;
  destinationConfig: {
    store: WindowsCertificateStoreName;
    host?: string;
    port?: number;
    sslEnabled?: boolean;
    sslRejectUnauthorized?: boolean;
    sslCertificate?: string;
  };
  syncOptions: TRootPkiSync["syncOptions"] & {
    allowPrivateKeyExport?: boolean;
    privateKeyAccess?: { identity: string }[];
    iisBindings?: TWindowsIisBinding[];
    healthCheckCommand?: string | null;
    postSyncCommand?: string | null;
  };
  connection: {
    app: AppConnection;
    name: string;
    id: string;
  };
};
