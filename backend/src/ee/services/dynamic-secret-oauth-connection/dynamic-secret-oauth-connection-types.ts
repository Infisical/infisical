import { TDynamicSecrets } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ActorType } from "@app/lib/auth/actor-types";

export enum DynamicSecretOAuthConnectionStatus {
  Active = "active",
  ReauthorizationRequired = "reauthorization-required"
}

// Returned as the `error` field, so a client can tell these refusals apart from others and send the user through
// the connect step.
export const OAUTH_CONNECTION_REQUIRED_ERROR_NAME = "OAuthConnectionRequired";
export const USER_REAUTHORIZATION_REQUIRED_ERROR_NAME = "UserReauthorizationRequired";

export const DYNAMIC_SECRET_OAUTH_CALLBACK_PATH = "/dynamic-secrets/oauth/callback";

export type TDynamicSecretOAuthConnectionSecrets = {
  accessToken: string;
  refreshToken: string;
  tokenType?: string;
  scope?: string;
};

export type TDynamicSecretOAuthConnectionOwner = { type: ActorType.USER | ActorType.IDENTITY; id: string };

export type TPendingOAuthAuthorization = {
  id: string;
  state: string;
  dynamicSecretId: string;
  projectId: string;
  owner: TDynamicSecretOAuthConnectionOwner;
  // the scope shown on the consent screen, stored as the connection's grantedScope
  scope: string | null;
  redirectUri: string;
  encryptedCodeVerifier: string;
  environment: string;
  secretPath: string;
  // the code is only exchanged with, and the tokens later revoked at, the server the user started connecting to
  tokenUrl: string;
  clientId: string;
  revocationUrl: string;
};

export type TUserTokenResult = {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  scope?: string;
  requestedAt: number;
  expiresAt: number | null;
};

export type TUserTokenRefreshResult =
  | ({ status: "refreshed" } & TUserTokenResult)
  | { status: "rejected"; reason: string };

export type TIssuedUserAccessToken = {
  connectionId: string;
  accessToken: string;
  tokenType?: string;
  scope?: string;
  requestedAt: number;
  expiresAt: number | null;
};

export type TIssueUserAccessTokenDTO = {
  dynamicSecret: Pick<TDynamicSecrets, "id" | "name">;
  projectId: string;
  owner?: { type: ActorType; id: string };
  scope?: string;
  leaseEndsAt: number;
  refresh: (refreshToken: string) => Promise<TUserTokenRefreshResult>;
};

export type TDynamicSecretLocationDTO = {
  name: string;
  path: string;
  environmentSlug: string;
  projectSlug: string;
  actor: TActorContext;
};

export type TStartOAuthAuthorizationDTO = TDynamicSecretLocationDTO;

export type TCompleteOAuthAuthorizationDTO = {
  actor: TActorContext;
  state: string;
  code?: string;
  error?: string;
  errorDescription?: string;
};

export type TListDynamicSecretOAuthConnectionsDTO = TDynamicSecretLocationDTO & {
  search?: string;
  offset: number;
  limit: number;
};

export type TGetDynamicSecretOAuthConnectionDTO = TDynamicSecretLocationDTO & {
  connectionId: string;
};

export type TDeleteDynamicSecretOAuthConnectionDTO = TDynamicSecretLocationDTO & {
  connectionId: string;
};
