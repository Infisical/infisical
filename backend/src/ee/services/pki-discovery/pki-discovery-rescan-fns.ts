import { retryWithBackoff } from "@app/lib/retry";

import { computeLocationFingerprint } from "./pki-discovery-fns";
import { describeHostFileError } from "./pki-discovery-host-fns";
import {
  buildScanRequest,
  loadKeystorePasswords,
  resolveHost,
  scanHost,
  THostScanDeps,
  toHostScanErrorMessage,
  writeHostFile
} from "./pki-discovery-host-scan-fns";
import { DB_SHORT_VARCHAR_LIMIT, truncateString } from "./pki-discovery-scan-run-fns";
import { LinuxServerTargetConfigSchema } from "./pki-discovery-schemas";
import {
  HostCertificateFileStatus,
  PkiInstallationLocationType,
  TLinuxServerTargetConfig,
  TPkiInstallationMetadata
} from "./pki-discovery-types";

const RECORD_ERROR_RETRIES = 3;
const RECORD_ERROR_RETRY_BASE_MS = 1000;

type TRescannedInstallation = { encryptedCredentials?: Buffer | null };

const readInstallation = (installationId: string, deps: THostScanDeps) =>
  deps.pkiCertificateInstallationDAL.findById(installationId, deps.pkiCertificateInstallationDAL.primaryNode());

// Every password save queues its own rescan and rescans run side by side, so one that read an older password can end last
// and must leave the installation to the newer one. Clearing the password queues none.
const isPasswordNewer = (current: TRescannedInstallation, rescanned: TRescannedInstallation) =>
  Boolean(current.encryptedCredentials) &&
  !(rescanned.encryptedCredentials && current.encryptedCredentials?.equals(rescanned.encryptedCredentials));

// `rescanned` is missing when the rescan failed before it could read the installation.
const recordInstallationError = async (
  installationId: string,
  rescanned: TRescannedInstallation | undefined,
  startedAt: Date,
  message: string,
  deps: THostScanDeps
) => {
  const installation = await readInstallation(installationId, deps);
  if (!installation || (rescanned && isPasswordNewer(installation, rescanned))) return;
  const metadata = {
    ...((installation.metadata as TPkiInstallationMetadata | null) ?? {}),
    lastCheckedAt: new Date().toISOString(),
    lastError: truncateString(message, DB_SHORT_VARCHAR_LIMIT) ?? undefined
  };
  await deps.pkiCertificateInstallationDAL.updateUnlessSeenAfter(installation.id, startedAt, { metadata });
};

const buildFallbackTargetConfig = (connectionId: string): TLinuxServerTargetConfig => ({
  connectionIds: [connectionId],
  searchFolderPaths: [],
  ...LinuxServerTargetConfigSchema.omit({ connectionIds: true, searchFolderPaths: true }).parse({})
});

export const rescanInstallation = async (installationId: string, deps: THostScanDeps): Promise<void> => {
  const startedAt = new Date();
  let rescanned: TRescannedInstallation | undefined;

  try {
    const installation = await readInstallation(installationId, deps);
    if (!installation) return;
    rescanned = installation;

    const details = installation.locationDetails as { connectionId: string; filePath: string };
    const project = await deps.projectDAL.findById(installation.projectId);
    const latestLink = await deps.pkiDiscoveryInstallationDAL.findLatestLinkByInstallationId(installationId);
    const discoveryConfig = latestLink ? await deps.pkiDiscoveryConfigDAL.findById(latestLink.discoveryId) : undefined;
    const targetConfig =
      (discoveryConfig?.targetConfig as TLinuxServerTargetConfig | undefined) ??
      buildFallbackTargetConfig(details.connectionId);

    const connection = await deps.connectionAccessService.findById(details.connectionId);
    const host = await resolveHost(connection, project.orgId, deps);
    const currentFingerprint = computeLocationFingerprint(
      installation.locationType as PkiInstallationLocationType,
      { hostIdentifier: host.hostIdentifier, filePath: details.filePath },
      host.fingerprintGatewayKey
    );
    if (currentFingerprint !== installation.locationFingerprint) {
      await recordInstallationError(
        installationId,
        installation,
        startedAt,
        "The SSH connection now points to a different server or gateway. Run the discovery job again to scan this file.",
        deps
      );
      return;
    }
    const keystorePasswords = await loadKeystorePasswords(installation.projectId, host, deps);

    const response = await scanHost(host, buildScanRequest(targetConfig, keystorePasswords, [details.filePath]), deps);
    const file = response.files.find((f) => f.path === details.filePath || f.realPath === details.filePath);
    if (!file) {
      await recordInstallationError(
        installationId,
        installation,
        startedAt,
        describeHostFileError(HostCertificateFileStatus.NotFound),
        deps
      );
      return;
    }

    const certificateKmsKeyId = await deps.kmsDataKeyService.getProjectCertificateKmsKeyId(installation.projectId);
    const kmsEncryptor = await deps.kmsKeyService.encryptWithKmsKey({ kmsId: certificateKmsKeyId });

    const current = await readInstallation(installationId, deps);
    if (current && isPasswordNewer(current, installation)) return;

    const written = await writeHostFile(
      { ...host, hostname: response.host.hostname },
      file,
      {
        projectId: installation.projectId,
        discoveryId: discoveryConfig?.id,
        scanTime: startedAt,
        importStandaloneCaCertificates: targetConfig.importStandaloneCaCertificates,
        kmsEncryptor,
        importsByFingerprint: new Map(),
        targetInstallationId: installation.id
      },
      deps
    );
    if (!written.installationId)
      await recordInstallationError(installationId, installation, startedAt, describeHostFileError(file.status), deps);
    else if (written.hasUnsaved)
      await recordInstallationError(
        installationId,
        installation,
        startedAt,
        "Infisical could not save everything it found in this file. The next scan reads it again.",
        deps
      );
  } catch (error) {
    const message = toHostScanErrorMessage(error, `Installation rescan failed [installationId=${installationId}]`);
    await retryWithBackoff(
      () => recordInstallationError(installationId, rescanned, startedAt, message, deps),
      RECORD_ERROR_RETRIES,
      RECORD_ERROR_RETRY_BASE_MS
    );
  }
};
