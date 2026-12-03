/* eslint-disable no-await-in-loop */
import RE2 from "re2";

import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { crypto } from "@app/lib/crypto/cryptography";
import { WinRmRpcEndpoint, WinRmRunCommandResult } from "@app/lib/gateway-v2/winrm-rpc";
import { logger } from "@app/lib/logger";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { executeWinRMGatewayOperation } from "@app/services/app-connection/winrm";
import { TCertificateSyncDALFactory } from "@app/services/certificate-sync/certificate-sync-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { generatePkcs12FromCertificate } from "@app/services/certificate/certificate-fns";

import { TPkiSyncDALFactory } from "../pki-sync-dal";
import { PkiSyncStatus } from "../pki-sync-enums";
import { PkiSyncError } from "../pki-sync-errors";
import {
  buildHealthCheckCommandFailureMessage,
  buildHealthCheckFailureSyncResult,
  didHealthCheckFail,
  runHealthCheckCommand,
  THealthCheckCommandResult
} from "../pki-sync-health-check-command-fns";
import {
  buildHostCommandContext,
  commandNeedsCertificateData,
  HOST_COMMAND_TIMEOUT_MS,
  HostCommandKind,
  renderHostCommandContext,
  THostCommandContext,
  THostCommandExecutionResult,
  toPowerShellLiteral
} from "../pki-sync-host-command-fns";
import { describeHostFailure, resolveGatewayLabel, withReachabilityDeadline } from "../pki-sync-host-error-fns";
import { runPostSyncCommand } from "../pki-sync-post-sync-command-fns";
import { TCertificateMap, THealthCheckTarget, TPkiSyncSyncResult, TPkiSyncWithCredentials } from "../pki-sync-types";
import { buildWinRMTarget, TGatewayServices, TWinRMSyncTarget } from "../windows-server/windows-server-pki-sync-fns";
import {
  WINDOWS_CERTIFICATE_STORE_MIN_GATEWAY_VERSION,
  WINDOWS_CERTIFICATE_STORE_UNAVAILABLE_HOST_COMMAND_VARIABLES,
  WINDOWS_RUN_COMMAND_MAX_CHARS,
  WINDOWS_STORE_COMMAND_TIMEOUT_MS,
  WindowsCertificateStoreName
} from "./windows-certificate-store-pki-sync-constants";
import { WindowsCertificateStoreDestinationStateSchema } from "./windows-certificate-store-pki-sync-schemas";
import {
  buildStoreInstallScript,
  buildStoreRemoveScript,
  parseStoreSyncResult,
  TStoreCertificateRef,
  TStoreSyncResult
} from "./windows-certificate-store-pki-sync-script";
import {
  TStoreInstalledCertificate,
  TStoreManagedBinding,
  TWindowsCertificateStoreDestinationState,
  TWindowsCertificateStorePkiSyncConfig,
  TWindowsCertificateStorePkiSyncOptions,
  TWindowsCertificateStoreSyncMetadata,
  TWindowsIisBinding
} from "./windows-certificate-store-pki-sync-types";

type TWindowsCertificateStorePkiSyncFactoryDeps = {
  certificateSyncDAL: Pick<
    TCertificateSyncDALFactory,
    | "findByPkiSyncId"
    | "findByPkiSyncAndCertificate"
    | "updateById"
    | "addCertificates"
    | "removeCertificates"
    | "primaryNode"
  >;
  certificateDAL: Pick<TCertificateDALFactory, "findActiveCertificatesByIds" | "find" | "primaryNode">;
  pkiSyncDAL: Pick<TPkiSyncDALFactory, "findById" | "updateById" | "primaryNode">;
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId" | "getGatewayById">;
  gatewayPoolService?: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;
};

type TGatewayDeps = TGatewayServices;

// Gateways older than the minimum reject any command longer than 2048 characters with this message.
const OLD_GATEWAY_COMMAND_LIMIT = new RE2("command exceeds 2048 characters", "i");

export const ONE_CERTIFICATE_WITH_BINDINGS_MESSAGE =
  "A Windows Certificate Store sync with IIS bindings holds exactly one certificate, because a binding serves one certificate. Unlink the others, or create a separate sync for each certificate.";

const getThumbprint = (certificatePem: string) =>
  new crypto.nativeCrypto.X509Certificate(certificatePem).fingerprint.split(":").join("").toUpperCase();

