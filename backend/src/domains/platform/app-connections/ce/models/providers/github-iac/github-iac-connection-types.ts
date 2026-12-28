import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  GitHubIacConnectionSchema,
  ValidateGitHubIacConnectionCredentialsSchema
} from "./github-iac-connection-schemas";

export type TGitHubIacConnection = z.infer<typeof GitHubIacConnectionSchema>;

export type TGitHubIacConnectionInput = z.infer<typeof ValidateGitHubIacConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.GitHubIac;
  };

export type TValidateGitHubIacConnectionCredentialsSchema = typeof ValidateGitHubIacConnectionCredentialsSchema;

export type TGitHubIacConnectionConfig = DiscriminativePick<
  TGitHubIacConnectionInput,
  "method" | "app" | "credentials"
>;

export type TGitHubIacRepository = {
  id: number;
  full_name: string;
};
