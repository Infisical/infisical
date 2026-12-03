import { AxiosError, HttpStatusCode } from "axios";

import { BadRequestError } from "@app/lib/errors";
import {
  GitLabAccessTokenType,
  GitLabConnectionMethod
} from "@app/services/app-connection/gitlab/gitlab-connection-enums";
import {
  getGitLabErrorMessage,
  getGitLabTokenRequestAuth,
  gitLabRequest,
  resolveGitLabInstanceUrl
} from "@app/services/app-connection/gitlab/gitlab-connection-fns";
import { TGitLabConnection, TGitLabRequestAuth } from "@app/services/app-connection/gitlab/gitlab-connection-types";

import { GITLAB_TOKEN_EXPIRY_PADDING_DAYS } from "./gitlab-token-rotation-constants";
import { TGitLabCreateTokenResponse, TGitLabTokenCredentials } from "./gitlab-token-rotation-types";

/** The token's expiry date (YYYY-MM-DD, UTC): two rotation intervals plus padding from today. */
export const getGitLabTokenExpiresAt = (rotationInterval: number, now = new Date()) => {
  const expiresAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  expiresAt.setUTCDate(expiresAt.getUTCDate() + rotationInterval * 2 + GITLAB_TOKEN_EXPIRY_PADDING_DAYS);

  return expiresAt.toISOString().slice(0, 10);
};

/**
 * GitLab refuses token creation to group and project access tokens, so only a personal access token
 * (which is what a service account's own token is) or OAuth can back a token rotation.
 */
export const assertGitLabConnectionCanCreateTokens = (connection: TGitLabConnection) => {
  if (
    connection.method === GitLabConnectionMethod.AccessToken &&
    connection.credentials.accessTokenType !== GitLabAccessTokenType.Personal
  ) {
    throw new BadRequestError({
      message: `GitLab ${connection.credentials.accessTokenType} access tokens cannot create other tokens. Use a GitLab connection with a personal access token or OAuth.`
    });
  }
};

// GitLab answers some permission refusals with a 400, e.g. "User does not have permission to create group access token"
const isGitLabPermissionError = (error: unknown) =>
  error instanceof AxiosError &&
  (error.response?.status === HttpStatusCode.Forbidden ||
    (error.response?.status === HttpStatusCode.BadRequest && /permission/i.test(getGitLabErrorMessage(error))));

const isGitLabTokenAlreadyRevokedError = (error: unknown) =>
  error instanceof AxiosError &&
  error.response?.status === HttpStatusCode.BadRequest &&
  /token already revoked/i.test(getGitLabErrorMessage(error));

const formatGitLabTokenError = (action: string, error: unknown, permissionHint: string) =>
  `${action}. GitLab responded: "${getGitLabErrorMessage(error)}".${isGitLabPermissionError(error) ? ` ${permissionHint}` : ""}`;

// A connection repointed to another host must not be able to act on, or receive, tokens another instance issued.
const assertTokenIssuedOnConnectionInstance = ({
  auth,
  tokenId,
  issuedOnInstanceUrl,
  resourceLabel
}: {
  auth: TGitLabRequestAuth;
  tokenId: string;
  issuedOnInstanceUrl?: string;
  resourceLabel: string;
}) => {
  const connectionInstanceUrl = resolveGitLabInstanceUrl(auth.instanceUrl);
  if (!issuedOnInstanceUrl || issuedOnInstanceUrl === connectionInstanceUrl) return;

  // the message is saved as the rotation's status, so it names only origins: a URL's userinfo or query can hold credentials
  const issuedOn = new URL(issuedOnInstanceUrl).origin;
  const connectionOrigin = new URL(connectionInstanceUrl).origin;

  throw new BadRequestError({
    message: `GitLab token '${tokenId}' of ${resourceLabel} was issued on ${issuedOn}, but the connection now points to ${connectionOrigin}. Point the connection back to ${issuedOn}, or delete this rotation without revoking its tokens and create a new one.`
  });
};

/**
 * Creates a token under `tokensPath`, a GitLab token collection such as
 * `/groups/:id/service_accounts/:user_id/personal_access_tokens` or `/groups/:id/access_tokens`.
 */
export const createGitLabToken = async ({
  auth,
  tokensPath,
  name,
  description,
  scopes,
  accessLevel,
  rotationInterval,
  resourceLabel,
  permissionHint
}: {
  auth: TGitLabRequestAuth;
  tokensPath: string;
  /** a timestamp is appended so each rotated token is distinct */
  name: string;
  description?: string;
  scopes: string[];
  /** the role of a group or project access token; personal access tokens have none */
  accessLevel?: number;
  rotationInterval: number;
  /** what the token belongs to, for error messages, e.g. `service account '12' in group '34'` */
  resourceLabel: string;
  /** appended when GitLab refuses for lack of permission */
  permissionHint: string;
}): Promise<TGitLabTokenCredentials> => {
  try {
    const { data } = await gitLabRequest<TGitLabCreateTokenResponse>(auth, {
      method: "POST",
      path: tokensPath,
      data: {
        name: `${name}-${Date.now()}`,
        ...(description ? { description } : {}),
        scopes,
        ...(accessLevel ? { access_level: accessLevel } : {}),
        expires_at: getGitLabTokenExpiresAt(rotationInterval)
      },
      // a retried create whose first response was lost would mint a second token that nothing tracks
      retry: false
    });

    if (!data?.id || !data?.token) {
      throw new BadRequestError({ message: `GitLab did not return a token for ${resourceLabel}` });
    }

    return { tokenId: data.id.toString(), token: data.token, instanceUrl: resolveGitLabInstanceUrl(auth.instanceUrl) };
  } catch (error: unknown) {
    if (error instanceof BadRequestError) throw error;

    throw new BadRequestError({
      message: formatGitLabTokenError(`Failed to create a GitLab token for ${resourceLabel}`, error, permissionHint)
    });
  }
};

