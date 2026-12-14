import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  CreateGitHubConnectionSchema,
  GitHubConnectionSchema,
  ValidateGitHubConnectionCredentialsSchema
} from "./github-connection-schemas";

export type TGitHubConnection = z.infer<typeof GitHubConnectionSchema>;

export type TGitHubConnectionInput = z.infer<typeof CreateGitHubConnectionSchema> & {
  app: AppConnectionProvider.GitHub;
};

export type TValidateGitHubConnectionCredentialsSchema = typeof ValidateGitHubConnectionCredentialsSchema;

export type TGitHubConnectionConfig = DiscriminativePick<
  TGitHubConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & { orgId: string; projectId?: string | null };
