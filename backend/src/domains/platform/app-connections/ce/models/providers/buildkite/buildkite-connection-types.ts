import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  BuildkiteConnectionSchema,
  CreateBuildkiteConnectionSchema,
  ValidateBuildkiteConnectionCredentialsSchema
} from "./buildkite-connection-schemas";

export type TBuildkiteConnection = z.infer<typeof BuildkiteConnectionSchema>;

export type TBuildkiteConnectionInput = z.infer<typeof CreateBuildkiteConnectionSchema> & {
  app: AppConnectionProvider.Buildkite;
};

export type TValidateBuildkiteConnectionCredentialsSchema = typeof ValidateBuildkiteConnectionCredentialsSchema;

export type TBuildkiteConnectionConfig = DiscriminativePick<
  TBuildkiteConnectionInput,
  "method" | "app" | "credentials"
>;

export type TBuildkiteOrganization = {
  slug: string;
  name: string;
};

export type TBuildkiteCluster = {
  id: string;
  name: string;
};

export type TBuildkitePipeline = {
  id: string;
  name: string;
};
