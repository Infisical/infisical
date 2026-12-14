import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TTerraformCloudConnection } from "../../models/providers/terraform-cloud/terraform-cloud-connection-types";
import { listTerraformCloudOrganizations as getTerraformCloudOrganizations } from "./terraform-cloud-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TTerraformCloudConnection>;

export class TerraformCloudConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.TerraformCloud, connectionId, actor);
    try {
      const organizations = await getTerraformCloudOrganizations(appConnection);
      return organizations;
    } catch (error) {
      logger.error(error, "Failed to establish connection with Terraform Cloud");
      return [];
    }
  }
}
