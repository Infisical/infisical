import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TTerraformCloudConnection } from "../../models/providers/terraform-cloud/terraform-cloud-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { TerraformCloudClient } from "./client";

/** What the Terraform Cloud connection routes look up, as the actor. */
export class TerraformCloudLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TTerraformCloudConnection>(
      AppConnectionProvider.TerraformCloud,
      connectionId,
      actor
    );
    try {
      const organizations = await new TerraformCloudClient(appConnection).listOrganizations();
      return organizations;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Terraform Cloud");
      return [];
    }
  }
}
