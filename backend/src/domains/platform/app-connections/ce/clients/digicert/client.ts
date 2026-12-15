import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { logger } from "@app/lib/logger";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { DIGICERT_AUTH_HEADER } from "../../models/providers/digicert/digicert-connection-constants";
import { DigiCertConnectionMethod, DigiCertRegion } from "../../models/providers/digicert/digicert-connection-enums";
import {
  TDigiCertConnectionConfig,
  TDigiCertOrganization,
  TDigiCertProduct
} from "../../models/providers/digicert/digicert-connection-types";
import { digiCertErrorMessage } from "./errors";

export const digiCertConnectionOption = () => {
  return {
    name: "DigiCert" as const,
    app: AppConnectionProvider.DigiCert as const,
    methods: Object.values(DigiCertConnectionMethod) as [DigiCertConnectionMethod.ApiKey]
  };
};

export const digiCertApiBaseUrl = (input: { region: DigiCertRegion }): string => {
  switch (input.region) {
    case DigiCertRegion.EU:
      return IntegrationUrls.DIGICERT_SERVICES_API_URL_EU;
    case DigiCertRegion.US:
    default:
      return IntegrationUrls.DIGICERT_SERVICES_API_URL;
  }
};

type TDigiCertOrganizationsResponse = {
  organizations: {
    id: number;
    name: string;
    display_name?: string;
    status?: string;
  }[];
};

const DIGICERT_CS_VALIDATION_TYPE_BY_PRODUCT: Record<string, string> = {
  code_signing: "cs",
  code_signing_ev: "ev_cs"
};

export const DIGICERT_CS_PRODUCT_NAME_IDS = new Set(Object.keys(DIGICERT_CS_VALIDATION_TYPE_BY_PRODUCT));

type TDigiCertOrgValidationResponse = {
  validations?: { type?: string; status?: string }[];
};

export const isDigiCertOrgValidatedForProduct = (
  validations: { type?: string; status?: string }[] | undefined,
  productNameId: string
): boolean => {
  const requiredType = DIGICERT_CS_VALIDATION_TYPE_BY_PRODUCT[productNameId] ?? "cs";
  return (validations ?? []).some(
    (validation) => validation.type === requiredType && (validation.status ?? "").toLowerCase() === "active"
  );
};

type TDigiCertOrdersResponse = {
  page?: { total?: number; limit?: number; offset?: number };
  orders?: {
    id: number;
    status?: string;
    certificate?: { common_name?: string; valid_till?: string };
    organization?: { name?: string };
  }[];
};

export type TDigiCertOrder = {
  orderId: number;
  commonName: string;
  organizationName: string;
  status: string;
  validTill?: string;
};

const DIGICERT_ORDERS_PAGE_SIZE = 1000;
const DIGICERT_ORDERS_MAX_PAGES = 20;

type TDigiCertProductsResponse = {
  products: {
    name_id: string;
    name: string;
    type?: string;
    validation_type?: string;
    signature_hash_types?: { allowed_hash_types?: { id?: string }[] };
  }[];
};

const DIGICERT_PRODUCT_LIST_TIMEOUT_MS = 20_000;

