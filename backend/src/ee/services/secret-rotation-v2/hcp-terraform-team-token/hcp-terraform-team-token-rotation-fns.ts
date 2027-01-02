/* eslint-disable no-await-in-loop */
import { AxiosError } from "axios";

import {
  TRotationFactory,
  TRotationFactoryGetSecretsPayload,
  TRotationFactoryIssueCredentials,
  TRotationFactoryRevokeCredentials,
  TRotationFactoryRotateCredentials
} from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";
import { request } from "@app/lib/config/request";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import {
  HCP_TERRAFORM_TEAM_TOKEN_EXPIRY_PADDING_DAYS,
  HCP_TERRAFORM_TEAM_TOKEN_PERMISSION_HINT
} from "./hcp-terraform-team-token-rotation-constants";
import {
  THcpTerraformTeamTokenRotationGeneratedCredentials,
  THcpTerraformTeamTokenRotationWithConnection
} from "./hcp-terraform-team-token-rotation-types";

type THcpTerraformTeamTokenResponse = {
  data?: {
    id?: string;
    attributes?: {
      token?: string;
    };
  };
};

type THcpTerraformErrorBody = {
  errors?: { title?: string; detail?: string }[];
};

type THcpTerraformTeamTokenCredentials = THcpTerraformTeamTokenRotationGeneratedCredentials[number];

// RFC3339, far enough out that the token is still valid when the next rotation revokes it.
const getExpiredAt = (rotationInterval: number, now = new Date()) => {
  const expiredAt = new Date(now.getTime());
  expiredAt.setUTCDate(expiredAt.getUTCDate() + rotationInterval * 2 + HCP_TERRAFORM_TEAM_TOKEN_EXPIRY_PADDING_DAYS);

  return expiredAt.toISOString();
};

const redact = (message: string, secrets: Array<string | undefined>) =>
  secrets
    .filter((secret): secret is string => Boolean(secret && secret.length >= 8))
    .sort((left, right) => right.length - left.length)
    .reduce((redacted, secret) => redacted.split(secret).join("********"), message);

const terraformCloudErrorDetail = (error: unknown) => {
  if (error instanceof AxiosError) {
    const details = (error.response?.data as THcpTerraformErrorBody | undefined)?.errors
      ?.map((item) => item.detail || item.title)
      .filter((item): item is string => Boolean(item));

    if (details?.length) return details.join("; ");
    return error.message || "Unknown error";
  }

  return error instanceof Error && error.message ? error.message : "Unknown error";
};

// HCP Terraform hides teams the token cannot manage behind 404, the same way a missing team answers.
const isPermissionError = (error: unknown) =>
  error instanceof AxiosError && (error.response?.status === 403 || error.response?.status === 404);

const formatProviderError = (action: string, error: unknown, secrets: string[], withPermissionHint: boolean) => {
  const detail = redact(terraformCloudErrorDetail(error), secrets);
  const hint = withPermissionHint ? ` ${HCP_TERRAFORM_TEAM_TOKEN_PERMISSION_HINT}` : "";

  return `${action}. HCP Terraform responded: "${detail}".${hint}`;
};

const toSafeError = (error: unknown, secrets: Array<string | undefined>) => {
  const message = redact(error instanceof Error && error.message ? error.message : "Unknown error", secrets);

  return new BadRequestError({ message });
};

export const hcpTerraformTeamTokenRotationFactory: TRotationFactory<
  THcpTerraformTeamTokenRotationWithConnection,
  THcpTerraformTeamTokenRotationGeneratedCredentials