const isRsaKey = (privateKey: string) => {
  try {
    return crypto.nativeCrypto.createPrivateKey({ key: privateKey, format: "pem" }).asymmetricKeyType === "rsa";
  } catch {
    return false;
  }
};

const THUMBPRINT = new RE2("^[0-9A-F]{40}$");

const refKey = (ref: TStoreCertificateRef) => `${ref.thumbprint.toUpperCase()}|${ref.store.toLowerCase()}`;

const undeletableMessage = (entry: TStoreCertificateRef, reason: string) =>
  `Windows could not delete certificate ${entry.thumbprint} from the ${entry.store} store, so it was left there${
    reason ? ` (${reason.trim()})` : ""
  }. Delete it in the Certificates console (certlm.msc), then sync again.`;

// IIS identifies a binding by site and binding information; site and host names are case-insensitive.
const iisBindingKey = (binding: { siteName: string; ipAddress: string; port: number; hostname?: string }) =>
  `${binding.siteName.toLowerCase()}|${binding.ipAddress}:${binding.port}:${(binding.hostname ?? "").toLowerCase()}`;

// The HTTP.sys entry a binding uses, as Get-SslKey builds it. Bindings without SNI on one IP and port share it.
const sslEntryKey = (binding: { ipAddress: string; port: number; hostname?: string; sni: boolean }) =>
  binding.sni
    ? `hostnameport=${(binding.hostname ?? "").toLowerCase()}:${binding.port}`
    : `ipport=${binding.ipAddress === "*" ? "0.0.0.0" : binding.ipAddress}:${binding.port}`;

// The first entry for a copy wins, so this run's entries take precedence over the ones it read.
const uniqueInstalled = (entries: TStoreInstalledCertificate[]) => {
  const byKey = new Map<string, TStoreInstalledCertificate>();
  entries.forEach((entry) => {
    if (!byKey.has(refKey(entry))) byKey.set(refKey(entry), entry);
  });
  return [...byKey.values()];
};

// Identifies the server a sync delivers to: the host its WinRM connection names, or the sync's own target host on an
// LDAP connection, which reaches many machines, together with the Gateway that reaches it. The Gateway is part of it
// because a name such as localhost is a different machine behind each Gateway.
export const getStoreServerKey = (pkiSync: {
  connection: { app: string; credentials?: unknown; gatewayId?: string | null; gatewayPoolId?: string | null };
  destinationConfig?: unknown;
}) => {
  const { connection } = pkiSync;
  const source = connection.app === AppConnection.LDAP ? pkiSync.destinationConfig : connection.credentials;
  const host = ((source as { host?: string } | null | undefined)?.host ?? "").trim().toLowerCase();
  return `${host}@${connection.gatewayId ?? connection.gatewayPoolId ?? ""}`;
};

// The record is the only account of what the sync put on its server, and it names that server. Once the sync points
// at another host or goes through another Gateway (a different connection, an edit to the connection, or a new target
// host), the record is ignored, so the new server is never treated as holding the old server's copies and bindings.
// A different connection to the same host through the same Gateway keeps it. That also covers a run that was still
// writing the old server's record when the change was saved. It is never rebuilt from the certificate rows, whose
// externalIdentifier outlives the change.
export const readDestinationState = (raw: unknown, server: string): TWindowsCertificateStoreDestinationState => {
  const parsed = WindowsCertificateStoreDestinationStateSchema.safeParse(raw ?? {});
  return parsed.success && parsed.data.server === server ? parsed.data : { server, installed: [], bindings: [] };
};

// The thumbprints a certificate takes over from: earlier copies of it the sync installed, and the certificate it
// renewed (addRenewedCertificateToSyncs gives the new certificate's row the old one's externalIdentifier). A sync
// with IIS bindings holds one certificate, so that certificate replaces everything the sync installed.
export const replacedThumbprints = ({
  certificateId,
  installed,
  records,
  holdsOneCertificate
}: {
  certificateId?: string;
  installed: TStoreInstalledCertificate[];
  records: Array<{ certificateId?: string | null; externalIdentifier?: string | null }>;
  holdsOneCertificate: boolean;
}) => {
  const previous = records.find(
    (record) => certificateId && record.certificateId === certificateId
  )?.externalIdentifier;
  const thumbprints = [
    ...installed
      .filter((entry) => holdsOneCertificate || (certificateId && entry.certificateId === certificateId))
      .map((entry) => entry.thumbprint),
    ...(previous ? [previous] : [])
  ].map((thumbprint) => thumbprint.toUpperCase());
  return [...new Set(thumbprints.filter((thumbprint) => THUMBPRINT.test(thumbprint)))];
};

