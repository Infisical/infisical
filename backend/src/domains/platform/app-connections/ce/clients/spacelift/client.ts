import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { removeTrailingSlash } from "@app/lib/fn";
import { safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { SpaceliftConnectionMethod } from "../../models/providers/spacelift/spacelift-connection-enums";
import { TSpaceliftConnectionConfig } from "../../models/providers/spacelift/spacelift-connection-types";

const SPACELIFT_ALLOWED_DOMAIN_SUFFIXES = ["spacelift.io"];

type TSpaceliftContext = {
  id: string;
  name: string;
};

export const spaceliftConnectionOption = () => ({
  name: "Spacelift" as const,
  app: AppConnectionProvider.Spacelift as const,
  methods: Object.values(SpaceliftConnectionMethod) as [SpaceliftConnectionMethod.ApiKeySecret]
});

/** Talks to the Spacelift GraphQL API with one connection's API key. */
export class SpaceliftClient {
  constructor(private readonly connection: Pick<TSpaceliftConnectionConfig, "credentials">) {}

  private resolveInstanceUrl() {
    const rawUrl = removeTrailingSlash(this.connection.credentials.apiUrl);

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new RuleViolationError({ message: "Invalid Spacelift URL" });
    }

    if (parsed.protocol !== "https:") {
      throw new RuleViolationError({ message: "Spacelift URL must use HTTPS" });
    }

    const { hostname } = parsed;
    const isAllowedHost = SPACELIFT_ALLOWED_DOMAIN_SUFFIXES.some(
      (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`)
    );
    if (!isAllowedHost) {
      throw new RuleViolationError({
        message: "Spacelift URL must end with spacelift.io"
      });
    }

    return rawUrl;
  }

  async validateCredentials() {
    const instanceUrl = this.resolveInstanceUrl();
    const { apiKeyId, apiKeySecret } = this.connection.credentials;

    try {
      const { data } = await safeRequest.post<{
        data?: { apiKeyUser?: { jwt: string } };
        errors?: { message: string }[];
      }>(
        `${instanceUrl}/graphql`,
        {
          query: `mutation GetSpaceliftToken($id: ID!, $secret: String!) { apiKeyUser(id: $id, secret: $secret) { jwt } }`,
          variables: { id: apiKeyId, secret: apiKeySecret }
        },
        {
          headers: {
            "Content-Type": "application/json"
          }
        }
      );

      if (data.errors?.length) {
        throw new RuleViolationError({
          message: `Failed to validate Spacelift credentials: ${data.errors[0].message}`
        });
      }

      if (!data.data?.apiKeyUser?.jwt) {
        throw new RuleViolationError({
          message: "Failed to validate Spacelift credentials: no JWT returned"
        });
      }
    } catch (error: unknown) {
      if (isBadRequestError(error)) {
        throw error;
      }

      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate Spacelift credentials: ${error.message}`
        });
      }

      throw new RuleViolationError({
        message: "Failed to validate Spacelift credentials - verify the API URL and credentials are correct"
      });
    }

    return this.connection.credentials;
  }

  async listContexts(): Promise<TSpaceliftContext[]> {
    const instanceUrl = removeTrailingSlash(this.connection.credentials.apiUrl);
    const { apiKeyId, apiKeySecret } = this.connection.credentials;

    const { data: authData } = await safeRequest.post<{
      data?: { apiKeyUser?: { jwt: string } };
      errors?: { message: string }[];
    }>(`${instanceUrl}/graphql`, {
      query: `mutation GetSpaceliftToken($id: ID!, $secret: String!) { apiKeyUser(id: $id, secret: $secret) { jwt } }`,
      variables: { id: apiKeyId, secret: apiKeySecret }
    });

    if (authData.errors?.length || !authData.data?.apiKeyUser?.jwt) {
      throw new RuleViolationError({
        message: "Failed to authenticate with Spacelift"
      });
    }

    const { jwt } = authData.data.apiKeyUser;

    const { data: contextData } = await safeRequest.post<{
      data?: { contexts?: TSpaceliftContext[] };
      errors?: { message: string }[];
    }>(
      `${instanceUrl}/graphql`,
      {
        query: `{ contexts { id name } }`
      },
      {
        headers: {
          Authorization: `Bearer ${jwt}`
        }
      }
    );

    if (contextData.errors?.length) {
      throw new RuleViolationError({
        message: `Failed to list Spacelift contexts: ${contextData.errors[0].message}`
      });
    }

    return contextData.data?.contexts ?? [];
  }
}
