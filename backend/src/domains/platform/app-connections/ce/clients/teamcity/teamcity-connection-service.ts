import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TTeamCityConnection } from "../../models/providers/teamcity/teamcity-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { listTeamCityProjects } from "./teamcity-connection-fns";

export class TeamcityConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TTeamCityConnection>(
      AppConnectionProvider.TeamCity,
      connectionId,
      actor
    );

    try {
      const projects = await listTeamCityProjects(appConnection);
      return projects;
    } catch (error) {
      return [];
    }
  }
}
