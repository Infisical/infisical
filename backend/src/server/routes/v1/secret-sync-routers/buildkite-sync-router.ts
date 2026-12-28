import {
  BuildkiteSyncSchema,
  CreateBuildkiteSyncSchema,
  UpdateBuildkiteSyncSchema
} from "@app/services/secret-sync/buildkite";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";

import { registerSyncSecretsEndpoints } from "./secret-sync-endpoints";

export const registerBuildkiteSyncRouter = async (server: FastifyZodProvider) =>
  registerSyncSecretsEndpoints({
    destination: SecretSync.Buildkite,
    server,
    responseSchema: BuildkiteSyncSchema,
    createSchema: CreateBuildkiteSyncSchema,
    updateSchema: UpdateBuildkiteSyncSchema
  });
