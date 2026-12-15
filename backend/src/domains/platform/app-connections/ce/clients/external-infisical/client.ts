import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { safeRequest } from "@app/lib/validator";
import { TIdentityUaDALFactory } from "@app/services/identity-ua/identity-ua-dal";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { ExternalInfisicalConnectionMethod } from "../../models/providers/external-infisical/external-infisical-connection-enums";
import { TExternalInfisicalConnectionConfig } from "../../models/providers/external-infisical/external-infisical-connection-types";

export type TRemoteProject = {
  id: string;
  name: string;
  slug: string;
  environments: Array<{ id: string; name: string; slug: string }>;
};

export type TRemoteEnvironmentFolderTree = Record<
  string,
  { id: string; name: string; slug: string; folders: Array<{ id: string; name: string; path: string }> }
>;

export const externalInfisicalConnectionOption = () => {
  return {
    name: "Infisical" as const,
    app: AppConnectionProvider.ExternalInfisical as const,
    methods: Object.values(ExternalInfisicalConnectionMethod) as [
      ExternalInfisicalConnectionMethod.MachineIdentityUniversalAuth
    ]
  };
};

type TExternalInfisicalCredentials = {
  instanceUrl: string;
  machineIdentityClientId: string;
  machineIdentityClientSecret: string;
};

// Only validating a new connection's config checks that its machine identity is not one of this instance's own
type TExternalInfisicalValidationDeps = { identityUaDAL: Pick<TIdentityUaDALFactory, "findOne"> };

/** Talks to another Infisical instance as one connection's machine identity (Universal Auth). */
export class ExternalInfisicalClient {
  constructor(connection: { credentials: TExternalInfisicalCredentials });

  constructor(connection: TExternalInfisicalConnectionConfig, deps: TExternalInfisicalValidationDeps);

  constructor(
    private readonly connection: { credentials: TExternalInfisicalCredentials } | TExternalInfisicalConnectionConfig,
    private readonly deps?: TExternalInfisicalValidationDeps
  ) {}

  async getAccessToken(): Promise<string> {
    const { instanceUrl, machineIdentityClientId, machineIdentityClientSecret } = this.connection.credentials;

    const { data } = await safeRequest.post<{ accessToken: string; expiresIn: number; tokenType: string }>(
      `${instanceUrl}/api/v1/auth/universal-auth/login`,
      {
        clientId: machineIdentityClientId,
        clientSecret: machineIdentityClientSecret
      }
    );

    return data.accessToken;
  }

  async validateCredentials() {
    const { credentials: inputCredentials } = this.connection as TExternalInfisicalConnectionConfig;
    const { identityUaDAL } = this.deps as TExternalInfisicalValidationDeps;

    const localIdentity = await identityUaDAL.findOne({
      clientId: inputCredentials.machineIdentityClientId
    });

    if (localIdentity) {
      throw new RuleViolationError({
        message:
          "Cannot create an Infisical connection targeting the same instance. Use a machine identity from a different Infisical instance."
      });
    }

    try {
      await this.getAccessToken();
    } catch (error: unknown) {
      if (isBadRequestError(error)) {
        throw error;
      }
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to validate connection: verify credentials"
      });
    }

    return inputCredentials;
  }

  async listProjects(): Promise<TRemoteProject[]> {
    const headers = await this.authHeaders();
    try {
      const { data } = await safeRequest.get<{
        projects: Array<{
          id: string;
          name: string;
          slug: string;
          environments?: Array<{ id: string; name: string; slug: string }>;
        }>;
      }>(`${this.baseUrl}/api/v1/projects`, { headers, params: { type: "secret-manager" } });
      return (data.projects ?? []).map((p) => ({
        id: p.id,
        name: p.name,
        slug: p.slug,
        environments: p.environments ?? []
      }));
    } catch (error: unknown) {
      if (isBadRequestError(error)) {
        throw error;
      }
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to list projects from remote Infisical: ${error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to list projects from remote Infisical",
        cause: error as Error
      });
    }
  }

  async getEnvironmentFolderTree(projectId: string): Promise<TRemoteEnvironmentFolderTree> {
    const headers = await this.authHeaders();
    try {
      const { data } = await safeRequest.get<TRemoteEnvironmentFolderTree>(
        `${this.baseUrl}/api/v1/projects/${projectId}/environment-folder-tree`,
        { headers }
      );
      return data ?? {};
    } catch (error: unknown) {
      if (isBadRequestError(error)) {
        throw error;
      }
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to get folder tree from remote Infisical: ${error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to get folder tree from remote Infisical",
        cause: error as Error
      });
    }
  }

  private async authHeaders() {
    const token = await this.getAccessToken();
    return { Authorization: `Bearer ${token}` };
  }

  private get baseUrl() {
    return this.connection.credentials.instanceUrl.replace(/\/$/, "");
  }
}
