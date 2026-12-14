import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TDNSMadeEasyConnection } from "../../models/providers/dns-made-easy/dns-made-easy-connection-types";
import { listDNSMadeEasyZones } from "./dns-made-easy-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TDNSMadeEasyConnection>;

export class DnsMadeEasyConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listZones(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.DNSMadeEasy, connectionId, actor);
    try {
      const zones = await listDNSMadeEasyZones(appConnection);
      return zones;
    } catch (error) {
      logger.error(
        error,
        `Failed to list DNS Made Easy zones for DNS Made Easy connection [connectionId=${connectionId}]`
      );
      throw new RuleViolationError({
        message: `Failed to list DNS Made Easy zones: ${error instanceof Error ? error.message : "Unknown error"}`
      });
    }
  }
}
