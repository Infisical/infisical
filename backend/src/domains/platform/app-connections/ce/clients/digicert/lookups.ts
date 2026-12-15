import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TDigiCertConnection } from "../../models/providers/digicert/digicert-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { DIGICERT_CS_PRODUCT_NAME_IDS, DigiCertClient } from "./client";

const assertCodeSigningProduct = (productNameId: string) => {
  if (!DIGICERT_CS_PRODUCT_NAME_IDS.has(productNameId)) {
    throw new RuleViolationError({
      message: `DigiCert product '${productNameId}' is not a code signing product.`
    });
  }
};

/** What the DigiCert connection routes look up, as the actor. */
export class DigiCertLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TDigiCertConnection>(
      AppConnectionProvider.DigiCert,
      connectionId,
      actor
    );
    try {
      return await new DigiCertClient(appConnection).listOrganizations();
    } catch (error) {
      logger.error(error, `Failed to list DigiCert organizations [connectionId=${connectionId}]`);
      return [];
    }
  }

  async listProducts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TDigiCertConnection>(
      AppConnectionProvider.DigiCert,
      connectionId,
      actor
    );
    try {
      return await new DigiCertClient(appConnection).listProducts();
    } catch (error) {
      logger.error(error, `Failed to list DigiCert products [connectionId=${connectionId}]`);
      return [];
    }
  }

  async getOrgValidation(connectionId: string, organizationId: number, productNameId: string, actor: TActorContext) {
    assertCodeSigningProduct(productNameId);
    const appConnection = await this.getAppConnection<TDigiCertConnection>(
      AppConnectionProvider.DigiCert,
      connectionId,
      actor
    );
    try {
      return await new DigiCertClient(appConnection).getOrgValidation(organizationId, productNameId);
    } catch (error) {
      logger.error(error, `Failed to check DigiCert organization validation [connectionId=${connectionId}]`);
      return { isValidated: false };
    }
  }

  async listOrders(connectionId: string, organizationId: number, productNameId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TDigiCertConnection>(
      AppConnectionProvider.DigiCert,
      connectionId,
      actor
    );
    return new DigiCertClient(appConnection).listOrders(organizationId, productNameId);
  }
}
