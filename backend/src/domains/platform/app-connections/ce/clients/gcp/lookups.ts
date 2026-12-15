import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TGcpCertificateManagerProjectScopedDTO,
  TGcpConnection,
  TGetGCPProjectLocationsDTO
} from "../../models/providers/gcp/gcp-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { GcpClient, TGcpClientDeps } from "./client";

/** What the GCP connection routes look up, as the actor. */
export class GcpLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly authDeps: TGcpClientDeps
  ) {}

  async listSecretManagerProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGcpConnection>(AppConnectionProvider.GCP, connectionId, actor);

    try {
      const projects = await new GcpClient(appConnection, this.authDeps).listSecretManagerProjects();

      return projects;
    } catch (error) {
      logger.error(error, "Error listing GCP secret manager projects");
      return [];
    }
  }

  async listSecretManagerProjectLocations(
    { connectionId, projectId }: TGetGCPProjectLocationsDTO,
    actor: TActorContext
  ) {
    const appConnection = await this.getAppConnection<TGcpConnection>(AppConnectionProvider.GCP, connectionId, actor);

    try {
      const locations = await new GcpClient(appConnection, this.authDeps).listSecretManagerProjectLocations(projectId);

      return locations;
    } catch (error) {
      return [];
    }
  }

  async listCertificateManagerProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGcpConnection>(AppConnectionProvider.GCP, connectionId, actor);

    try {
      return await new GcpClient(appConnection, this.authDeps).listCertificateManagerProjects();
    } catch (error) {
      logger.error(error, "Error listing GCP Certificate Manager projects");
      throw error;
    }
  }

  async listCertificateManagerLocations(
    { connectionId, gcpProjectId }: TGcpCertificateManagerProjectScopedDTO,
    actor: TActorContext
  ) {
    const appConnection = await this.getAppConnection<TGcpConnection>(AppConnectionProvider.GCP, connectionId, actor);

    try {
      return await new GcpClient(appConnection, this.authDeps).listCertificateManagerLocations(gcpProjectId);
    } catch (error) {
      logger.error(error, "Error listing GCP Certificate Manager locations");
      throw error;
    }
  }

  async listCertificateMaps(
    { connectionId, gcpProjectId }: TGcpCertificateManagerProjectScopedDTO,
    actor: TActorContext
  ) {
    const appConnection = await this.getAppConnection<TGcpConnection>(AppConnectionProvider.GCP, connectionId, actor);

    try {
      return await new GcpClient(appConnection, this.authDeps).listCertificateMaps(gcpProjectId);
    } catch (error) {
      logger.error(error, "Error listing GCP certificate maps");
      throw error;
    }
  }

  async listCloudDnsProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGcpConnection>(AppConnectionProvider.GCP, connectionId, actor);

    try {
      return await new GcpClient(appConnection, this.authDeps).listCloudDnsProjects();
    } catch (error) {
      logger.error(error, `Error listing GCP Cloud DNS projects [connectionId=${connectionId}]`);
      throw error;
    }
  }

  async listCloudDnsZones(
    { connectionId, gcpProjectId }: TGcpCertificateManagerProjectScopedDTO,
    actor: TActorContext
  ) {
    const appConnection = await this.getAppConnection<TGcpConnection>(AppConnectionProvider.GCP, connectionId, actor);

    try {
      return await new GcpClient(appConnection, this.authDeps).listCloudDnsZones(gcpProjectId);
    } catch (error) {
      logger.error(
        error,
        `Error listing GCP Cloud DNS zones [connectionId=${connectionId}] [gcpProjectId=${gcpProjectId}]`
      );
      throw error;
    }
  }
}
