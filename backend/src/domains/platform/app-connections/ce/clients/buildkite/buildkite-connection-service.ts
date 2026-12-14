import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TBuildkiteConnection } from "../../models/providers/buildkite/buildkite-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listBuildkiteClusters, listBuildkiteOrganizations, listBuildkitePipelines } from "./buildkite-connection-fns";

export class BuildkiteConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TBuildkiteConnection>(
      AppConnectionProvider.Buildkite,
      connectionId,
      actor
    );

    return listBuildkiteOrganizations(appConnection);
  }

  async listClusters(connectionId: string, organizationSlug: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TBuildkiteConnection>(
      AppConnectionProvider.Buildkite,
      connectionId,
      actor
    );

    return listBuildkiteClusters(appConnection, organizationSlug);
  }

  async listPipelines(connectionId: string, organizationSlug: string, clusterId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TBuildkiteConnection>(
      AppConnectionProvider.Buildkite,
      connectionId,
      actor
    );

    return listBuildkitePipelines(appConnection, organizationSlug, clusterId);
  }
}
