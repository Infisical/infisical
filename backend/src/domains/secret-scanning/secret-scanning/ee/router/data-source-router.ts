import type { FastifyInstance } from "fastify";

import { withRoutePrefix } from "@app/server/lib/with-route-prefix";

import { BitbucketDataSourceSchema } from "../models/providers/bitbucket/bitbucket-secret-scanning-schemas";
import { GitHubDataSourceSchema } from "../models/providers/github/github-secret-scanning-schemas";
import { GitLabDataSourceSchema } from "../models/providers/gitlab/gitlab-secret-scanning-schemas";
import { SecretScanningDataSource } from "../models/secret-scanning-enums";
import { registerDataSourceEndpoints } from "./data-source-endpoints";
import {
  CreateBitbucketDataSourceSchema,
  UpdateBitbucketDataSourceSchema
} from "./schemas/bitbucket-data-source-schemas";
import { CreateGitHubDataSourceSchema, UpdateGitHubDataSourceSchema } from "./schemas/github-data-source-schemas";
import { CreateGitLabDataSourceSchema, UpdateGitLabDataSourceSchema } from "./schemas/gitlab-data-source-schemas";
import type { TSecretScanningRouterServices } from "./types";

type TRegisterDataSourceRouter = (server: FastifyZodProvider, services: TSecretScanningRouterServices) => void;

const DATA_SOURCE_ROUTERS: Record<SecretScanningDataSource, TRegisterDataSourceRouter> = {
  [SecretScanningDataSource.GitHub]: (server, services) =>
    registerDataSourceEndpoints({
      type: SecretScanningDataSource.GitHub,
      server,
      services,
      responseSchema: GitHubDataSourceSchema,
      createSchema: CreateGitHubDataSourceSchema,
      updateSchema: UpdateGitHubDataSourceSchema
    }),
  [SecretScanningDataSource.Bitbucket]: (server, services) =>
    registerDataSourceEndpoints({
      type: SecretScanningDataSource.Bitbucket,
      server,
      services,
      responseSchema: BitbucketDataSourceSchema,
      createSchema: CreateBitbucketDataSourceSchema,
      updateSchema: UpdateBitbucketDataSourceSchema
    }),
  [SecretScanningDataSource.GitLab]: (server, services) =>
    registerDataSourceEndpoints({
      type: SecretScanningDataSource.GitLab,
      server,
      services,
      responseSchema: GitLabDataSourceSchema,
      createSchema: CreateGitLabDataSourceSchema,
      updateSchema: UpdateGitLabDataSourceSchema
    })
};

// Mounted in the same scope as registerSecretScanningRouter.
export const registerSecretScanningDataSourceRouters = async (
  server: FastifyInstance,
  services: TSecretScanningRouterServices
) => {
  for (const type of Object.values(SecretScanningDataSource)) {
    DATA_SOURCE_ROUTERS[type](withRoutePrefix(server, `/data-sources/${type}`), services);
  }
};
