import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TBuildkiteConnection } from "../../models/providers/buildkite/buildkite-connection-types";
import { listBuildkiteClusters, listBuildkiteOrganizations, listBuildkitePipelines } from "./buildkite-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TBuildkiteConnection>;

export class BuildkiteConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Buildkite, connectionId, actor);

    return listBuildkiteOrganizations(appConnection);
  }

  async listClusters(connectionId: string, organizationSlug: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Buildkite, connectionId, actor);

    return listBuildkiteClusters(appConnection, organizationSlug);
  }

  async listPipelines(connectionId: string, organizationSlug: string, clusterId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Buildkite, connectionId, actor);

    return listBuildkitePipelines(appConnection, organizationSlug, clusterId);
  }
}
