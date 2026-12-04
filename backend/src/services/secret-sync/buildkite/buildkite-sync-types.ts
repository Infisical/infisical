import z from "zod";

import { TBuildkiteConnection } from "@app/services/app-connection/buildkite";

import { BuildkiteSyncListItemSchema, BuildkiteSyncSchema, CreateBuildkiteSyncSchema } from "./buildkite-sync-schemas";

export type TBuildkiteSyncListItem = z.infer<typeof BuildkiteSyncListItemSchema>;

export type TBuildkiteSync = z.infer<typeof BuildkiteSyncSchema>;

export type TBuildkiteSyncInput = z.infer<typeof CreateBuildkiteSyncSchema>;

export type TBuildkiteSyncWithCredentials = TBuildkiteSync & {
  connection: TBuildkiteConnection;
};

// Buildkite never returns a secret's value
export type TBuildkiteSecret = {
  id: string;
  key: string;
  description?: string | null;
  policy?: string | null;
};
