import { TActorContext } from "@app/domains/lib/actor-context";
import { logger } from "@app/lib/logger";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TGcpCertificateManagerProjectScopedDTO,
  TGcpConnection,
  TGetGCPProjectLocationsDTO
} from "../../models/providers/gcp/gcp-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { TGcpConnectionAuthDeps } from "./gcp-connection-auth-deps";
import {
  getGcpCertificateManagerLocations,
  getGcpCertificateManagerProjects,
  getGcpCertificateMaps,
  getGcpCloudDnsProjects,
  getGcpCloudDnsZones,
  getGcpSecretManagerProjectLocations,
  getGcpSecretManagerProjects
} from "./gcp-connection-fns";

export class GcpConnectionService {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly authDeps: TGcpConnectionAuthDeps
  ) {}

  async listSecretManagerProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGcpConnection>(AppConnectionProvider.GCP, connectionId, actor);

    try {
      const projects = await getGcpSecretManagerProjects(appConnection, this.authDeps);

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
      const locations = await getGcpSecretManagerProjectLocations(projectId, appConnection, this.authDeps);

      return locations;
    } catch (error) {
      return [];
    }
  }

  async listCertificateManagerProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGcpConnection>(AppConnectionProvider.GCP, connectionId, actor);

    try {
      return await getGcpCertificateManagerProjects(appConnection, this.authDeps);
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
      return await getGcpCertificateManagerLocations(gcpProjectId, appConnection, this.authDeps);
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
      return await getGcpCertificateMaps(gcpProjectId, appConnection, this.authDeps);
    } catch (error) {
      logger.error(error, "Error listing GCP certificate maps");
      throw error;
    }
  }

  async listCloudDnsProjects(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TGcpConnection>(AppConnectionProvider.GCP, connectionId, actor);

    try {
      return await getGcpCloudDnsProjects(appConnection, this.authDeps);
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
      return await getGcpCloudDnsZones(gcpProjectId, appConnection, this.authDeps);
    } catch (error) {
      logger.error(
        error,
        `Error listing GCP Cloud DNS zones [connectionId=${connectionId}] [gcpProjectId=${gcpProjectId}]`
      );
      throw error;
    }
  }
}
