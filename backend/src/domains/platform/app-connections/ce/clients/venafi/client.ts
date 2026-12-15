import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { isBadRequestError } from "@app/lib/errors/guards";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { VenafiConnectionMethod, VenafiRegion } from "../../models/providers/venafi/venafi-connection-enums";
import { TVenafiConnectionConfig } from "../../models/providers/venafi/venafi-connection-types";

type TVenafiCredentials = {
  apiKey: string;
  region: VenafiRegion;
};

type TVenafiApplication = {
  id: string;
  name: string;
};

type TVenafiIssuingTemplate = {
  id: string;
  name: string;
};

type TVenafiApplicationDetail = {
  id: string;
  name: string;
  certificateIssuingTemplateAliasIdMap: Record<string, string>;
};

type TVenafiApplicationsResponse = {
  applications: TVenafiApplicationDetail[];
};

type TVenafiIssuingTemplateDetail = {
  id: string;
  name: string;
  certificateAuthority: string;
};

type TVenafiIssuingTemplatesResponse = {
  certificateIssuingTemplates: TVenafiIssuingTemplateDetail[];
};

const VENAFI_REGION_BASE_URLS: Record<VenafiRegion, string> = {
  [VenafiRegion.US]: "https://api.venafi.cloud",
  [VenafiRegion.EU]: "https://api.eu.venafi.cloud",
  [VenafiRegion.AU]: "https://api.au.venafi.cloud",
  [VenafiRegion.UK]: "https://api.uk.venafi.cloud",
  [VenafiRegion.SG]: "https://api.sg.venafi.cloud",
  [VenafiRegion.CA]: "https://api.ca.venafi.cloud"
};

export const venafiBaseUrl = (region: VenafiRegion): string => {
  return VENAFI_REGION_BASE_URLS[region];
};

export const venafiHeaders = (apiKey: string) => ({
  "tppl-api-key": apiKey,
  Accept: "application/json"
});

export const venafiConnectionOption = () => {
  return {
    name: "Venafi TLS Protect Cloud" as const,
    app: AppConnectionProvider.Venafi as const,
    methods: Object.values(VenafiConnectionMethod) as [VenafiConnectionMethod.ApiKey]
  };
};

/** Talks to the Venafi TLS Protect Cloud API with one connection's API key and region. */
export class VenafiClient {
  constructor(private readonly connection: Pick<TVenafiConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { apiKey, region } = this.connection.credentials as TVenafiCredentials;

    const baseUrl = venafiBaseUrl(region);

    try {
      const resp = await request.get(`${baseUrl}/v1/useraccounts`, {
        headers: venafiHeaders(apiKey)
      });

      if (resp.data === null) {
        throw new RuleViolationError({
          message: "Unable to validate connection: Invalid API key provided."
        });
      }
    } catch (error: unknown) {
      if (isBadRequestError(error)) {
        throw error;
      }
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          message: `Failed to validate credentials: ${error.response?.data?.error || error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: `Failed to validate credentials: ${(error as Error)?.message || "Unknown error"}`
      });
    }

    return this.connection.credentials;
  }

  async listApplications(): Promise<TVenafiApplication[]> {
    const { apiKey, region } = this.connection.credentials as TVenafiCredentials;
    const baseUrl = venafiBaseUrl(region);

    try {
      const { data } = await request.get<TVenafiApplicationsResponse>(`${baseUrl}/outagedetection/v1/applications`, {
        headers: venafiHeaders(apiKey)
      });

      return (data.applications || []).map((app) => ({
        id: app.id,
        name: app.name
      }));
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          message: `Failed to list Venafi applications: ${error.response?.data?.error || error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: `Failed to list Venafi applications: ${(error as Error)?.message || "Unknown error"}`
      });
    }
  }

  async listIssuingTemplates(applicationId: string): Promise<TVenafiIssuingTemplate[]> {
    const { apiKey, region } = this.connection.credentials as TVenafiCredentials;
    const baseUrl = venafiBaseUrl(region);

    try {
      // Fetch the application detail to get its linked template IDs
      const { data: appData } = await request.get<TVenafiApplicationDetail>(
        `${baseUrl}/outagedetection/v1/applications/${encodeURIComponent(applicationId)}`,
        {
          headers: venafiHeaders(apiKey)
        }
      );

      const templateAliasMap = appData.certificateIssuingTemplateAliasIdMap;
      if (!templateAliasMap || Object.keys(templateAliasMap).length === 0) {
        return [];
      }

      const templateIds = new Set(Object.values(templateAliasMap));

      // Fetch all issuing templates and filter to those linked to this application
      const { data: templatesData } = await request.get<TVenafiIssuingTemplatesResponse>(
        `${baseUrl}/v1/certificateissuingtemplates`,
        {
          headers: venafiHeaders(apiKey)
        }
      );

      return (templatesData.certificateIssuingTemplates || [])
        .filter((template) => templateIds.has(template.id))
        .map((template) => ({
          id: template.id,
          name: template.name
        }));
    } catch (error: unknown) {
      if (isBadRequestError(error)) throw error;
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
          message: `Failed to list Venafi issuing templates: ${error.response?.data?.error || error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: `Failed to list Venafi issuing templates: ${(error as Error)?.message || "Unknown error"}`
      });
    }
  }
}
