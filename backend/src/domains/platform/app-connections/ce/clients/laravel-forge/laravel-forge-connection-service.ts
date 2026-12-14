import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TLaravelForgeConnection,
  TLaravelForgeOrganization,
  TLaravelForgeServer,
  TLaravelForgeSite
} from "../../models/providers/laravel-forge/laravel-forge-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import {
  listLaravelForgeOrganizations,
  listLaravelForgeServers,
  listLaravelForgeSites
} from "./laravel-forge-connection-fns";

export class LaravelForgeConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listOrganizations(connectionId: string, actor: TActorContext): Promise<TLaravelForgeOrganization[]> {
    const appConnection = await this.getAppConnection<TLaravelForgeConnection>(
      AppConnectionProvider.LaravelForge,
      connectionId,
      actor
    );
    try {
      const organizations = await listLaravelForgeOrganizations(appConnection);
      return organizations;
    } catch (error) {
      logger.error(error, "Failed to list organizations for Laravel Forge connection");
      return [];
    }
  }

  async listServers(
    connectionId: string,
    actor: TActorContext,
    organizationSlug: string
  ): Promise<TLaravelForgeServer[]> {
    const appConnection = await this.getAppConnection<TLaravelForgeConnection>(
      AppConnectionProvider.LaravelForge,
      connectionId,
      actor
    );
    try {
      const servers = await listLaravelForgeServers(appConnection, organizationSlug);
      return servers;
    } catch (error) {
      logger.error(error, "Failed to list servers for Laravel Forge connection");
      return [];
    }
  }

  async listSites(
    connectionId: string,
    actor: TActorContext,
    organizationSlug: string,
    serverId: string
  ): Promise<TLaravelForgeSite[]> {
    const appConnection = await this.getAppConnection<TLaravelForgeConnection>(
      AppConnectionProvider.LaravelForge,
      connectionId,
      actor
    );
    try {
      const sites = await listLaravelForgeSites(appConnection, organizationSlug, serverId);
      return sites;
    } catch (error) {
      logger.error(error, "Failed to list sites for Laravel Forge connection");
      return [];
    }
  }
}
