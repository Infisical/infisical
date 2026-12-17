import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnection } from "../app-connection-enums";
import {
  CreateGitHubIacConnectionSchema,
  GitHubIacConnectionSchema,
  ValidateGitHubIacConnectionCredentialsSchema
} from "./github-iac-connection-schemas";

export type TGitHubIacConnection = z.infer<typeof GitHubIacConnectionSchema>;

export type TGitHubIacConnectionInput = z.infer<typeof CreateGitHubIacConnectionSchema> & {
  app: AppConnection.GitHubIac;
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
