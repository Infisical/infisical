import { AxiosError, AxiosResponse } from "axios";

import { request } from "@app/lib/config/request";
import { BadRequestError, InternalServerError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { TerraformCloudConnectionMethod } from "./terraform-cloud-connection-enums";
import {
  TTerraformCloudConnection,
  TTerraformCloudConnectionConfig,
  TTerraformCloudOrganization,
  TTerraformCloudOrganizationName,
  TTerraformCloudTeam,
  TTerraformCloudVariableSet,
  TTerraformCloudWorkspace
} from "./terraform-cloud-connection-types";

const terraformCloudHeaders = (apiToken: string) => ({
  Authorization: `Bearer ${apiToken}`,
  "Content-Type": "application/vnd.api+json"
});

export const TERRAFORM_CLOUD_MAX_PAGES = 50;

// HCP Terraform paginates JSON:API collections with `links.next` set to the next page URL.
const fetchAllPages = async <T>(url: string, headers: Record<string, string>): Promise<T[]> => {
  const results: T[] = [];
  const visitedUrls = new Set<string>();
  let nextUrl: string | null = url;

  while (nextUrl && visitedUrls.size < TERRAFORM_CLOUD_MAX_PAGES) {
    if (visitedUrls.has(nextUrl)) {
      logger.warn(
        { pagesFetched: visitedUrls.size },
        "HCP Terraform returned a repeated next page link; stopped paging"
      );
      return results;
    }
    visitedUrls.add(nextUrl);

    // eslint-disable-next-line no-await-in-loop
    const res: AxiosResponse<{ data: T[]; links?: { next?: string } }> = await request.get(nextUrl, { headers });
    results.push(...res.data.data);
    nextUrl = res.data.links?.next || null;
  }

  if (nextUrl) {
    logger.warn(
      { pagesFetched: visitedUrls.size, itemsFetched: results.length },
      `Stopped listing HCP Terraform resources after ${TERRAFORM_CLOUD_MAX_PAGES} pages; some results were not returned`
    );
  }

  return results;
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

export const getTerraformCloudConnectionListItem = () => {
  return {
    name: "Terraform Cloud" as const,
    app: AppConnection.TerraformCloud as const,
    methods: Object.values(TerraformCloudConnectionMethod) as [TerraformCloudConnectionMethod.ApiToken]
  };
};

export const validateTerraformCloudConnectionCredentials = async (config: TTerraformCloudConnectionConfig) => {
  const { credentials: inputCredentials } = config;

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
      throw new BadRequestError({
        message: `Failed to validate credentials: ${error.message || "Unknown error"}`
      });
    }
    throw new BadRequestError({
      message: "Unable to validate connection: verify credentials"
    });
  }

  if (!response?.data) {
    throw new InternalServerError({
      message: "Failed to get organizations: Response was empty"
    });
  }

  return inputCredentials;
};

export const listOrganizations = async (
  appConnection: TTerraformCloudConnection
): Promise<TTerraformCloudOrganization[]> => {
  const {
    credentials: { apiToken }
  } = appConnection;

  const headers = terraformCloudHeaders(apiToken);

  const orgEntities = await fetchAllPages<{ id: string; attributes: { name: string } }>(
    `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/organizations`,
    headers
  );

  const orgsWithVariableSetsAndWorkspaces: TTerraformCloudOrganization[] = [];

  const variableSetPromises = orgEntities.map((org) =>
    fetchAllPages<{ id: string; attributes: { name: string; description?: string; global?: boolean } }>(
      `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/organizations/${org.id}/varsets`,
      headers
    ).catch(() => [])
  );

  const workspacePromises = orgEntities.map((org) =>
    fetchAllPages<{ id: string; attributes: { name: string } }>(
      `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/organizations/${org.id}/workspaces`,
      headers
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
};

// Organizations only, without the per-organization variable set and workspace lookups listOrganizations makes.
export const listOrganizationNames = async (
  appConnection: TTerraformCloudConnection
): Promise<TTerraformCloudOrganizationName[]> => {
  const {
    credentials: { apiToken }
  } = appConnection;

  try {
    const organizations = await fetchAllPages<{ id: string; attributes: { name: string } }>(
      `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/organizations`,
      terraformCloudHeaders(apiToken)
    );

    return organizations.map((organization) => ({
      id: organization.id,
      name: organization.attributes.name
    }));
  } catch (error: unknown) {
    const detail = terraformCloudErrorDetail(error).split(apiToken).join("********");

    throw new BadRequestError({
      message: `Failed to list HCP Terraform organizations. HCP Terraform responded: "${detail}".`
    });
  }
};

export const listTeams = async (
  appConnection: TTerraformCloudConnection,
  organizationName: string
): Promise<TTerraformCloudTeam[]> => {
  const organization = organizationName.trim();
  if (!organization) {
    throw new BadRequestError({ message: "Organization name required" });
  }

  const {
    credentials: { apiToken }
  } = appConnection;

  try {
    const teams = await fetchAllPages<{ id: string; attributes: { name: string } }>(
      `${IntegrationUrls.TERRAFORM_CLOUD_API_URL}/api/v2/organizations/${encodeURIComponent(organization)}/teams`,
      terraformCloudHeaders(apiToken)
    );

    return teams.map((team) => ({
      id: team.id,
      name: team.attributes.name
    }));
  } catch (error: unknown) {
    if (error instanceof BadRequestError) throw error;

    const detail = terraformCloudErrorDetail(error).split(apiToken).join("********");
    const hint = isTerraformCloudPermissionError(error) ? ` ${TERRAFORM_CLOUD_PERMISSION_HINT}` : "";

    throw new BadRequestError({
      message: `Failed to list HCP Terraform teams for organization '${organization}'. HCP Terraform responded: "${detail}".${hint}`
    });
  }
};