// Which recorded store copies a run deletes. A copy is kept while its certificate is still in the sync (skipped this
// run, or linked and active but not in this run's map). A copy of a certificate the sync now holds elsewhere is
// deleted. Any other copy is deleted when it was removed from the sync, when its certificate was renewed, or when the
// sync may remove certificates.
export const planInstalledCleanup = ({
  installed,
  current,
  mapCertificateIds,
  linkedActiveCertificateIds,
  renewedCertificateIds,
  canRemoveCertificates
}: {
  installed: TStoreInstalledCertificate[];
  current: TStoreInstalledCertificate[];
  mapCertificateIds: Set<string>;
  linkedActiveCertificateIds: Set<string>;
  renewedCertificateIds: Set<string>;
  canRemoveCertificates: boolean;
}) => {
  const currentKeys = new Set(current.map(refKey));
  const currentCertificateIds = new Set(current.map((entry) => entry.certificateId).filter(Boolean));
  const retire: TStoreInstalledCertificate[] = [];
  const keep: TStoreInstalledCertificate[] = [];
  uniqueInstalled(installed).forEach((entry) => {
    if (currentKeys.has(refKey(entry))) return;
    const id = entry.certificateId;
    if (id && currentCertificateIds.has(id)) retire.push(entry);
    else if (id && (mapCertificateIds.has(id) || linkedActiveCertificateIds.has(id))) keep.push(entry);
    else if (entry.removalRequested || (id && renewedCertificateIds.has(id)) || canRemoveCertificates)
      retire.push(entry);
    else keep.push(entry);
  });
  return { retire, keep };
};

// Bindings the sync set that are no longer in its settings. One that shares its HTTP.sys entry with a binding still in
// the settings stays recorded, because removing that entry would take the certificate off the other binding too.
export const planBindingRelease = (recorded: TStoreManagedBinding[], configured: TWindowsIisBinding[]) => {
  const configuredKeys = new Set(configured.map(iisBindingKey));
  const configuredSslKeys = new Set(configured.map(sslEntryKey));
  const dropped = recorded.filter((binding) => !configuredKeys.has(iisBindingKey(binding)));
  return {
    release: dropped.filter((binding) => !configuredSslKeys.has(sslEntryKey(binding))),
    held: dropped.filter((binding) => configuredSslKeys.has(sslEntryKey(binding)))
  };
};

// The bindings the sync set, after a run. A binding in the settings is recorded once a certificate was put on it, and
// keeps whether the sync created it in IIS.
export const recordConfiguredBindings = ({
  recorded,
  configured,
  applied,
  createdIndexes
}: {
  recorded: TStoreManagedBinding[];
  configured: TWindowsIisBinding[];
  applied: boolean;
  createdIndexes: Set<number>;
}): TStoreManagedBinding[] =>
  configured.flatMap((binding, index) => {
    const previous = recorded.find((entry) => iisBindingKey(entry) === iisBindingKey(binding));
    if (!applied) return previous ? [previous] : [];
    return [
      {
        siteName: binding.siteName,
        ipAddress: binding.ipAddress,
        port: binding.port,
        hostname: binding.hostname ?? "",
        sni: binding.sni,
        created: Boolean(previous?.created) || createdIndexes.has(index)
      }
    ];
  });

const firstLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);

const runStoreScript = async (
  script: string,
  target: TWinRMSyncTarget,
  gatewayDeps: TGatewayDeps,
  secret?: string
): Promise<TStoreSyncResult> => {
  if (script.length > WINDOWS_RUN_COMMAND_MAX_CHARS) {
    throw new PkiSyncError({
      shouldRetry: false,
      message: `This certificate is too large to send through the Gateway (${script.length} of ${WINDOWS_RUN_COMMAND_MAX_CHARS} characters). Reduce the number of IIS bindings or key access accounts.`
    });
  }

  let result: WinRmRunCommandResult;
  try {
    result = await executeWinRMGatewayOperation<WinRmRunCommandResult>(
      {
        ...target,
        endpoint: WinRmRpcEndpoint.RunCommand,
        params: { command: script, timeoutMs: WINDOWS_STORE_COMMAND_TIMEOUT_MS }
      },
      gatewayDeps
    );
  } catch (err) {
    if (OLD_GATEWAY_COMMAND_LIMIT.test((err as Error)?.message ?? "")) {
      throw new PkiSyncError({
        shouldRetry: false,
        message: `This sync needs a Gateway running Infisical CLI ${WINDOWS_CERTIFICATE_STORE_MIN_GATEWAY_VERSION} or later. Upgrade the Gateway, then sync again.`
      });
    }
    throw err;
  }

  const redact = (text: string) => (secret ? text.split(secret).join("[REDACTED]") : text);
  if (result.exitCode !== 0) {
    throw new PkiSyncError({
      message: redact(firstLine(result.stderr) ?? `The script exited with code ${result.exitCode} and gave no reason.`)
    });
  }

  const parsed = parseStoreSyncResult(result.stdout);
  if (!parsed) {
    throw new PkiSyncError({ message: "The server finished the sync but did not report what it changed." });
  }
  return parsed;
};