> = (secretRotation) => {
  const {
    id: rotationId,
    connection,
    rotationInterval,
    parameters: { teamId, description },
    secretsMapping,
    activeIndex
  } = secretRotation;

  const { apiToken } = connection.credentials;
  const headers = {
    Authorization: `Bearer ${apiToken}`,
    "Content-Type": "application/vnd.api+json"
  };
  const secretsInErrors = [apiToken];

  const $deleteToken = async (tokenId: string, extraSecrets: string[] = []) => {
    try {
      await request.delete(
        `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/authentication-tokens/${encodeURIComponent(tokenId)}`,
        { headers }
      );
    } catch (error: unknown) {
      // 404 means the token is already gone, which is the state revocation wants.
      if (error instanceof AxiosError && error.response?.status === 404) return;

      throw new BadRequestError({
        message: formatProviderError(
          `Failed to revoke HCP Terraform team token '${tokenId}'`,
          error,
          [...secretsInErrors, ...extraSecrets],
          error instanceof AxiosError && error.response?.status === 403
        )
      });
    }
  };

  // The token already exists in HCP Terraform before Infisical stores it. A failure after create has to take it with it.
  const $retireCreatedToken = async (
    credentials: THcpTerraformTeamTokenCredentials,
    extraSecrets: Array<string | undefined> = []
  ) => {
    const secrets = [credentials.token, ...extraSecrets].filter((secret): secret is string => Boolean(secret));

    try {
      await $deleteToken(credentials.tokenId, secrets);
    } catch (cleanupError: unknown) {
      logger.error(
        `hcpTerraformTeamTokenRotation: failed to revoke a token created during a failed rotation [rotationId=${rotationId}] [tokenId=${credentials.tokenId}]`
      );
      throw new BadRequestError({
        message: `${toSafeError(cleanupError, [...secrets, apiToken]).message} The newly created HCP Terraform team token '${credentials.tokenId}' could not be revoked and may need to be removed manually.`
      });
    }
  };

  const $createToken = async (): Promise<THcpTerraformTeamTokenCredentials> => {
    const prefix = description?.trim();
    const tokenDescription = prefix ? `${prefix}-infisical-${Date.now()}` : `infisical-${Date.now()}`;

    let response: THcpTerraformTeamTokenResponse;
    try {
      const { data } = await request.post<THcpTerraformTeamTokenResponse>(
        `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/teams/${encodeURIComponent(teamId)}/authentication-tokens`,
        {
          data: {
            type: "authentication-tokens",
            attributes: {
              description: tokenDescription,
              "expired-at": getExpiredAt(rotationInterval)
            }
          }
        },
        {
          headers,
          // a retried create whose first response was lost would mint a second token that nothing tracks
          "axios-retry": { retries: 0 }
        }
      );
      response = data;
    } catch (error: unknown) {
      throw new BadRequestError({
        message: formatProviderError(
          `Failed to create an HCP Terraform team token for team '${teamId}'`,
          error,
          secretsInErrors,
          isPermissionError(error)
        )
      });
    }

    const tokenId = response?.data?.id;
    const token = response?.data?.attributes?.token;

    if (!tokenId || !token) {
      // A token id without its value is still a live token in HCP Terraform that nothing can use or track.
      if (tokenId) await $retireCreatedToken({ tokenId, token: token ?? "" });

      throw new BadRequestError({
        message: `HCP Terraform did not return a team token for team '${teamId}'.`
      });
    }

    return { tokenId, token };
  };

  const issueCredentials: TRotationFactoryIssueCredentials<THcpTerraformTeamTokenRotationGeneratedCredentials> = async (
    callback
  ) => {
    const credentials = await $createToken();

    try {
      return await callback(credentials);
    } catch (error: unknown) {
      await $retireCreatedToken(credentials);
      throw toSafeError(error, [credentials.token, apiToken]);
    }
  };

  const revokeCredentials: TRotationFactoryRevokeCredentials<
    THcpTerraformTeamTokenRotationGeneratedCredentials
  > = async (generatedCredentials, callback) => {
    if (!generatedCredentials?.length) return callback();

    // The published token is revoked last. A failure part way through leaves the rotation row in place,
    // still pointing at a token that works, until the delete is retried.
    const retirementOrder = [
      ...generatedCredentials.filter((_, index) => index !== activeIndex),
      ...generatedCredentials.filter((_, index) => index === activeIndex)
    ];

    for await (const credential of retirementOrder) {
      await $deleteToken(credential.tokenId, [credential.token]);
    }

    return callback();
  };

  // Issue first so a creation failure leaves the current tokens untouched. Revoke the inactive token
  // before the callback overwrites that slot: a failure then retries the same deletion (a 404 counts
  // as success) instead of losing the token id.
  const rotateCredentials: TRotationFactoryRotateCredentials<
    THcpTerraformTeamTokenRotationGeneratedCredentials
  > = async (credentialsToRevoke, callback) => {
    const credentials = await $createToken();

    try {
      if (credentialsToRevoke?.tokenId) {
        await $deleteToken(credentialsToRevoke.tokenId, [credentialsToRevoke.token, credentials.token]);
      }

      return await callback(credentials);
    } catch (error: unknown) {
      await $retireCreatedToken(credentials, [credentialsToRevoke?.token]);
      throw toSafeError(error, [credentials.token, credentialsToRevoke?.token, apiToken]);
    }
  };

  const getSecretsPayload: TRotationFactoryGetSecretsPayload<THcpTerraformTeamTokenRotationGeneratedCredentials> = (
    generatedCredentials
  ) => [
    { key: secretsMapping.tokenId, value: generatedCredentials.tokenId },
    { key: secretsMapping.token, value: generatedCredentials.token }
  ];

  return {
    issueCredentials,
    revokeCredentials,
    rotateCredentials,
    getSecretsPayload
  };
};
