import z from "zod";

import { TBuildkiteConnection } from "@app/domains/platform/app-connections/ce/module";

import { BuildkiteSyncListItemSchema, BuildkiteSyncSchema, CreateBuildkiteSyncSchema } from "./buildkite-sync-schemas";

export type TBuildkiteSyncListItem = z.infer<typeof BuildkiteSyncListItemSchema>;

export type TBuildkiteSync = z.infer<typeof BuildkiteSyncSchema>;

export type TBuildkiteSyncInput = z.infer<typeof CreateBuildkiteSyncSchema>;

export type TBuildkiteSyncWithCredentials = TBuildkiteSync & {
  connection: TBuildkiteConnection;
};

export type TBuildkiteSecret = {
  id: string;
  key: string;
  policy?: string | null;
};