const executeStoreHostCommand = async (
  kind: HostCommandKind,
  plan: { command: string; context: THostCommandContext },
  target: TWinRMSyncTarget,
  gatewayDeps: TGatewayDeps
): Promise<THostCommandExecutionResult> => {
  const result = await executeWinRMGatewayOperation<WinRmRunCommandResult>(
    {
      ...target,
      endpoint: WinRmRpcEndpoint.RunCommand,
      params: {
        command: renderHostCommandContext(plan.command, plan.context, toPowerShellLiteral),
        timeoutMs: HOST_COMMAND_TIMEOUT_MS[kind]
      }
    },
    gatewayDeps
  );
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
};

const buildStoreHostCommandPlan = (
  kind: HostCommandKind,
  command: string | null | undefined,
  commonNames: Array<string | undefined>
) => {
  if (!command) return undefined;
  return {
    command,
    context: buildHostCommandContext({
      kind,
      command,
      destinationDirectory: "",
      certificates: commonNames.map((commonName) => ({ paths: [], commonName })),
      unavailableVariables: WINDOWS_CERTIFICATE_STORE_UNAVAILABLE_HOST_COMMAND_VARIABLES
    })
  };
};

const runStoreHealthCheck = async ({
  pkiSync,
  certificateMap,
  resolveTarget,
  gatewayDeps
}: {
  pkiSync: THealthCheckTarget;
  certificateMap: TCertificateMap;
  resolveTarget: () => Promise<TWinRMSyncTarget>;
  gatewayDeps: TGatewayDeps;
}): Promise<THealthCheckCommandResult | undefined> => {
  const options = (pkiSync.syncOptions ?? {}) as Partial<TWindowsCertificateStorePkiSyncOptions>;
  const certificates = Object.values(certificateMap);
  if (commandNeedsCertificateData(options.healthCheckCommand ?? undefined) && certificates.length === 0) {
    return undefined;
  }

  const plan = buildStoreHostCommandPlan(
    HostCommandKind.HealthCheck,
    options.healthCheckCommand,
    certificates.map((certificate) => certificate.commonName ?? undefined)
  );
  if (!plan) return undefined;

  const target = await resolveTarget().catch((err: unknown) => err as Error);
  return runHealthCheckCommand({
    syncId: pkiSync.id,
    execute: async () => {
      if (target instanceof Error) throw target;
      return executeStoreHostCommand(HostCommandKind.HealthCheck, plan, target, gatewayDeps);
    }
  });
};

export const runWindowsCertificateStoreHealthCheck = (
  pkiSync: THealthCheckTarget,
  certificateMap: TCertificateMap,
  gatewayDeps: TGatewayDeps
) =>
  runStoreHealthCheck({
    pkiSync,
    certificateMap,
    resolveTarget: () => buildWinRMTarget(pkiSync, gatewayDeps),
    gatewayDeps
  });

export const testWindowsCertificateStoreReachability = async (
  pkiSync: TPkiSyncWithCredentials,
  gatewayDeps: TGatewayDeps
): Promise<void> => {
  const target = await buildWinRMTarget(pkiSync, gatewayDeps);
  try {
    await withReachabilityDeadline(() =>
      executeWinRMGatewayOperation({ ...target, endpoint: WinRmRpcEndpoint.Test }, gatewayDeps)
    );
  } catch (err) {
    const gatewayLabel = await resolveGatewayLabel(gatewayDeps.gatewayV2Service, target.gatewayId);
    throw new PkiSyncError({
      shouldRetry: false,
      message: describeHostFailure({
        error: err,
        host: target.credentials.host,
        gatewayLabel,
        transport: "WinRM"
      })
    });
  }
};

