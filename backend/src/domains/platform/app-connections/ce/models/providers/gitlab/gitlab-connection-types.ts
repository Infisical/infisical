import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { AppConnectionProvider } from "../../app-connection-enums";
import {
  CreateGitLabConnectionSchema,
  GitLabConnectionSchema,
  ValidateGitLabConnectionCredentialsSchema
} from "./gitlab-connection-schemas";

export type TGitLabConnection = z.infer<typeof GitLabConnectionSchema>;

export type TGitLabConnectionInput = z.infer<typeof CreateGitLabConnectionSchema> & {
  app: AppConnectionProvider.GitLab;
};

export type TValidateGitLabConnectionCredentialsSchema = typeof ValidateGitLabConnectionCredentialsSchema;

export type TGitLabConnectionConfig = DiscriminativePick<TGitLabConnectionInput, "method" | "app" | "credentials"> & {
  orgId: string;
};

export type TGitLabProject = {
  name: string;
  id: string;
};

export type TGitLabAccessTokenCredentials = {
  accessToken: string;
  instanceUrl: string;
};

export type TGitLabOAuthCredentials = {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  tokenType?: string;
  createdAt?: Date;
  instanceUrl: string;
};

export type TGitLabOAuthCodeCredentials = {
  code: string;
  instanceUrl: string;
};

export type TGitLabRefreshTokenCredentials = {
  refreshToken: string;
  instanceUrl: string;
};

export interface TGitLabGroup {
  id: string;
  name: string;
  fullName: string;
  fullPath: string;
}

export type TGitLabServiceAccount = {
  id: string;
  username: string;
  name: string;
};

export type TGitLabRequestAuth = {
  /** a self-managed instance's URL; GitLab.com when unset */
  instanceUrl?: string;
  headers: Record<string, string>;
};