/**
 * Rotates a token in place: GitLab revokes it and issues the replacement to the same user, so a group
 * access token keeps its bot user. Returns null when the token can't be rotated because GitLab no longer has
 * it (expired or deleted) or has it as already revoked, so the caller creates a new token instead. Rotating a
 * token that was already revoked also makes GitLab revoke every active token rotated from it, including one
 * someone rotated outside Infisical.
 */
export const rotateGitLabToken = async ({
  auth,
  tokensPath,
  tokenId,
  issuedOnInstanceUrl,
  rotationInterval,
  resourceLabel,
  permissionHint
}: {
  auth: TGitLabRequestAuth;
  tokensPath: string;
  tokenId: string;
  issuedOnInstanceUrl?: string;
  rotationInterval: number;
  resourceLabel: string;
  permissionHint: string;
}): Promise<TGitLabTokenCredentials | null> => {
  assertTokenIssuedOnConnectionInstance({ auth, tokenId, issuedOnInstanceUrl, resourceLabel });

  try {
    const { data } = await gitLabRequest<TGitLabCreateTokenResponse>(auth, {
      method: "POST",
      path: `${tokensPath}/${encodeURIComponent(tokenId)}/rotate`,
      data: { expires_at: getGitLabTokenExpiresAt(rotationInterval) },
      // a rotate is not idempotent: a retry whose first response was lost finds the token already revoked
      retry: false
    });

    if (!data?.id || !data?.token) {
      throw new BadRequestError({ message: `GitLab did not return a rotated token for ${resourceLabel}` });
    }

    return { tokenId: data.id.toString(), token: data.token, instanceUrl: resolveGitLabInstanceUrl(auth.instanceUrl) };
  } catch (error: unknown) {
    if (error instanceof BadRequestError) throw error;

    if (
      (error instanceof AxiosError &&
        (error.response?.status === HttpStatusCode.Unauthorized ||
          error.response?.status === HttpStatusCode.NotFound)) ||
      isGitLabTokenAlreadyRevokedError(error)
    ) {
      return null;
    }

    throw new BadRequestError({
      message: formatGitLabTokenError(
        `Failed to rotate GitLab token '${tokenId}' of ${resourceLabel}`,
        error,
        permissionHint
      )
    });
  }
};

export const revokeGitLabToken = async ({
  auth,
  tokensPath,
  tokenId,
  token,
  issuedOnInstanceUrl,
  resourceLabel,
  permissionHint
}: {
  auth: TGitLabRequestAuth;
  tokensPath: string;
  tokenId: string;
  token: string;
  /** where the token itself may be sent; without it a 404 counts as revoked */
  issuedOnInstanceUrl?: string;
  resourceLabel: string;
  permissionHint: string;
}) => {
  assertTokenIssuedOnConnectionInstance({ auth, tokenId, issuedOnInstanceUrl, resourceLabel });

  const failedToRevoke = `Failed to revoke GitLab token '${tokenId}' of ${resourceLabel}`;

  try {
    await gitLabRequest(auth, { method: "DELETE", path: `${tokensPath}/${encodeURIComponent(tokenId)}` });
    return;
  } catch (error: unknown) {
    if (!(error instanceof AxiosError && error.response?.status === HttpStatusCode.NotFound)) {
      throw new BadRequestError({ message: formatGitLabTokenError(failedToRevoke, error, permissionHint) });
    }
  }

  if (!issuedOnInstanceUrl) return;

  // A 404 can also mean GitLab lacks the revoke route (service account tokens before GitLab 17.11), so the token
  // revokes itself. GitLab answers 401 when it no longer accepts the token, which is the state revocation wants.
  try {
    await gitLabRequest(getGitLabTokenRequestAuth(issuedOnInstanceUrl, token), {
      method: "DELETE",
      path: "/personal_access_tokens/self"
    });
  } catch (error: unknown) {
    if (error instanceof AxiosError && error.response?.status === HttpStatusCode.Unauthorized) return;

    throw new BadRequestError({
      message: `${failedToRevoke}. GitLab has no endpoint to revoke it with the connection, and revoking it with the token itself failed. GitLab responded: "${getGitLabErrorMessage(error)}".`
    });
  }
};

/** Checks a generated token by introspecting it with itself, since the connection's token can't. */
export const verifyGitLabToken = async ({ instanceUrl, token }: { instanceUrl?: string; token: string }) => {
  if (!instanceUrl) {
    throw new BadRequestError({
      message:
        "This GitLab token was saved before Infisical recorded the instance that issued it, so it can't be checked. Rotate the secrets, then check the new token."
    });
  }

  try {
    const { data } = await gitLabRequest<{ active?: boolean; revoked?: boolean }>(
      getGitLabTokenRequestAuth(instanceUrl, token),
      { method: "GET", path: "/personal_access_tokens/self" }
    );

    if (data?.active === false || data?.revoked) {
      throw new BadRequestError({ message: "The GitLab token is no longer active" });
    }
  } catch (error: unknown) {
    if (error instanceof BadRequestError) throw error;

    throw new BadRequestError({ message: `Failed to verify the GitLab token: ${getGitLabErrorMessage(error)}` });
  }
};