export const windowsCertificateStorePkiSyncFactory = ({
  certificateSyncDAL,
  certificateDAL,
  pkiSyncDAL,
  gatewayV2Service,
  gatewayPoolService,
  keyStore
}: TWindowsCertificateStorePkiSyncFactoryDeps) => {
  const gatewayDeps = { gatewayV2Service, gatewayPoolService, keyStore };

  // The record and the sync's certificate links are read from the primary: the previous run, or a renewal, wrote
  // them moments ago, and a replica that lags would hand this run a state without them.
  const loadDestinationState = async (pkiSync: TPkiSyncWithCredentials) => {
    const [syncRow, records] = await Promise.all([
      pkiSyncDAL.findById(pkiSync.id, pkiSyncDAL.primaryNode()),
      certificateSyncDAL.findByPkiSyncId(pkiSync.id, certificateSyncDAL.primaryNode())
    ]);
    const server = getStoreServerKey(pkiSync);
    const state = readDestinationState(syncRow?.destinationState, server);
    const recorded = WindowsCertificateStoreDestinationStateSchema.safeParse(syncRow?.destinationState ?? {});
    const isRecordForAnotherServer =
      Boolean(syncRow?.destinationState) && !(recorded.success && recorded.data.server === server);
    return {
      state,
      // Copies a removal left on the server the sync has since moved away from. Nothing tracks them any more.
      abandonedRemovals:
        isRecordForAnotherServer && recorded.success && recorded.data.installed.some((entry) => entry.removalRequested),
      // A row's externalIdentifier is a thumbprint on the server the record describes, so it says nothing about
      // another one.
      records: isRecordForAnotherServer ? records.map((record) => ({ ...record, externalIdentifier: null })) : records,
      syncRow
    };
  };

  const saveDestinationState = (pkiSync: TPkiSyncWithCredentials, state: TWindowsCertificateStoreDestinationState) =>
    pkiSyncDAL.updateById(pkiSync.id, {
      destinationState: JSON.stringify({
        server: getStoreServerKey(pkiSync),
        installed: uniqueInstalled(state.installed),
        bindings: state.bindings
      })
    });

  const managedThumbprints = (installed: TStoreInstalledCertificate[]) => [
    ...new Set(installed.map((entry) => entry.thumbprint.toUpperCase()))
  ];

  const syncCertificates = async (
    pkiSync: TPkiSyncWithCredentials,
    certificateMap: TCertificateMap
  ): Promise<TPkiSyncSyncResult> => {
    const config = pkiSync.destinationConfig as TWindowsCertificateStorePkiSyncConfig;
    const options = (pkiSync.syncOptions ?? {}) as Partial<TWindowsCertificateStorePkiSyncOptions>;
    const store = config.store ?? WindowsCertificateStoreName.My;
    const bindings = options.iisBindings ?? [];
    const accounts = (options.privateKeyAccess ?? []).map((entry) => entry.identity);
    const entries = Object.entries(certificateMap);

    if (bindings.length > 0 && entries.length > 1) {
      throw new PkiSyncError({ shouldRetry: false, message: ONE_CERTIFICATE_WITH_BINDINGS_MESSAGE });
    }

    const target = await buildWinRMTarget(pkiSync, gatewayDeps);
    const gatewayLabel = await resolveGatewayLabel(gatewayV2Service, target.gatewayId);
    const describeFailure = (error: unknown) =>
      error instanceof PkiSyncError
        ? error.message
        : describeHostFailure({ error, host: target.credentials.host, gatewayLabel, transport: "WinRM" });

    const healthCheck = await runStoreHealthCheck({
      pkiSync,
      certificateMap,
      resolveTarget: async () => target,
      gatewayDeps
    });
    if (healthCheck && didHealthCheckFail(healthCheck)) {
      logger.info(
        `Windows Certificate Store PKI sync [syncId=${pkiSync.id}]: health check failed, installed nothing (${buildHealthCheckCommandFailureMessage(healthCheck)})`
      );
      return buildHealthCheckFailureSyncResult(certificateMap, healthCheck);
    }

    const failedUploads: Array<{ name: string; error: string }> = [];
    const failedRemovals: Array<{ name: string; error: string }> = [];
    const skippedCertificates: Array<{ name: string; reason: string }> = [];
    const installedCommonNames: Array<string | undefined> = [];
    let uploaded = 0;
    let removed = 0;

    const mapCertificateIds = new Set(
      entries.map(([, data]) => data.certificateId).filter((id): id is string => typeof id === "string")
    );
    const { state, records, syncRow, abandonedRemovals } = await loadDestinationState(pkiSync);
    const managed = managedThumbprints(state.installed);
    const current: TStoreInstalledCertificate[] = [];
    // Copies a failed install may have imported before it failed. Recorded so a later cleanup can find them.
    const attempted: TStoreInstalledCertificate[] = [];
    const createdBindingIndexes = new Set<number>();

    for (const [name, data] of entries) {
      if (!data.cert) {
        skippedCertificates.push({ name, reason: "Missing certificate data" });
        // eslint-disable-next-line no-continue
        continue;
      }
      if (!data.privateKey) {
        failedUploads.push({
          name,
          error:
            "This certificate has no private key in Infisical (for example, it was issued from an external CSR), so it cannot be imported into the Windows certificate store."
        });
        // eslint-disable-next-line no-continue
        continue;
      }
      if (!isRsaKey(data.privateKey)) {
        failedUploads.push({
          name,
          error:
            "The Windows Certificate Store sync supports RSA certificates only. This certificate uses another key type."
        });
        // eslint-disable-next-line no-continue
        continue;
      }

      const pfxPassword = crypto.randomBytes(24).toString("base64url");
      const certificateId = typeof data.certificateId === "string" ? data.certificateId : undefined;
      let thumbprint: string | undefined;
      try {
        thumbprint = getThumbprint(data.cert);
        const pfx = await generatePkcs12FromCertificate({
          certificate: data.cert,
          certificateChain: "",
          privateKey: data.privateKey,
          password: pfxPassword,
          alias: name
        });

        const result = await runStoreScript(
          buildStoreInstallScript({
            pfxBase64: pfx.toString("base64"),
            pfxPassword,
            thumbprint,
            store,
            friendlyName: name,
            allowExport: options.allowPrivateKeyExport ?? false,
            accounts,
            bindings,
            managed,
            replaces: replacedThumbprints({
              certificateId,
              installed: state.installed,
              records,
              holdsOneCertificate: bindings.length > 0
            })
          }),
          target,
          gatewayDeps,
          pfxPassword
        );
        result.createdBindings.forEach((index) => createdBindingIndexes.add(index));
        current.push({ thumbprint, store, certificateId });

        if (certificateId) {
          const metadata: TWindowsCertificateStoreSyncMetadata = { thumbprint, store };
          let record = await certificateSyncDAL.findByPkiSyncAndCertificate(
            pkiSync.id,
            certificateId,
            certificateSyncDAL.primaryNode()
          );
          if (!record) {
            [record] = await certificateSyncDAL.addCertificates(pkiSync.id, [
              { certificateId, externalIdentifier: thumbprint }
            ]);
          }
          if (record) {
            await certificateSyncDAL.updateById(record.id, { externalIdentifier: thumbprint, syncMetadata: metadata });
          }
        }
        installedCommonNames.push(data.commonName ?? undefined);
        uploaded += 1;
      } catch (err) {
        if (thumbprint) attempted.push({ thumbprint, store, certificateId });
        failedUploads.push({ name, error: describeFailure(err) });
      }
    }

    const configuredBindings = recordConfiguredBindings({
      recorded: state.bindings,
      configured: bindings,
      applied: uploaded > 0,
      createdIndexes: createdBindingIndexes
    });
    const { release, held } = planBindingRelease(state.bindings, bindings);
    let nextInstalled = [...current, ...attempted, ...state.installed];
    let nextBindings = [...configuredBindings, ...held, ...release];

    // Clean up only after every certificate is in place, so nothing is deleted while a binding could still need it.
    if (failedUploads.length === 0) {
      const candidateIds = [
        ...new Set(state.installed.map((entry) => entry.certificateId).filter((id): id is string => Boolean(id)))
      ].filter((id) => !mapCertificateIds.has(id));
      const linkedIds = new Set(records.map((record) => record.certificateId));
      const activeIds = new Set(
        (await certificateDAL.findActiveCertificatesByIds(candidateIds, certificateDAL.primaryNode())).map(
          (certificate) => certificate.id
        )
      );
      const inactiveIds = candidateIds.filter((id) => !activeIds.has(id));
      const renewedIds = new Set(
        inactiveIds.length
          ? (await certificateDAL.find({ $in: { id: inactiveIds } }, { tx: certificateDAL.primaryNode() }))
              .filter((certificate) => Boolean(certificate.renewedByCertificateId))
              .map((certificate) => certificate.id)
          : []
      );
      const { retire, keep } = planInstalledCleanup({
        installed: state.installed,
        current,
        mapCertificateIds,
        linkedActiveCertificateIds: new Set([...activeIds].filter((id) => linkedIds.has(id))),
        renewedCertificateIds: renewedIds,
        canRemoveCertificates: options.canRemoveCertificates ?? false
      });

      if (retire.length > 0 || release.length > 0) {
        try {
          // This run's certificates are the sync's own too: a binding it just moved to one is still its to release.
          const result = await runStoreScript(
            buildStoreRemoveScript({
              retire,
              release,
              managed: managedThumbprints([...state.installed, ...current])
            }),
            target,
            gatewayDeps
          );
          const deletedEntries = result.deleted.map((index) => retire[index]).filter(Boolean);
          const deletedKeys = new Set(deletedEntries.map(refKey));
          const releasedBindings = new Set(result.released.map((index) => release[index]).filter(Boolean));
          nextInstalled = [...current, ...keep, ...retire.filter((entry) => !deletedKeys.has(refKey(entry)))];
          nextBindings = [
            ...configuredBindings,
            ...held,
            ...release.filter((binding) => !releasedBindings.has(binding))
          ];

          const currentIds = new Set(current.map((entry) => entry.certificateId));
          const doneIds = [
            ...new Set(
              deletedEntries
                .map((entry) => entry.certificateId)
                .filter((id): id is string => Boolean(id) && !currentIds.has(id))
            )
          ].filter((id) => !nextInstalled.some((entry) => entry.certificateId === id));
          if (doneIds.length > 0) await certificateSyncDAL.removeCertificates(pkiSync.id, doneIds);
          removed = doneIds.length;
          result.stillBound
            .map((index) => retire[index])
            .filter(Boolean)
            .forEach(({ thumbprint }) =>
              failedRemovals.push({
                name: thumbprint,
                error: `Certificate ${thumbprint} was left in the store because an HTTPS binding still uses it.`
              })
            );
          result.undeletable.forEach(({ index, reason }) => {
            const entry = retire[index];
            if (entry) failedRemovals.push({ name: entry.thumbprint, error: undeletableMessage(entry, reason) });
          });
        } catch (err) {
          failedRemovals.push({
            name: `${retire.length} certificate(s) and ${release.length} binding(s)`,
            error: describeFailure(err)
          });
        }
      } else {
        nextInstalled = [...current, ...keep];
      }
    } else {
      logger.info(
        `Windows Certificate Store PKI sync [syncId=${pkiSync.id}]: skipped retiring replaced certificates because ${failedUploads.length} certificate(s) failed to install`
      );
    }

    await saveDestinationState(pkiSync, { installed: nextInstalled, bindings: nextBindings });

    // A removal that left copies for this sync to delete reported a failure. Once they are gone, that failure no
    // longer holds. Copies left on a server the sync has moved away from are never deleted, so that failure stays and
    // says so.
    const hadRequestedRemovals = state.installed.some((entry) => entry.removalRequested);
    if (abandonedRemovals && syncRow?.removeStatus === PkiSyncStatus.Failed) {
      await pkiSyncDAL.updateById(pkiSync.id, {
        lastRemoveMessage:
          "This sync now delivers to a different server. Certificates a removal left on the previous server are still there; delete them on that server."
      });
    } else if (
      hadRequestedRemovals &&
      !uniqueInstalled(nextInstalled).some((entry) => entry.removalRequested) &&
      syncRow?.removeStatus === PkiSyncStatus.Failed
    ) {
      await pkiSyncDAL.updateById(pkiSync.id, {
        removeStatus: PkiSyncStatus.Succeeded,
        lastRemoveMessage: null,
        lastRemovedAt: new Date()
      });
    }

    const postSyncPlan = uploaded
      ? buildStoreHostCommandPlan(HostCommandKind.PostSync, options.postSyncCommand, installedCommonNames)
      : undefined;
    const postSyncCommand = postSyncPlan
      ? await runPostSyncCommand({
          syncId: pkiSync.id,
          execute: () => executeStoreHostCommand(HostCommandKind.PostSync, postSyncPlan, target, gatewayDeps)
        })
      : undefined;

    return {
      uploaded,
      removed: removed > 0 ? removed : undefined,
      skipped: skippedCertificates.length,
      healthCheck,
      postSyncCommand,
      details: {
        failedUploads: failedUploads.length > 0 ? failedUploads : undefined,
        failedRemovals: failedRemovals.length > 0 ? failedRemovals : undefined,
        skippedCertificates: skippedCertificates.length > 0 ? skippedCertificates : undefined
      },
      // Reported as a partial failure with its own reason, not counted as certificates that failed to sync.
      partialFailureMessage:
        failedRemovals.length > 0
          ? `The sync could not finish cleaning up the server. ${failedRemovals.map(({ error }) => error).join(" ")}`
          : undefined
    };
  };

  // Deletes every copy the sync installed of the named certificates and unlinks them. Bindings are never changed here,
  // so a copy one still uses (or one Windows refuses to delete) stays recorded for the next sync to delete, and the
  // removal fails with the reason. Its row is unlinked regardless: a linked row would count against the sync's
  // one-certificate limit and block every later sync and settings change.
  const removeCertificates = async (
    pkiSync: TPkiSyncWithCredentials,
    certificateNames: string[],
    deps?: { certificateMap?: TCertificateMap }
  ): Promise<void> => {
    if (certificateNames.length === 0) return;

    const { state, records } = await loadDestinationState(pkiSync);
    const targetIds = new Set(
      certificateNames
        .map((name) => deps?.certificateMap?.[name]?.certificateId)
        .filter((id): id is string => typeof id === "string")
    );
    const retire = uniqueInstalled(
      state.installed.filter((entry) => entry.certificateId && targetIds.has(entry.certificateId))
    );
    const targetRecords = records.filter((record) => targetIds.has(record.certificateId));
    if (retire.length === 0 && targetRecords.length === 0) return;

    // The copies are recorded for deletion and the rows unlinked before the host is reached, so a removal that fails
    // part way, or can't reach the host at all, still leaves the next sync to finish it.
    const retireKeys = new Set(retire.map(refKey));
    const markedInstalled = state.installed.map((entry) =>
      retireKeys.has(refKey(entry)) ? { ...entry, removalRequested: true } : entry
    );
    if (retire.length > 0)
      await saveDestinationState(pkiSync, { installed: markedInstalled, bindings: state.bindings });
    if (targetRecords.length > 0) {
      await certificateSyncDAL.removeCertificates(
        pkiSync.id,
        targetRecords.map((record) => record.certificateId)
      );
    }

    let stillBound: TStoreInstalledCertificate[] = [];
    let undeletable: { entry: TStoreInstalledCertificate; reason: string }[] = [];
    if (retire.length > 0) {
      const target = await buildWinRMTarget(pkiSync, gatewayDeps);
      const result = await runStoreScript(
        buildStoreRemoveScript({ retire, release: [], managed: managedThumbprints(state.installed) }),
        target,
        gatewayDeps
      );
      stillBound = result.stillBound.map((index) => retire[index]).filter(Boolean);
      undeletable = result.undeletable
        .map(({ index, reason }) => ({ entry: retire[index], reason }))
        .filter(({ entry }) => Boolean(entry));
      const deletedKeys = new Set(
        result.deleted
          .map((index) => retire[index])
          .filter(Boolean)
          .map(refKey)
      );
      await saveDestinationState(pkiSync, {
        installed: markedInstalled.filter((entry) => !deletedKeys.has(refKey(entry))),
        bindings: state.bindings
      });
    }

    const messages: string[] = [];
    if (stillBound.length > 0) {
      const thumbprints = [...new Set(stillBound.map((entry) => entry.thumbprint))];
      messages.push(
        `Left ${thumbprints.join(", ")} in the store because an HTTPS binding still uses ${
          thumbprints.length === 1 ? "it" : "them"
        }. The next sync deletes ${thumbprints.length === 1 ? "it" : "them"} once no binding uses ${
          thumbprints.length === 1 ? "it" : "them"
        }.`
      );
    }
    undeletable.forEach(({ entry, reason }) => messages.push(undeletableMessage(entry, reason)));
    if (messages.length > 0) throw new PkiSyncError({ shouldRetry: false, message: messages.join(" ") });
  };

  return { syncCertificates, removeCertificates };
};
