import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TTeamCityConnection } from "../../models/providers/teamcity/teamcity-connection-types";
import { listTeamCityProjects } from "./teamcity-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TTeamCityConnection>;

export class TeamcityConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.TeamCity, connectionId, actor);

    try {
      const projects = await listTeamCityProjects(appConnection);
      return projects;
    } catch (error) {
      return [];
    }
  }
}
