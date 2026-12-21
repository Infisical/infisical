import { AxiosError } from "axios";

import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TCloudflareConnection } from "../../models/providers/cloudflare/cloudflare-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { CloudflareClient } from "./client";
import { cloudflareErrorMessage } from "./errors";

export class CloudflareLookups {
  constructor(private readonly getAppConnection: TConnectAppConnection) {}

  async listPagesProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCloudflareConnection>(
      AppConnectionProvider.Cloudflare,
      connectionId,
      actor
    );
    try {
      const projects = await new CloudflareClient(appConnection).listPagesProjects();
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
      const scripts = await new CloudflareClient(appConnection).listWorkersScripts();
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
      const previews = await new CloudflareClient(appConnection).listWorkersPreviews(scriptId);
      return previews;
    } catch (error) {
      logger.error(
        error,
        `Failed to list Cloudflare Workers Previews for Cloudflare connection [connectionId=${connectionId}] [scriptId=${scriptId}]`
      );
      return [];
    }
  }

  async listWorkersBuildTriggers(connectionId: string, scriptId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCloudflareConnection>(
      AppConnectionProvider.Cloudflare,
      connectionId,
      actor
    );
    try {
      const triggers = await new CloudflareClient(appConnection).listWorkersBuildTriggers(scriptId);
      return triggers;
    } catch (error) {
      logger.error(
        error,
        `Failed to list Cloudflare Workers build triggers for Cloudflare connection [connectionId=${connectionId}] [scriptId=${scriptId}]`
      );
      const status = error instanceof AxiosError ? error.response?.status : undefined;
      if (status === 401 || status === 403) {
        throw new RuleViolationError({
          message:
            "Cloudflare refused access to this Worker's build triggers. The connection's API token needs the Workers Builds Configuration Edit permission, and must be a user API token: Cloudflare rejects account-owned tokens on Workers Builds."
        });
      }
      throw new RuleViolationError({
        message: `Failed to list Cloudflare Workers build triggers: ${cloudflareErrorMessage(error)}`
      });
    }
  }

  async listSecretsStores(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TCloudflareConnection>(
      AppConnectionProvider.Cloudflare,
      connectionId,
      actor
    );
    try {
      const stores = await new CloudflareClient(appConnection).listSecretsStores();
      return stores;
    } catch (error) {
      logger.error(
        error,
        `Failed to list Cloudflare Secrets Stores for Cloudflare connection [connectionId=${connectionId}]`
      );
      throw new RuleViolationError({
        message: `Failed to list Cloudflare Secrets Stores: ${cloudflareErrorMessage(error)}`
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
      const zones = await new CloudflareClient(appConnection).listZones();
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
      const permissionGroups = await new CloudflareClient(appConnection).listPermissionGroups();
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
      const buckets = await new CloudflareClient(appConnection).listR2Buckets();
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
