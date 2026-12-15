import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TSupabaseConnection } from "../../models/providers/supabase/supabase-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { SupabaseClient } from "./client";

/** What the Supabase connection routes look up, as the actor. */
export class SupabaseLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TSupabaseConnection>(
      AppConnectionProvider.Supabase,
      connectionId,
      actor
    );
    try {
      const projects = await new SupabaseClient(appConnection).listProjects();

      return projects ?? [];
    } catch (error) {
      logger.error(error, "Failed to establish connection with Supabase");
      return [];
    }
  }
}
