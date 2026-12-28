import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  BuildkiteConnectionSchema,
  ValidateBuildkiteConnectionCredentialsSchema
} from "./buildkite-connection-schemas";

export type TBuildkiteConnection = z.infer<typeof BuildkiteConnectionSchema>;

export type TBuildkiteConnectionInput = z.infer<typeof ValidateBuildkiteConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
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