/** Talks to the DigiCert CertCentral Services API with one connection's API key and region. */
export class DigiCertClient {
  constructor(private readonly connection: Pick<TDigiCertConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { credentials: inputCredentials } = this.connection;
    const baseUrl = digiCertApiBaseUrl(inputCredentials);

    try {
      await request.get(`${baseUrl}/organization`, {
        headers: {
          [DIGICERT_AUTH_HEADER]: inputCredentials.apiKey,
          "Content-Type": "application/json"
        }
      });
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${digiCertErrorMessage(error)}`
        });
      }
      throw new RuleViolationError({
        message: `Unable to validate connection: ${(error as Error).message || "Verify credentials"}`
      });
    }

    return inputCredentials;
  }

  async listOrganizations(): Promise<TDigiCertOrganization[]> {
    const { apiKey } = this.connection.credentials;
    const baseUrl = digiCertApiBaseUrl(this.connection.credentials);

    try {
      const { data } = await request.get<TDigiCertOrganizationsResponse>(`${baseUrl}/organization`, {
        headers: {
          [DIGICERT_AUTH_HEADER]: apiKey,
          "Content-Type": "application/json"
        }
      });

      return (data.organizations ?? []).map((org) => ({
        id: org.id,
        name: org.name,
        displayName: org.display_name,
        status: org.status
      }));
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to list DigiCert organizations: ${digiCertErrorMessage(error)}`
        });
      }
      throw error;
    }
  }

  async getOrgValidation(organizationId: number, productNameId: string): Promise<{ isValidated: boolean }> {
    const { apiKey } = this.connection.credentials;
    const baseUrl = digiCertApiBaseUrl(this.connection.credentials);

    try {
      const { data } = await request.get<TDigiCertOrgValidationResponse>(
        `${baseUrl}/organization/${organizationId}/validation`,
        {
          headers: {
            [DIGICERT_AUTH_HEADER]: apiKey,
            "Content-Type": "application/json"
          }
        }
      );

      return { isValidated: isDigiCertOrgValidatedForProduct(data.validations, productNameId) };
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to check DigiCert organization validation: ${digiCertErrorMessage(error)}`
        });
      }
      throw error;
    }
  }

  async listOrders(organizationId: number, productNameId: string, status = "issued"): Promise<TDigiCertOrder[]> {
    const { apiKey } = this.connection.credentials;
    const baseUrl = digiCertApiBaseUrl(this.connection.credentials);

    const collected: TDigiCertOrder[] = [];

    try {
      for (let page = 0; page < DIGICERT_ORDERS_MAX_PAGES; page += 1) {
        // eslint-disable-next-line no-await-in-loop
        const { data } = await request.get<TDigiCertOrdersResponse>(`${baseUrl}/order/certificate`, {
          headers: {
            [DIGICERT_AUTH_HEADER]: apiKey,
            "Content-Type": "application/json"
          },
          params: {
            "filters[product_name_id]": productNameId,
            "filters[organization_id]": organizationId,
            "filters[status]": status,
            limit: DIGICERT_ORDERS_PAGE_SIZE,
            offset: page * DIGICERT_ORDERS_PAGE_SIZE
          }
        });

        const orders = data.orders ?? [];
        collected.push(
          ...orders.map((order) => ({
            orderId: order.id,
            commonName: order.certificate?.common_name ?? "",
            organizationName: order.organization?.name ?? "",
            status: order.status ?? "",
            validTill: order.certificate?.valid_till
          }))
        );

        const total = data.page?.total;
        const isComplete = total === undefined ? orders.length < DIGICERT_ORDERS_PAGE_SIZE : collected.length >= total;
        if (isComplete) return collected;

        if (page === DIGICERT_ORDERS_MAX_PAGES - 1) {
          logger.warn(
            `DigiCert order listing hit the page cap and is truncated [organizationId=${organizationId}] [productNameId=${productNameId}] [collected=${collected.length}] [total=${total ?? "unknown"}]`
          );
        }
      }

      return collected;
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to list DigiCert orders: ${digiCertErrorMessage(error)}`
        });
      }
      throw error;
    }
  }

  async listProducts(): Promise<TDigiCertProduct[]> {
    const { apiKey } = this.connection.credentials;
    const baseUrl = digiCertApiBaseUrl(this.connection.credentials);

    try {
      const { data } = await request.get<TDigiCertProductsResponse>(`${baseUrl}/product`, {
        timeout: DIGICERT_PRODUCT_LIST_TIMEOUT_MS,
        headers: {
          [DIGICERT_AUTH_HEADER]: apiKey,
          "Content-Type": "application/json"
        }
      });

      return (data.products ?? []).map((product) => ({
        nameId: product.name_id,
        name: product.name,
        type: product.type,
        validationType: product.validation_type
      }));
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to list DigiCert products: ${digiCertErrorMessage(error)}`
        });
      }
      throw error;
    }
  }
}
