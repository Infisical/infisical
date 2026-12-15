import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TWindmillConnection } from "../../models/providers/windmill/windmill-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { WindmillClient } from "./client";

/** What the Windmill connection routes look up, as the actor. */
export class WindmillLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listWorkspaces(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TWindmillConnection>(
      AppConnectionProvider.Windmill,
      connectionId,
      actor
    );

    try {
      const workspaces = await new WindmillClient(appConnection).listWorkspaces();
      return workspaces;
    } catch (error) {
      return [];
    }
  }
}
