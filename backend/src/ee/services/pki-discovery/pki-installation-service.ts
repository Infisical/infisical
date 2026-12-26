import { ProjectType } from "@app/db/schemas";
import { ReadFrom } from "@app/domains/lib/data-access";
import { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  ProjectPermissionPkiCertificateInstallationActions,
  ProjectPermissionPkiDiscoveryActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";

import { TPkiCertificateInstallationDALFactory } from "./pki-certificate-installation-dal";
import {
  PkiCertificateFileFormat,
  PkiInstallationLocationType,
  TDeletePkiInstallationDTO,
  TGetPkiInstallationDTO,
  TListPkiInstallationsDTO,
  TPkiInstallationLocationDetails,
  TPkiInstallationMetadata,
  TUpdatePkiInstallationDTO
} from "./pki-discovery-types";
import { encryptPkiInstallationCredentials } from "./pki-installation-credentials-fns";

export const sanitizePkiInstallation = <T extends { encryptedCredentials?: Buffer | null }>(installation: T) => {
  const { encryptedCredentials, ...rest } = installation;
  return { ...rest, hasKeystorePassword: Boolean(encryptedCredentials) };
};

type TPkiInstallationServiceFactoryDep = {
  pkiCertificateInstallationDAL: Pick<
    TPkiCertificateInstallationDALFactory,
    | "findById"
    | "findByProjectId"
    | "countByProjectId"
    | "findByIdWithCertificates"
    | "updateById"
    | "deleteById"
    | "primaryNode"
  >;
  projectPermissionService: TProjectPermissionService;
  kmsDataKeyService: TKmsDataKeyService;
  connectionAccessService: Pick<TConnectionAccessService, "findById">;
  queueInstallationRescan: (installationId: string) => Promise<void>;
  hasQueuedRescan: (installationId: string) => Promise<boolean>;
};

export type TPkiInstallationServiceFactory = ReturnType<typeof pkiInstallationServiceFactory>;

export const pkiInstallationServiceFactory = ({
  pkiCertificateInstallationDAL,
  projectPermissionService,
  kmsDataKeyService,
  connectionAccessService,
  queueInstallationRescan,
  hasQueuedRescan
}: TPkiInstallationServiceFactoryDep) => {
  const listInstallations = async ({
    projectId,
    discoveryId,
    certificateId,
    offset,
    limit,
    search,
    actor
  }: TListPkiInstallationsDTO) => {
    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionPkiCertificateInstallationActions.Read,
      subject: ProjectPermissionSub.PkiCertificateInstallations
    });

    // Pages read this once when scan-state or rescan-state changes, so a replica that is behind would leave them stale.
    const tx = pkiCertificateInstallationDAL.primaryNode();
    const installations = await pkiCertificateInstallationDAL.findByProjectId(projectId, {
      offset,
      limit,
      discoveryId,
      certificateId,
      search,
      tx
    });
    const totalCount = await pkiCertificateInstallationDAL.countByProjectId(projectId, {
      discoveryId,
      certificateId,
      search,
      tx
    });

    return { installations: installations.map(sanitizePkiInstallation), totalCount };
  };

  const getInstallation = async ({ installationId, actor }: TGetPkiInstallationDTO) => {
    const installation = await pkiCertificateInstallationDAL.findByIdWithCertificates(installationId, {
      tx: pkiCertificateInstallationDAL.primaryNode()
    });
    if (!installation) {
      throw new NotFoundError({ message: `Installation with ID '${installationId}' not found` });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: installation.projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionPkiCertificateInstallationActions.Read,
      subject: ProjectPermissionSub.PkiCertificateInstallations
    });

    const { connectionId } = (installation.locationDetails as TPkiInstallationLocationDetails | null) ?? {};
    const connection = connectionId
      ? await connectionAccessService.findById(connectionId, { readFrom: ReadFrom.Primary })
      : undefined;

    return {
      ...sanitizePkiInstallation(installation),
      connection: connection && connection.orgId === actor.org.id ? { id: connection.id, name: connection.name } : null
    };
  };

  const getRescanState = async ({ installationId, actor }: TGetPkiInstallationDTO) => {
    // Asked before the row is read, so once no rescan is left, the row already has what the last one saved.
    const isRescanInFlight = await hasQueuedRescan(installationId).catch((error: unknown) => {
      logger.warn(
        error,
        `Couldn't read the PKI installation rescan queue, so its rescan counts as in flight [installationId=${installationId}]`
      );
      return true;
    });
    const installation = await pkiCertificateInstallationDAL.findById(
      installationId,
      pkiCertificateInstallationDAL.primaryNode()
    );
    if (!installation) {
      throw new NotFoundError({ message: `Installation with ID '${installationId}' not found` });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: installation.projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionPkiCertificateInstallationActions.Read,
      subject: ProjectPermissionSub.PkiCertificateInstallations
    });

    const metadata = installation.metadata as TPkiInstallationMetadata | null | undefined;
    return { isRescanInFlight, lastCheckedAt: metadata?.lastCheckedAt ?? null };
  };

  const updateInstallation = async ({ installationId, name, keystorePassword, actor }: TUpdatePkiInstallationDTO) => {
    const installation = await pkiCertificateInstallationDAL.findById(
      installationId,
      pkiCertificateInstallationDAL.primaryNode()
    );
    if (!installation) {
      throw new NotFoundError({ message: `Installation with ID '${installationId}' not found` });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: installation.projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionPkiCertificateInstallationActions.Edit,
      subject: ProjectPermissionSub.PkiCertificateInstallations
    });

    const isSettingPassword = typeof keystorePassword === "string";
    if (isSettingPassword) {
      permission.assert({
        action: ProjectPermissionPkiDiscoveryActions.RunScan,
        subject: ProjectPermissionSub.PkiDiscovery
      });
    }

    if (keystorePassword !== undefined && installation.locationType !== PkiInstallationLocationType.Keystore) {
      throw new BadRequestError({
        message: `Installation '${installation.name ?? installationId}' is not a keystore, so it has no password to set`
      });
    }

    const installationFormat = (installation.locationDetails as TPkiInstallationLocationDetails | null)?.format;
    if (isSettingPassword && installationFormat && installationFormat !== PkiCertificateFileFormat.Pkcs12) {
      throw new BadRequestError({
        message: `Installation '${installation.name ?? installationId}' is a ${installationFormat.toUpperCase()} keystore, which is read without a password`
      });
    }

    const updateData: { name?: string; encryptedCredentials?: Buffer | null } = {};
    if (name !== undefined) updateData.name = name;
    if (keystorePassword !== undefined) {
      updateData.encryptedCredentials =
        keystorePassword === null
          ? null
          : await encryptPkiInstallationCredentials({
              projectId: installation.projectId,
              credentials: { keystorePassword },
              kmsDataKeyService
            });
    }

    const updatedInstallation = await pkiCertificateInstallationDAL.updateById(installationId, updateData);

    const response = sanitizePkiInstallation(updatedInstallation);
    if (!isSettingPassword) return response;

    // The password is saved by now, so a rescan that can't be queued is reported beside it, not as a failed save.
    try {
      await queueInstallationRescan(installationId);
      return { ...response, isRescanQueued: true };
    } catch (error) {
      logger.error(error, `Failed to queue a PKI installation rescan [installationId=${installationId}]`);
      return { ...response, isRescanQueued: false };
    }
  };

  const deleteInstallation = async ({ installationId, actor }: TDeletePkiInstallationDTO) => {
    const installation = await pkiCertificateInstallationDAL.findById(
      installationId,
      pkiCertificateInstallationDAL.primaryNode()
    );
    if (!installation) {
      throw new NotFoundError({ message: `Installation with ID '${installationId}' not found` });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: installation.projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionPkiCertificateInstallationActions.Delete,
      subject: ProjectPermissionSub.PkiCertificateInstallations
    });

    await pkiCertificateInstallationDAL.deleteById(installationId);

    return sanitizePkiInstallation(installation);
  };

  return {
    listInstallations,
    getInstallation,
    getRescanState,
    updateInstallation,
    deleteInstallation
  };
};
