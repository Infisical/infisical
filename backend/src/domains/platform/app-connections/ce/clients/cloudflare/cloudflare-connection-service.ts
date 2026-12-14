import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TCloudflareConnection } from "../../models/providers/cloudflare/cloudflare-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import {
  getCloudflareErrorMessage,
  listCloudflarePagesProjects,
  listCloudflarePermissionGroups,
  listCloudflareR2Buckets,
  listCloudflareSecretsStores,
  listCloudflareWorkersPreviews,
  listCloudflareWorkersScripts,
  listCloudflareZones
} from "./cloudflare-connection-fns";

export class CloudflareConnectionService {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listPagesProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCloudflareConnection>(
      AppConnectionProvider.Cloudflare,
      connectionId,
      actor
    );
    try {
      const projects = await listCloudflarePagesProjects(appConnection);
      return projects;
    } catch (error) {
      logger.error(
        error,
        `Failed to list Cloudflare Pages projects for Cloudflare connection [connectionId=${connectionId}]`
      );
      return [];
    }
  }

  async listWorkersScripts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCloudflareConnection>(
      AppConnectionProvider.Cloudflare,
      connectionId,
      actor
    );
    try {
      const scripts = await listCloudflareWorkersScripts(appConnection);
      return scripts;
    } catch (error) {
      logger.error(
        error,
        `Failed to list Cloudflare Workers scripts for Cloudflare connection [connectionId=${connectionId}]`
      );
      return [];
    }
  }

  async listWorkersPreviews(connectionId: string, scriptId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCloudflareConnection>(
      AppConnectionProvider.Cloudflare,
      connectionId,
      actor
    );
    try {
      const previews = await listCloudflareWorkersPreviews(appConnection, scriptId);
      return previews;
    } catch (error) {
      logger.error(
        error,
        `Failed to list Cloudflare Workers Previews for Cloudflare connection [connectionId=${connectionId}] [scriptId=${scriptId}]`
      );
      return [];
    }
  }

  async listSecretsStores(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCloudflareConnection>(
      AppConnectionProvider.Cloudflare,
      connectionId,
      actor
    );
    try {
      const stores = await listCloudflareSecretsStores(appConnection);
      return stores;
    } catch (error) {
      logger.error(
        error,
        `Failed to list Cloudflare Secrets Stores for Cloudflare connection [connectionId=${connectionId}]`
      );
      throw new RuleViolationError({
        message: `Failed to list Cloudflare Secrets Stores: ${getCloudflareErrorMessage(error)}`
      });
    }
  }

  async listZones(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCloudflareConnection>(
      AppConnectionProvider.Cloudflare,
      connectionId,
      actor
    );
    try {
      const zones = await listCloudflareZones(appConnection);
      return zones;
    } catch (error) {
      logger.error(error, `Failed to list Cloudflare Zones for Cloudflare connection [connectionId=${connectionId}]`);
      return [];
    }
  }

  async listPermissionGroups(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCloudflareConnection>(
      AppConnectionProvider.Cloudflare,
      connectionId,
      actor
    );
    try {
      const permissionGroups = await listCloudflarePermissionGroups(appConnection);
      return permissionGroups;
    } catch (error) {
      logger.error(
        error,
        `Failed to list Cloudflare permission groups for Cloudflare connection [connectionId=${connectionId}]`
      );
      return [];
    }
  }

  async listR2Buckets(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCloudflareConnection>(
      AppConnectionProvider.Cloudflare,
      connectionId,
      actor
    );
    try {
      const buckets = await listCloudflareR2Buckets(appConnection);
      return buckets;
    } catch (error) {
      logger.error(
        error,
        `Failed to list Cloudflare R2 buckets for Cloudflare connection [connectionId=${connectionId}]`
      );
      return [];
    }
  }
}
