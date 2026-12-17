import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import { GitHubConnectionSchema, ValidateGitHubConnectionCredentialsSchema } from "./github-connection-schemas";

export type TGitHubConnection = z.infer<typeof GitHubConnectionSchema>;

export type TGitHubConnectionInput = z.infer<typeof ValidateGitHubConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.GitHub;
  };

export type TValidateGitHubConnectionCredentialsSchema = typeof ValidateGitHubConnectionCredentialsSchema;

export type TGitHubConnectionConfig = DiscriminativePick<
  TGitHubConnectionInput,
  "method" | "app" | "credentials" | "gatewayId" | "gatewayPoolId"
> & { orgId: string; projectId?: string | null };
