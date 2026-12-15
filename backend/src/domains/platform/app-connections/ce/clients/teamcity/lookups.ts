import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TTeamCityConnection } from "../../models/providers/teamcity/teamcity-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { TeamCityClient } from "./client";

/** What the TeamCity connection routes look up, as the actor. */
export class TeamCityLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TTeamCityConnection>(
      AppConnectionProvider.TeamCity,
      connectionId,
      actor
    );

    try {
      const projects = await new TeamCityClient(appConnection).listProjects();
      return projects;
    } catch (error) {
      return [];
    }
  }
}
