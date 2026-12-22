import { isAxiosError } from "axios";
import jwt from "jsonwebtoken";

import {
  requestGitHubInstallationAccessToken,
  signGitHubAppJwt
} from "@app/domains/platform/app-connections/ce/module";
import { request } from "@app/lib/config/request";
import { BadRequestError, InternalServerError } from "@app/lib/errors";
import { sanitizeString } from "@app/lib/fn";
import { alphaNumericNanoId } from "@app/lib/nanoid";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { DynamicSecretGithubSchema, TDynamicProviderFns } from "./models";

interface GitHubInstallationTokenResponse {
  token: string;
  expires_at: string; // ISO 8601 timestamp e.g., "2024-01-15T12:00:00Z"
  permissions?: Record<string, string>;
  repository_selection?: string;
}

interface TGithubProviderInputs {
  appId: number;
  installationId: number;
  privateKey: string;
}

export const GithubProvider = (): TDynamicProviderFns => {
  const validateProviderInputs = async (inputs: unknown) => {
    const providerInputs = await DynamicSecretGithubSchema.parseAsync(inputs);
    return providerInputs;
  };

  const $generateGitHubInstallationAccessToken = async (
    credentials: TGithubProviderInputs
  ): Promise<GitHubInstallationTokenResponse> => {
    const { appId, installationId, privateKey } = credentials;

    let appJwt: string;
    try {
      appJwt = signGitHubAppJwt(String(appId), privateKey, {
        iatBackdateSeconds: 5,
        expiresInSeconds: 60,
        trimKeyLines: false
      });
    } catch (error) {
      let message = "Failed to sign JWT.";
      if (error instanceof jwt.JsonWebTokenError) {
        message += ` JsonWebTokenError: ${error.message}`;
      }
      throw new InternalServerError({
        message
      });
    }

    try {
      const response = await requestGitHubInstallationAccessToken<GitHubInstallationTokenResponse>({
        apiUrl: IntegrationUrls.GITHUB_API_URL,
        installationId,
        appJwt,
        accept: "application/vnd.github.v3+json",
        send: (requestConfig) => request.request<GitHubInstallationTokenResponse>(requestConfig)
      });

      if (response.status === 201 && response.data.token) {
        return response.data; // Includes token, expires_at, permissions, repository_selection
      }

      throw new InternalServerError({
        message: `GitHub API responded with unexpected status ${response.status}: ${JSON.stringify(response.data)}`
      });
    } catch (error) {
      let message = "Failed to fetch GitHub installation access token.";
      if (isAxiosError(error) && error.response) {
        const githubErrorMsg =
          (error.response.data as { message?: string })?.message || JSON.stringify(error.response.data);
        message += ` GitHub API Error: ${error.response.status} - ${githubErrorMsg}`;

        // Classify as BadRequestError for auth-related issues (401, 403, 404) which might be due to user input
        if ([401, 403, 404].includes(error.response.status)) {
          throw new BadRequestError({ message });
        }
      }

      throw new InternalServerError({ message });
    }
  };

  const validateConnection = async (inputs: unknown) => {
    const providerInputs = await validateProviderInputs(inputs);
    try {
      await $generateGitHubInstallationAccessToken(providerInputs);
      return true;
    } catch (err) {
      const sanitizedErrorMessage = sanitizeString({
        unsanitizedString: (err as Error)?.message,
        tokens: [providerInputs.privateKey, String(providerInputs.appId), String(providerInputs.installationId)]
      });
      throw new BadRequestError({
        message: `Failed to connect with provider: ${sanitizedErrorMessage}`
      });
    }
  };

  const create = async (data: { inputs: unknown }) => {
    const { inputs } = data;
    const providerInputs = await validateProviderInputs(inputs);

    try {
      const ghTokenData = await $generateGitHubInstallationAccessToken(providerInputs);
      const entityId = alphaNumericNanoId(32);

      return {
        entityId,
        data: {
          TOKEN: ghTokenData.token,
          EXPIRES_AT: ghTokenData.expires_at,
          PERMISSIONS: ghTokenData.permissions,
          REPOSITORY_SELECTION: ghTokenData.repository_selection
        }
      };
    } catch (err) {
      const sanitizedErrorMessage = sanitizeString({
        unsanitizedString: (err as Error)?.message,
        tokens: [providerInputs.privateKey, String(providerInputs.appId), String(providerInputs.installationId)]
      });
      throw new BadRequestError({
        message: `Failed to create lease from provider: ${sanitizedErrorMessage}`
      });
    }
  };

  const revoke = async (_inputs: unknown, entityId: string) => {
    // The token isn't stored at creation time, so we can't call DELETE /installation/token.
    return { entityId };
  };

  const renew = async () => {
    // No renewal
    throw new BadRequestError({ message: "Github dynamic secret does not support renewal" });
  };

  return {
    validateProviderInputs,
    validateConnection,
    create,
    revoke,
    renew
  };
};
