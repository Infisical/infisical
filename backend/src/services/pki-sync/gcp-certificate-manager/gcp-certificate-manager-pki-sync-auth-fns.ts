import {
  getGcpConnectionAuthToken,
  TGcpConnectionAuthDeps,
  TGcpConnectionForAuth
} from "@app/domains/platform/app-connections/ce/module";

import { TPkiSyncWithCredentials } from "../pki-sync-types";

export const getGcpAccessToken = async (pkiSync: TPkiSyncWithCredentials, authDeps: TGcpConnectionAuthDeps) =>
  getGcpConnectionAuthToken(pkiSync.connection as unknown as TGcpConnectionForAuth, authDeps);
