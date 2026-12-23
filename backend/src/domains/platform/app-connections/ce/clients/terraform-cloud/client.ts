import { AxiosError, AxiosResponse } from "axios";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TerraformCloudConnectionMethod } from "../../models/providers/terraform-cloud/terraform-cloud-connection-enums";
import {
  TTerraformCloudConnectionConfig,
  TTerraformCloudOrganization,
  TTerraformCloudVariableSet,
  TTerraformCloudWorkspace
} from "../../models/providers/terraform-cloud/terraform-cloud-connection-types";

export const TERRAFORM_CLOUD_MAX_PAGES = 50;

// Bound even a provider-reported total to 100,000 resources at the requested page size.
const ABSOLUTE_MAX_PAGES = 1000;

type TTerraformPage<T> = {
  data: T[];
  links?: { next?: string };
  meta?: { pagination?: { "total-pages"?: number } };
};

const TERRAFORM_CLOUD_PERMISSION_HINT =
  'The connection token must be an organization owner token or a user or team token with the "Manage teams" permission.';

type TTerraformCloudErrorBody = {
  errors?: { title?: string; detail?: string }[];
};

const terraformCloudErrorDetail = (error: unknown) => {
  if (error instanceof AxiosError) {
    const details = (error.response?.data as TTerraformCloudErrorBody | undefined)?.errors
      ?.map((item) => item.detail || item.title)
      .filter((item): item is string => Boolean(item));

    if (details?.length) return details.join("; ");
    return error.message || "Unknown error";
  }

  return error instanceof Error && error.message ? error.message : "Unknown error";
};

const isTerraformCloudPermissionError = (error: unknown) =>
  error instanceof AxiosError && (error.response?.status === 403 || error.response?.status === 404);

export const terraformCloudConnectionOption = () => ({
  name: "Terraform Cloud" as const,
  app: AppConnectionProvider.TerraformCloud as const,
  methods: Object.values(TerraformCloudConnectionMethod) as [TerraformCloudConnectionMethod.ApiToken]
});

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

  async listOrganizationNames() {
    const {
      credentials: { apiToken }
    } = this.connection;

    try {
      const organizations = await this.fetchAllPages<{ id: string; attributes: { name: string } }>(
        `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/organizations`
      );

      return organizations.map((organization) => ({
        id: organization.id,
        name: organization.attributes.name
      }));
    } catch (error: unknown) {
      const detail = terraformCloudErrorDetail(error).split(apiToken).join("********");

      throw new RuleViolationError({
        message: `Failed to list HCP Terraform organizations. HCP Terraform responded: "${detail}".`
      });
    }
  }

  async listTeams(organizationName: string) {
    const organization = organizationName.trim();
    if (!organization) {
      throw new RuleViolationError({ message: "Organization name required" });
    }

    const {
      credentials: { apiToken }
    } = this.connection;

    try {
      const teams = await this.fetchAllPages<{ id: string; attributes: { name: string } }>(
        `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/organizations/${encodeURIComponent(organization)}/teams`
      );

      return teams.map((team) => ({
        id: team.id,
        name: team.attributes.name
      }));
    } catch (error: unknown) {
      if (error instanceof RuleViolationError) throw error;

      const detail = terraformCloudErrorDetail(error).split(apiToken).join("********");
      const hint = isTerraformCloudPermissionError(error) ? ` ${TERRAFORM_CLOUD_PERMISSION_HINT}` : "";

      throw new RuleViolationError({
        message: `Failed to list HCP Terraform teams for organization '${organization}'. HCP Terraform responded: "${detail}".${hint}`
      });
    }
  }

  private get headers() {
    return {
      Authorization: `Bearer ${this.connection.credentials.apiToken}`,
      "Content-Type": "application/vnd.api+json"
    };
  }

  private async fetchAllPages<T>(url: string): Promise<T[]> {
    const results: T[] = [];
    const visitedUrls = new Set<string>();
    const initialUrl = new URL(url);
    initialUrl.searchParams.set("page[size]", "100");
    let nextUrl: string | null = initialUrl.href;
    let pageLimit = TERRAFORM_CLOUD_MAX_PAGES;

    while (nextUrl && visitedUrls.size < pageLimit) {
      if (visitedUrls.has(nextUrl)) {
        logger.warn(
          { pagesFetched: visitedUrls.size },
          "HCP Terraform returned a repeated next page link; stopped paging"
        );
        return results;
      }
      visitedUrls.add(nextUrl);

      // eslint-disable-next-line no-await-in-loop
      const res: AxiosResponse<TTerraformPage<T>> = await request.get(nextUrl, { headers: this.headers });
      if (visitedUrls.size === 1) {
        const total = res.data.meta?.pagination?.["total-pages"];
        if (typeof total === "number" && Number.isSafeInteger(total) && total > 0) {
          pageLimit = Math.min(total, ABSOLUTE_MAX_PAGES);
        }
      }
      results.push(...res.data.data);
      nextUrl = res.data.links?.next || null;
    }

    if (nextUrl) {
      logger.warn(
        { pagesFetched: visitedUrls.size, itemsFetched: results.length },
        `Stopped listing HCP Terraform resources after ${pageLimit} pages; some results were not returned`
      );
    }

    return results;
  }
}
