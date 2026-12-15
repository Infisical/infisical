import { TActorContext } from "@app/domains/lib/actor-context";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TCircleCIConnection } from "../../models/providers/circleci/circleci-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { CircleCIClient } from "./client";

/** What the CircleCI connection routes look up, as the actor. */
export class CircleCILookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listOrganizations(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCircleCIConnection>(
      AppConnectionProvider.CircleCI,
      connectionId,
      actor
    );
    const organizations = await new CircleCIClient(appConnection).listOrganizations();
    return organizations;
  }
}
