import { z } from "zod";

import { TBitbucketConnection } from "@app/domains/platform/app-connections/ce/module";

import { TConnectedDataSource } from "../../connected-data-source";
import { SecretScanningDataSource } from "../../secret-scanning-enums";
import {
  BitbucketDataSourceConfigSchema,
  BitbucketDataSourceCredentialsSchema,
  BitbucketDataSourceListItemSchema,
  BitbucketDataSourceSchema,
  BitbucketFindingSchema
} from "./bitbucket-secret-scanning-schemas";

export type TBitbucketDataSource = z.infer<typeof BitbucketDataSourceSchema>;

export type TBitbucketDataSourceConfig = z.infer<typeof BitbucketDataSourceConfigSchema>;

export type TBitbucketDataSourceListItem = z.infer<typeof BitbucketDataSourceListItemSchema>;

export type TBitbucketDataSourceCredentials = z.infer<typeof BitbucketDataSourceCredentialsSchema>;

export type TBitbucketFinding = z.infer<typeof BitbucketFindingSchema>;

export type TBitbucketConnectedDataSource = TConnectedDataSource<TBitbucketDataSourceConfig, TBitbucketConnection>;

export type TBitbucketPushEventRepository = {
  full_name: string;
  name: string;
  workspace: {
    slug: string;
    uuid: string;
  };
  uuid: string;
};

export type TBitbucketPushEventCommit = {
  hash: string;
  message: string;
  author: {
    raw: string;
    user?: {
      display_name: string;
      uuid: string;
      nickname: string;
    };
  };
  date: string;
};

export type TBitbucketPushEventChange = {
  new?: {
    name: string;
    type: string;
  };
  old?: {
    name: string;
    type: string;
  };
  created: boolean;
  closed: boolean;
  forced: boolean;
  commits: TBitbucketPushEventCommit[];
};

export type TBitbucketPushEvent = {
  push: {
    changes: TBitbucketPushEventChange[];
  };
  repository: TBitbucketPushEventRepository;
  actor: {
    display_name: string;
    uuid: string;
    nickname: string;
  };
};

export type TQueueBitbucketResourceDiffScan = {
  dataSourceType: SecretScanningDataSource.Bitbucket;
  payload: TBitbucketPushEvent & { dataSourceId: string };
  dataSourceId: string;
  resourceId: string;
  scanId: string;
};
