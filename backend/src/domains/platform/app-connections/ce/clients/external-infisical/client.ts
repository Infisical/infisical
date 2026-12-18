import { RuleViolationError } from "@app/domains/lib/errors";
import { TUniversalAuthService } from "@app/domains/platform/machine-identities/ce/module";
import { safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { ExternalInfisicalConnectionMethod } from "../../models/providers/external-infisical/external-infisical-connection-enums";
import { TExternalInfisicalConnectionConfig } from "../../models/providers/external-infisical/external-infisical-connection-types";
import { toExternalInfisicalError } from "./errors";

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
type TExternalInfisicalValidationDeps = { universalAuthService: Pick<TUniversalAuthService, "clientIdExists"> };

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
    const { universalAuthService } = this.deps as TExternalInfisicalValidationDeps;

    if (await universalAuthService.clientIdExists(inputCredentials.machineIdentityClientId)) {
      throw new RuleViolationError({
        message:
          "Cannot create an Infisical connection targeting the same instance. Use a machine identity from a different Infisical instance."
      });
    }

    try {
      await this.getAccessToken();
    } catch (error: unknown) {
      throw toExternalInfisicalError(error, {
        axiosPrefix: "Failed to validate credentials",
        fallbackMessage: "Unable to validate connection: verify credentials",
        includeCause: false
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
      throw toExternalInfisicalError(error, {
        axiosPrefix: "Failed to list projects from remote Infisical",
        fallbackMessage: "Unable to list projects from remote Infisical",
        includeCause: true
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
      throw toExternalInfisicalError(error, {
        axiosPrefix: "Failed to get folder tree from remote Infisical",
        fallbackMessage: "Unable to get folder tree from remote Infisical",
        includeCause: true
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
