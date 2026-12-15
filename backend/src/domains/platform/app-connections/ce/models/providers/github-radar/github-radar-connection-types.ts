import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  GitHubRadarConnectionSchema,
  ValidateGitHubRadarConnectionCredentialsSchema
} from "./github-radar-connection-schemas";

export type TGitHubRadarConnection = z.infer<typeof GitHubRadarConnectionSchema>;

export type TGitHubRadarConnectionInput = z.infer<typeof ValidateGitHubRadarConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.GitHubRadar;
  };

export type TValidateGitHubRadarConnectionCredentialsSchema = typeof ValidateGitHubRadarConnectionCredentialsSchema;

export type TGitHubRadarConnectionConfig = DiscriminativePick<
  TGitHubRadarConnectionInput,
  "method" | "app" | "credentials"
>;

export type TGitHubRadarRepository = {
  id: number;
  full_name: string;
};
