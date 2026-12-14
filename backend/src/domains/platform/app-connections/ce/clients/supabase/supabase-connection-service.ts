import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TSupabaseConnection } from "../../models/providers/supabase/supabase-connection-types";
import { listSupabaseProjects as getSupabaseProjects } from "./supabase-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TSupabaseConnection>;

export class SupabaseConnectionService {
  constructor(private readonly getAppConnection: TGetAppConnectionFunc) {}

  async listProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Supabase, connectionId, actor);
    try {
      const projects = await getSupabaseProjects(appConnection);

      return projects ?? [];
    } catch (error) {
      logger.error(error, "Failed to establish connection with Supabase");
      return [];
    }
  }
}
