export enum DynamicSecretOAuthConnectionStatus {
  Active = "active",
  ReauthorizationRequired = "reauthorization-required"
}

// The `error` field of the 400 a lease request gets on an authorization code dynamic secret.
export enum DynamicSecretOAuthLeaseError {
  ConnectionRequired = "OAuthConnectionRequired",
  ReauthorizationRequired = "UserReauthorizationRequired"
}

export type TDynamicSecretOAuthConnection = {
  id: string;
  dynamicSecretId: string;
  userId: string | null;
  identityId: string | null;
  status: DynamicSecretOAuthConnectionStatus;
  statusDetails: string | null;
  grantedScope: string | null;
  accessTokenExpiresAt: string | null;
  lastRefreshedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TDynamicSecretOAuthConnectionListItem = TDynamicSecretOAuthConnection & {
  ownerName: string;
  activeLeaseCount: number;
};

export type TDynamicSecretOAuthConnectionLocation = {
  dynamicSecretName: string;
  projectSlug: string;
  environmentSlug: string;
  path: string;
};

export type TListDynamicSecretOAuthConnectionsDTO = TDynamicSecretOAuthConnectionLocation & {
  offset: number;
  limit: number;
  search?: string;
};

export type TDeleteDynamicSecretOAuthConnectionDTO = TDynamicSecretOAuthConnectionLocation & {
  connectionId: string;
};

export type TDeleteDynamicSecretOAuthConnectionResponse = {
  connection: TDynamicSecretOAuthConnection;
  isRefreshTokenRevoked: boolean;
  isAccessTokenRevoked: boolean;
  endedLeaseCount: number;
};

export type TAuthorizeDynamicSecretOAuthConnectionDTO = TDynamicSecretOAuthConnectionLocation;

export type TCompleteDynamicSecretOAuthCallbackDTO = {
  state: string;
  code?: string;
  error?: string;
  errorDescription?: string;
};

export type TCompleteDynamicSecretOAuthCallbackResponse = {
  connection: TDynamicSecretOAuthConnection;
  dynamicSecretName: string;
  projectId: string;
  environment: string;
  secretPath: string;
};
