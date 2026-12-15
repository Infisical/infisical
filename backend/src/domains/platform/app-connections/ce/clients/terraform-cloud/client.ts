import { AxiosError, AxiosResponse } from "axios";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TerraformCloudConnectionMethod } from "../../models/providers/terraform-cloud/terraform-cloud-connection-enums";
import {
  TTerraformCloudConnectionConfig,
  TTerraformCloudOrganization,
  TTerraformCloudVariableSet,
  TTerraformCloudWorkspace
} from "../../models/providers/terraform-cloud/terraform-cloud-connection-types";

export const terraformCloudConnectionOption = () => ({
  name: "Terraform Cloud" as const,
  app: AppConnectionProvider.TerraformCloud as const,
  methods: Object.values(TerraformCloudConnectionMethod) as [TerraformCloudConnectionMethod.ApiToken]
});

/** Talks to the Terraform Cloud API with one connection's API token. */
export class TerraformCloudClient {
  constructor(private readonly connection: Pick<TTerraformCloudConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { credentials: inputCredentials } = this.connection;

    let response: AxiosResponse<{ data: TTerraformCloudOrganization[] }> | null = null;

    try {
      response = await request.get<{ data: TTerraformCloudOrganization[] }>(
        `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/organizations`,
        {
          headers: {
            Authorization: `Bearer ${inputCredentials.apiToken}`,
            "Content-Type": "application/vnd.api+json"
          }
        }
      );
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to validate connection: verify credentials"
      });
    }

    if (!response?.data) {
      throw new ExternalSystemError({
        message: "Failed to get organizations: Response was empty"
      });
    }

    return inputCredentials;
  }

  async listOrganizations(): Promise<TTerraformCloudOrganization[]> {
    const orgEntities = await this.fetchAllPages<{ id: string; attributes: { name: string } }>(
      `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/organizations`
    );

    const orgsWithVariableSetsAndWorkspaces: TTerraformCloudOrganization[] = [];

    const variableSetPromises = orgEntities.map((org) =>
      this.fetchAllPages<{ id: string; attributes: { name: string; description?: string; global?: boolean } }>(
        `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/organizations/${org.id}/varsets`
      ).catch(() => [])
    );

    const workspacePromises = orgEntities.map((org) =>
      this.fetchAllPages<{ id: string; attributes: { name: string } }>(
        `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/organizations/${org.id}/workspaces`
      ).catch(() => [])
    );

    const [variableSetResults, workspaceResults] = await Promise.all([
      Promise.all(variableSetPromises),
      Promise.all(workspacePromises)
    ]);

    for (let i = 0; i < orgEntities.length; i += 1) {
      const org = orgEntities[i];
      const variableSetsData = variableSetResults[i];
      const workspacesData = workspaceResults[i];

      const variableSets: TTerraformCloudVariableSet[] = variableSetsData.map((varSet) => ({
        id: varSet.id,
        name: varSet.attributes.name,
        description: varSet.attributes.description,
        global: varSet.attributes.global
      }));

      const workspaces: TTerraformCloudWorkspace[] = workspacesData.map((workspace) => ({
        id: workspace.id,
        name: workspace.attributes.name
      }));

      orgsWithVariableSetsAndWorkspaces.push({
        id: org.id,
        name: org.attributes.name,
        variableSets,
        workspaces
      });
    }

    return orgsWithVariableSetsAndWorkspaces;
  }

  private get headers() {
    return {
      Authorization: `Bearer ${this.connection.credentials.apiToken}`,
      "Content-Type": "application/vnd.api+json"
    };
  }

  private async fetchAllPages<T>(url: string): Promise<T[]> {
    let results: T[] = [];
    let nextUrl: string | null = url;

    while (nextUrl) {
      // eslint-disable-next-line no-await-in-loop
      const res: AxiosResponse<{ data: T[]; links?: { next?: string } }> = await request.get(nextUrl, {
        headers: this.headers
      });
      results = results.concat(res.data.data);
      nextUrl = res.data.links?.next || null;
    }

    return results;
  }
}
