import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../../ce/models/app-connection-enums";
import { TConnectAppConnection } from "../../../ce/services/dependencies";
import { TOCIConnection } from "../../models/providers/oci/oci-connection-types";
import { OciClient } from "./client";

type TListOCIVaultsDTO = {
  connectionId: string;
  compartmentOcid: string;
};

type TListOCIVaultKeysDTO = {
  connectionId: string;
  compartmentOcid: string;
  vaultOcid: string;
};

// Enterprise check
const checkPlan = async (licenseService: TLicenseService, orgId: string) => {
  const plan = await licenseService.getPlan(orgId);
  if (!plan.has(PlanFeature.EnterpriseAppConnections))
    throw new RuleViolationError({
      message:
        "Failed to use app connection due to plan restriction. Upgrade plan to access enterprise app connections."
    });
};

/** What the OCI connection routes look up, as the actor. */
export class OciLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly licenseService: TLicenseService
  ) {}

  async listCompartments(connectionId: string, actor: TActorContext) {
    await checkPlan(this.licenseService, actor.org.id);

    const appConnection = await this.getAppConnection<TOCIConnection>(AppConnectionProvider.OCI, connectionId, actor);

    try {
      const compartments = await new OciClient(appConnection).listCompartments();
      return compartments;
    } catch (error) {
      logger.error(error, "Failed to establish connection with OCI");
      return [];
    }
  }

  async listVaults({ connectionId, compartmentOcid }: TListOCIVaultsDTO, actor: TActorContext) {
    await checkPlan(this.licenseService, actor.org.id);

    const appConnection = await this.getAppConnection<TOCIConnection>(AppConnectionProvider.OCI, connectionId, actor);

    try {
      const vaults = await new OciClient(appConnection).listVaults(compartmentOcid);
      return vaults;
    } catch (error) {
      logger.error(error, "Failed to establish connection with OCI");
      return [];
    }
  }

  async listVaultKeys({ connectionId, compartmentOcid, vaultOcid }: TListOCIVaultKeysDTO, actor: TActorContext) {
    await checkPlan(this.licenseService, actor.org.id);

    const appConnection = await this.getAppConnection<TOCIConnection>(AppConnectionProvider.OCI, connectionId, actor);

    try {
      const keys = await new OciClient(appConnection).listVaultKeys(compartmentOcid, vaultOcid);
      return keys;
    } catch (error) {
      logger.error(error, "Failed to establish connection with OCI");
      return [];
    }
  }
}
