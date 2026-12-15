import { TActorContext } from "@app/domains/lib/actor-context";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TAzureDevOpsConnection } from "../../models/providers/azure-devops/azure-devops-types";
import { TConnectAppConnection, TRefreshedCredentialsWriter } from "../../services/dependencies";
import { AzureDevOpsClient } from "./client";

/** What the Azure DevOps connection routes look up, as the actor. */
export class AzureDevOpsLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly connectionAccessService: TRefreshedCredentialsWriter,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">
  ) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAzureDevOpsConnection>(
      AppConnectionProvider.AzureDevOps,
      connectionId,
      actor
    );

    const projects = await new AzureDevOpsClient(appConnection, {
      connectionAccessService: this.connectionAccessService,
      instanceConfigService: this.instanceConfigService,
      oidcIssuerService: this.oidcIssuerService
    }).listProjects();

    return projects.map((project) => ({
      id: project.id,
      name: project.name,
      appId: project.id,
      description: project.description,
      url: project.url,
      state: project.state,
      visibility: project.visibility,
      lastUpdateTime: project.lastUpdateTime,
      revision: project.revision,
      abbreviation: project.abbreviation,
      defaultTeamImageUrl: project.defaultTeamImageUrl
    }));
  }
}
