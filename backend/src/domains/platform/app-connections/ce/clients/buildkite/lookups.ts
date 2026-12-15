import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TBuildkiteConnection } from "../../models/providers/buildkite/buildkite-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { BuildkiteClient } from "./client";

/** What the Buildkite connection routes look up, as the actor. */
export class BuildkiteLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TBuildkiteConnection>(
      AppConnectionProvider.Buildkite,
      connectionId,
      actor
    );

    return new BuildkiteClient(appConnection).listOrganizations();
  }

  async listClusters(connectionId: string, organizationSlug: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TBuildkiteConnection>(
      AppConnectionProvider.Buildkite,
      connectionId,
      actor
    );

    return new BuildkiteClient(appConnection).listClusters(organizationSlug);
  }

  async listPipelines(connectionId: string, organizationSlug: string, clusterId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TBuildkiteConnection>(
      AppConnectionProvider.Buildkite,
      connectionId,
      actor
    );

    return new BuildkiteClient(appConnection).listPipelines(organizationSlug, clusterId);
  }
}
