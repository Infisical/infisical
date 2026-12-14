import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TCloud66Connection } from "../../models/providers/cloud-66/cloud-66-connection-types";
import { listCloud66Stacks } from "./cloud-66-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TCloud66Connection>;

export class Cloud66ConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listStacks(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Cloud66, connectionId, actor);

    try {
      const stacks = await listCloud66Stacks(appConnection);
      return stacks;
    } catch (error) {
      logger.error(error, `Failed to list Cloud 66 stacks for connection ${connectionId}`);
      throw new RuleViolationError({
        message: `Failed to list Cloud 66 stacks for connection ${connectionId}`,
        cause: error
      });
    }
  }
}
