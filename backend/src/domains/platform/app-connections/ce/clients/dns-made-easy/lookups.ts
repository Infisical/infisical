import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TDNSMadeEasyConnection } from "../../models/providers/dns-made-easy/dns-made-easy-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { DnsMadeEasyClient } from "./client";

/** What the DNS Made Easy connection routes look up, as the actor. */
export class DnsMadeEasyLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listZones(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TDNSMadeEasyConnection>(
      AppConnectionProvider.DNSMadeEasy,
      connectionId,
      actor
    );
    try {
      const zones = await new DnsMadeEasyClient(appConnection).listZones();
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
