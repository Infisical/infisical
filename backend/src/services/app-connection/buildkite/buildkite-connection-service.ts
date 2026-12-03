import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnection } from "../app-connection-enums";
import { listBuildkiteClusters, listBuildkiteOrganizations } from "./buildkite-connection-fns";
import { TBuildkiteConnection } from "./buildkite-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TBuildkiteConnection>;

export const buildkiteConnectionService = (getAppConnection: TGetAppConnectionFunc) => {
  const listOrganizations = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.Buildkite, connectionId, actor);

    return listBuildkiteOrganizations(appConnection);
  };

  const listClusters = async (connectionId: string, organizationSlug: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.Buildkite, connectionId, actor);

    return listBuildkiteClusters(appConnection, organizationSlug);
  };

  return {
    listOrganizations,
    listClusters
  };
};
