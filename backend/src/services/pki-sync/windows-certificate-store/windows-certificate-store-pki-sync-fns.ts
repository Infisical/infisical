/* eslint-disable no-await-in-loop */
import RE2 from "re2";

import {
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService,
  WinRmRpcEndpoint,
  WinRmRunCommandResult
} from "@app/domains/platform/gateway/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { splitPemChain } from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { decryptAppConnectionCredentials } from "@app/services/app-connection/app-connection-fns";
import { executeWinRMGatewayOperation } from "@app/services/app-connection/winrm";
import { TCertificateSyncDALFactory } from "@app/services/certificate-sync/certificate-sync-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import {
  generatePkcs12FromCertificate,
  getCertificateCredentials,
  Pkcs12KeyEncryption
} from "@app/services/certificate/certificate-fns";
import { TCertificateSecretDALFactory } from "@app/services/certificate/certificate-secret-dal";

import { TPkiSyncDALFactory } from "../pki-sync-dal";
import { PkiSync, PkiSyncStatus } from "../pki-sync-enums";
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
  findCertificateThumbprint,
  getCertificateThumbprint as getThumbprint,
  HostCommandKind
} from "../pki-sync-host-command-fns";
import { describeHostFailure, resolveGatewayLabel } from "../pki-sync-host-error-fns";
import { runPostSyncCommand, TPostSyncCommandResult } from "../pki-sync-post-sync-command-fns";
import {
  TCertificateMap,
  THealthCheckTarget,
  TPkiSyncRemovalOptions,
  TPkiSyncCertificateKeyDeps,
  TPkiSyncSyncResult,
  TPkiSyncWithCredentials
} from "../pki-sync-types";
import { executeWinRMHostCommand, testWinRMReachability } from "../pki-sync-winrm-fns";
import { buildWinRMTarget, TGatewayServices, TWinRMSyncTarget } from "../pki-sync-winrm-target-fns";
import {
  IIS_APP_ID,
  WINDOWS_CERTIFICATE_STORE_MIN_GATEWAY_VERSION,
  WINDOWS_CERTIFICATE_STORE_UNAVAILABLE_HOST_COMMAND_VARIABLES,
  WINDOWS_RUN_COMMAND_MAX_CHARS,
  WINDOWS_STORE_AES_PFX_MIN_BUILD,
  WINDOWS_STORE_COMMAND_TIMEOUT_MS,
  WINDOWS_STORE_MIN_BUILD,
  WINDOWS_STORE_RESERVED_CERTIFICATE_CHARS,
  WindowsCertificateStoreName
} from "./windows-certificate-store-pki-sync-constants";
import {
  createWindowsStorePfxPassword,
  sealedPfxPlaceholder,
  sealPfxForWindowsStore
} from "./windows-certificate-store-pki-sync-envelope";
import { WindowsCertificateStoreDestinationStateSchema } from "./windows-certificate-store-pki-sync-schemas";
import {
  buildStoreInstallScript,
  buildStoreKeyScript,
  parseStoreKeyResult,
  parseStoreSyncResult,
  planStoreRemoveCommands,
  sslEntryKeyOf,
  TStoreCertificateRef,
  TStoreInstallInput,
  TStoreRemoveInput,
  TStoreSyncResult,
  windowsStoreKeyName
} from "./windows-certificate-store-pki-sync-script";
import {
  TStoreImportedCopy,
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
  certificateDAL: Pick<TCertificateDALFactory, "findActiveCertificatesByIds" | "primaryNode">;
  pkiSyncDAL: Pick<
    TPkiSyncDALFactory,
    | "findByDestinationAndOrgId"
    | "findWindowsCertificateStoreSyncsHoldingCertificates"
    | "findById"
    | "updateDestinationState"
    | "primaryNode"
  >;
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  gatewayReadService?: Pick<TGatewayReadService, "getGatewayById">;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;
  kmsDataKeyService: TKmsDataKeyService;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "findOne">;
  kmsKeyService: TKmsKeyService;
};

type TGatewayDeps = TGatewayServices;

// Gateways older than the minimum reject any command longer than 2048 characters with this message.
const OLD_GATEWAY_COMMAND_LIMIT = new RE2("command exceeds 2048 characters", "i");

export const ONE_CERTIFICATE_WITH_BINDINGS_MESSAGE =
  "A Windows Server Certificate Store sync with IIS bindings holds exactly one certificate, because a binding serves one certificate. Unlink the others, or create a separate sync for each certificate.";

const isRsaKey = (privateKey: string) => {
  try {
    return crypto.nativeCrypto.createPrivateKey({ key: privateKey, format: "pem" }).asymmetricKeyType === "rsa";
  } catch {
    return false;
  }
};

const NO_PRIVATE_KEY_MESSAGE =
  "Infisical holds no private key it can read for this certificate (for example, it was issued from an external CSR), so it cannot be imported into the Windows certificate store.";

// Why the sync can't import a certificate into the Windows certificate store, or undefined when it can. A sync run and
// every check that asks whether a certificate could go on a binding apply this same key rule.
const windowsStoreImportRefusal = (privateKey: string | undefined) => {
  if (!privateKey) return NO_PRIVATE_KEY_MESSAGE;
  if (!isRsaKey(privateKey)) {
    return "The Windows Server Certificate Store sync supports RSA certificates only. This certificate uses another key type.";
  }
  return undefined;
};

// The certificates among these that are active, not renewed, and have an RSA private key Infisical can read. A key
// that can't be read counts as missing, as in a sync run's certificate map, so a check that needs a replacement fails
// closed and changes nothing.
export const findImportableWindowsStoreCertificateIds = async (
  certificateIds: string[],
  { certificateDAL, certificateSecretDAL, kmsDataKeyService, kmsKeyService }: TPkiSyncCertificateKeyDeps
) => {
  if (certificateIds.length === 0) return [];
  const primary = certificateDAL.primaryNode();
  const active = await certificateDAL.findActiveCertificatesByIds(certificateIds, primary);
  const importable = await Promise.all(
    active.map(async (certificate) => {
      const privateKey = await getCertificateCredentials({
        certId: certificate.id,
        projectId: certificate.projectId,
        certificateSecretDAL: { findOne: (filter) => certificateSecretDAL.findOne(filter, primary) },
        kmsDataKeyService,
        kmsKeyService
      }).then(
        ({ certPrivateKey }) => certPrivateKey,
        (error: unknown) => {
          if (error instanceof NotFoundError) return undefined;
          logger.warn(
            { certificateId: certificate.id, error },
            `Windows Server Certificate Store sync: could not read a certificate's private key, so it can't replace another [certificateId=${certificate.id}]`
          );
          return undefined;
        }
      );
      return windowsStoreImportRefusal(privateKey) ? undefined : certificate.id;
    })
  );
  return importable.filter((id): id is string => Boolean(id));
};

// The intermediate CA certificates of a certificate's chain, as base64 DER. The certificate itself and any
// self-signed root are left out: a root on the server would change what the server trusts, and clients bring their own.
export const intermediateCertificates = (chainPem: string | undefined, leafThumbprint: string) =>
  (chainPem ? splitPemChain(chainPem) : []).flatMap((pem) => {
    try {
      const certificate = new crypto.nativeCrypto.X509Certificate(pem);
      const thumbprint = certificate.fingerprint.split(":").join("").toUpperCase();
      const isRoot = certificate.subject === certificate.issuer && certificate.verify(certificate.publicKey);
      return thumbprint === leafThumbprint || isRoot ? [] : [certificate.raw.toString("base64")];
    } catch {
      return [];
    }
  });

const refKey = (ref: TStoreCertificateRef) => `${ref.thumbprint.toUpperCase()}|${ref.store.toLowerCase()}`;

const undeletableMessage = (entry: TStoreCertificateRef, reason: string) =>
  `Windows could not delete certificate ${entry.thumbprint} from the ${entry.store} store, so it was left there${
    reason ? ` (${reason.trim()})` : ""
  }. Delete it in the Certificates console (certlm.msc), then sync again.`;

const bindingLabel = (binding: TWindowsIisBinding) =>
  `https ${binding.ipAddress}:${binding.port}${binding.hostname ? ` (${binding.hostname})` : ""} on site '${binding.siteName}'`;

// The first entry for a copy wins, so this run's entries take precedence over the ones it read.
const uniqueInstalled = (entries: TStoreImportedCopy[]) => {
  const byKey = new Map<string, TStoreImportedCopy>();
  entries.forEach((entry) => {
    if (!byKey.has(refKey(entry))) byKey.set(refKey(entry), entry);
  });
  return [...byKey.values()];
};

// The record names the server it describes by the identity the scripts report (MachineGuid and computer name), so the
// same server under a new address or Gateway keeps its record, and another server never inherits it. It is never
// rebuilt from the certificate rows. A record that can't be read is undefined, never an empty record: read as empty, it
// would be written over, and the copies it named would never be deleted.
export const readDestinationState = (raw: unknown): TWindowsCertificateStoreDestinationState | undefined => {
  const parsed = WindowsCertificateStoreDestinationStateSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : undefined;
};

const UNREADABLE_RECORD_MESSAGE =
  "Infisical could not read this sync's record of the certificates it imported on the server, so the sync changed nothing. Contact support.";

// The copies a certificate that can't install would have replaced, which a run keeps: the copies recorded for it, the
// one its row names (addRenewedCertificateToSyncs gives a renewal the row of the certificate it renewed), and on a sync
// with bindings every recorded copy, since the bindings may serve any of them.
export const keptForFailedInstall = ({
  certificateId,
  installed,
  records,
  hasBindings
}: {
  certificateId?: string;
  installed: TStoreImportedCopy[];
  records: Array<{ certificateId?: string | null; externalIdentifier?: string | null }>;
  hasBindings: boolean;
}) => {
  const previous = certificateId
    ? records.find((record) => record.certificateId === certificateId)?.externalIdentifier
    : undefined;
  return new Set(
    [
      ...installed
        .filter((entry) => hasBindings || (certificateId && entry.certificateId === certificateId))
        .map((entry) => entry.thumbprint),
      ...(previous ? [previous] : [])
    ].map((thumbprint) => thumbprint.toUpperCase())
  );
};

// Which recorded store copies a run deletes or keeps. Nothing is deleted unless the user removed the certificate from
// the sync or the sync may remove certificates, renewals included. Then a copy of a certificate the sync now holds
// elsewhere is deleted, a copy of a certificate still in the sync (skipped this run, or linked and active but not in
// this run's map) is kept, and any other is deleted.
export const planInstalledCleanup = ({
  installed,
  current,
  mapCertificateIds,
  linkedActiveCertificateIds,
  canRemoveCertificates
}: {
  installed: TStoreImportedCopy[];
  current: TStoreImportedCopy[];
  mapCertificateIds: Set<string>;
  linkedActiveCertificateIds: Set<string>;
  canRemoveCertificates: boolean;
}) => {
  const currentKeys = new Set(current.map(refKey));
  const currentCertificateIds = new Set(current.map((entry) => entry.certificateId).filter(Boolean));
  const retire: TStoreImportedCopy[] = [];
  const keep: TStoreImportedCopy[] = [];
  uniqueInstalled(installed).forEach((entry) => {
    if (currentKeys.has(refKey(entry))) return;
    const id = entry.certificateId;
    const held = Boolean(
      id && !currentCertificateIds.has(id) && (mapCertificateIds.has(id) || linkedActiveCertificateIds.has(id))
    );
    if (held || !canRemoveCertificates) keep.push(entry);
    else retire.push(entry);
  });
  return { retire, keep };
};

const computerName = (server: string) => server.slice(server.lastIndexOf("|") + 1) || server;

// The record to save when the stored one changed since this run read it: another run of the sync overlapped this one.
// Whatever that run added is kept, so nothing it put on the server goes unrecorded. Records of two different servers
// aren't merged.
export const mergeOverlappingRecord = ({
  read,
  stored,
  next,
  clearPendingBy
}: {
  read: TWindowsCertificateStoreDestinationState;
  stored: TWindowsCertificateStoreDestinationState;
  next: TWindowsCertificateStoreDestinationState;
  clearPendingBy?: string;
}): TWindowsCertificateStoreDestinationState => {
  if (stored.server && next.server && stored.server !== next.server) return next;
  const storedByKey = new Map(stored.imported.map((entry) => [refKey(entry), entry]));
  const resolvedNext = next.imported.map((entry) =>
    entry.pendingBy && storedByKey.has(refKey(entry)) ? storedByKey.get(refKey(entry))! : entry
  );
  const known = new Set([...(read.server === stored.server ? read.imported : []), ...resolvedNext].map(refKey));
  const preserved = stored.imported.filter(
    (entry) => !known.has(refKey(entry)) && (!clearPendingBy || entry.pendingBy !== clearPendingBy)
  );
  return { ...next, imported: [...resolvedNext, ...preserved] };
};

// An HTTP.sys entry that still serves a copy, whether IIS set it, and the IIS bindings it serves.
type TServingEntry = { entry: string; appId: string; uses?: string[] };

const entryAddress = (entry: string) => entry.replace(new RE2("^(ipport|hostnameport|ccs)="), "") || "an address";
const listOf = (items: string[]) =>
  items.length > 1 ? `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}` : (items[0] ?? "");

const servingClause = (certificate: string, entries: TServingEntry[]) => {
  const named = entries.map(({ entry, appId }) => {
    const setBy =
      appId.toLowerCase() === IIS_APP_ID ? "which IIS set" : `which another program set (application ID ${appId})`;
    return `${entryAddress(entry)}, ${setBy},`;
  });
  const uses = [...new Set(entries.flatMap((entry) => entry.uses ?? []))];
  const plural = entries.length > 1;
  return `the SSL certificate ${plural ? "entries" : "entry"} for ${
    plural ? `${named.slice(0, -1).join(" ")} and ${named[named.length - 1]}` : named[0]
  } still ${plural ? "serve" : "serves"} ${certificate}${
    uses.length ? `, for IIS ${uses.length > 1 ? "bindings" : "binding"} ${listOf(uses)}` : ""
  }`;
};

export const stillBoundMessage = (thumbprint: string, entries: TServingEntry[]) =>
  `Certificate ${thumbprint} was left in the store because ${servingClause("it", entries)}. The sync tries again on every run and deletes it once nothing serves it.`;

const heldElsewhereMessage = (thumbprint: string) =>
  `Certificate ${thumbprint} was left in the store because another Windows Server Certificate Store sync on this server links or records it. The sync tries again on every run and deletes it once no other sync uses it.`;

// The removal script's still-served copies, one message per copy naming every entry that serves it.
const stillServedMessages = (
  stillBound: { index: number; entry: string; appId: string; uses?: string[] }[],
  retire: TStoreImportedCopy[],
  describe: (thumbprint: string, entries: TServingEntry[]) => string = stillBoundMessage
) => {
  const byIndex = new Map<number, TServingEntry[]>();
  stillBound.forEach(({ index, entry, appId, uses }) => {
    if (retire[index]) byIndex.set(index, [...(byIndex.get(index) ?? []), { entry, appId, uses }]);
  });
  return [...byIndex.entries()].map(([index, entries]) => ({
    name: retire[index].thumbprint,
    error: describe(retire[index].thumbprint, entries)
  }));
};

export const serverChangedMessage = (previous: string, next: string) => {
  const [was, now] = [computerName(previous), computerName(next)];
  return `The sync now reaches server ${now}, not ${was}, where it last synced. It left everything it set on ${was} in place and started a new record on ${now}. Remove what it left on ${was} yourself if it is no longer needed.`;
};

// A script that exited with an error, with the result it wrote before it stopped, if any.
class StoreScriptError extends PkiSyncError {
  public report?: TStoreSyncResult;

  constructor(message: string, report?: TStoreSyncResult) {
    super({ message });
    this.report = report;
  }
}

const firstLine = (text: string) =>
  text
    .split("\n")
    .map((line) => line.trim())
    .find(Boolean);

const assertScriptFitsRunCommand = (script: string) => {
  if (script.length > WINDOWS_RUN_COMMAND_MAX_CHARS) {
    throw new PkiSyncError({
      shouldRetry: false,
      message: `The script for the server is too long to send through the Gateway (${script.length} of ${WINDOWS_RUN_COMMAND_MAX_CHARS} characters). It holds the certificate, its intermediate CA certificates, the sync's IIS bindings and its key access accounts. Remove bindings or accounts from the sync's settings.`
    });
  }
};

// Held to the room the settings check leaves, so that settings it accepted fit with this certificate.
const assertCertificateFitsReservedChars = (input: TStoreInstallInput) => {
  const chars =
    buildStoreInstallScript(input).length -
    buildStoreInstallScript({ ...input, pfx: { key: "", data: "", mac: "" }, chain: [] }).length;
  if (chars <= WINDOWS_STORE_RESERVED_CERTIFICATE_CHARS) return;
  const count = input.chain.length;
  const subject =
    count === 0
      ? "The certificate is too long to send through the Gateway: it takes"
      : `The certificate and its ${count} intermediate CA certificate${count === 1 ? "" : "s"} are too long to send through the Gateway: they take`;
  throw new PkiSyncError({
    shouldRetry: false,
    message: `${subject} ${chars} characters of the command to the server, and the sync leaves room for ${WINDOWS_STORE_RESERVED_CERTIFICATE_CHARS}. Use a certificate with a smaller key, fewer subject alternative names or fewer intermediate CA certificates.`
  });
};

// Unlinking the certificate a sync's IIS bindings serve, with none to replace it, would have every later run try to
// delete a certificate the bindings still use, and fail. That holds with Remove certificates off too, because the copy
// stays recorded and turning it on later starts the deletes.
export const assertWindowsCertificateStoreUnlinkKeepsBindingCertificate = async ({
  pkiSync,
  remainingCertificateIds,
  unlinkedAtDestinationCount,
  certificateKeyDeps
}: {
  pkiSync: { syncOptions: unknown };
  remainingCertificateIds: string[];
  unlinkedAtDestinationCount: number;
  removalOptions?: TPkiSyncRemovalOptions;
  certificateKeyDeps: TPkiSyncCertificateKeyDeps;
}) => {
  const options = (pkiSync.syncOptions ?? {}) as Partial<TWindowsCertificateStorePkiSyncOptions>;
  if (!options.iisBindings?.length || unlinkedAtDestinationCount === 0) return;
  // A remaining certificate the sync can't import never replaces the one on the bindings.
  if ((await findImportableWindowsStoreCertificateIds(remainingCertificateIds, certificateKeyDeps)).length > 0) return;

  throw new BadRequestError({
    message:
      "This change unlinks the certificate the sync's IIS bindings serve and leaves no active, unrenewed RSA certificate whose private key Infisical can read to put in its place, so the bindings would keep serving it and every sync with Remove certificates on would fail to delete it. Select another certificate for the sync."
  });
};

const runStoreScript = async <T = TStoreSyncResult>(
  script: string,
  target: TWinRMSyncTarget,
  gatewayDeps: TGatewayDeps,
  parse: (stdout: string) => T | undefined = parseStoreSyncResult as (stdout: string) => T | undefined
): Promise<T> => {
  assertScriptFitsRunCommand(script);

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

  if (result.exitCode !== 0) {
    throw new StoreScriptError(
      firstLine(result.stderr) ?? `The script exited with code ${result.exitCode} and gave no reason.`,
      parseStoreSyncResult(result.stdout)
    );
  }

  const parsed = parse(result.stdout);
  if (!parsed) {
    throw new PkiSyncError({ message: "The server finished the sync but did not report what it changed." });
  }
  return parsed;
};

// A removal in as many commands as planStoreRemoveCommands splits it into, one after another, with their results merged
// into indexes of the whole removal. A command that fails stops the rest: the results of the ones before it come back
// with the failure, and a failure of the first is thrown.
const runStoreRemoval = async (
  input: TStoreRemoveInput,
  target: TWinRMSyncTarget,
  gatewayDeps: TGatewayDeps
): Promise<{ result: TStoreSyncResult; failure?: unknown }> => {
  const merged: TStoreSyncResult = { deleted: [], stillBound: [], undeletable: [] };
  const commands = planStoreRemoveCommands(input);
  for (let position = 0; position < commands.length; position += 1) {
    const command = commands[position];
    let result: TStoreSyncResult;
    try {
      // eslint-disable-next-line no-await-in-loop
      result = await runStoreScript(command.script, target, gatewayDeps);
    } catch (failure) {
      if (position === 0) throw failure;
      return { result: merged, failure };
    }
    const retireIndex = (index: number) => command.retire[index];
    merged.server ??= result.server;
    merged.deleted.push(...result.deleted.map(retireIndex).filter((index) => index !== undefined));
    result.stillBound.forEach((item) => {
      if (retireIndex(item.index) !== undefined) merged.stillBound.push({ ...item, index: retireIndex(item.index) });
    });
    result.undeletable.forEach((item) => {
      if (retireIndex(item.index) !== undefined) merged.undeletable.push({ ...item, index: retireIndex(item.index) });
    });
    // On a server other than the one the record describes, a command changes nothing, so the rest aren't sent.
    if (input.server && result.server && result.server !== input.server) break;
  }
  return { result: merged };
};

const buildStoreHostCommandPlan = (
  kind: HostCommandKind,
  command: string | null | undefined,
  certificates: Array<{ commonName?: string; thumbprint?: string }>
) => {
  if (!command) return undefined;
  return {
    command,
    context: buildHostCommandContext({
      kind,
      command,
      destinationDirectory: "",
      certificates: certificates.map(({ commonName, thumbprint }) => ({ paths: [], commonName, thumbprint })),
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
    certificates.map((certificate) => ({
      commonName: certificate.commonName ?? undefined,
      thumbprint: findCertificateThumbprint(certificate.cert)
    }))
  );
  if (!plan) return undefined;

  const target = await resolveTarget().catch((err: unknown) => err as Error);
  return runHealthCheckCommand({
    syncId: pkiSync.id,
    execute: async () => {
      if (target instanceof Error) throw target;
      return executeWinRMHostCommand(HostCommandKind.HealthCheck, plan, target, gatewayDeps);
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

export const testWindowsCertificateStoreReachability = (pkiSync: TPkiSyncWithCredentials, gatewayDeps: TGatewayDeps) =>
  testWinRMReachability(pkiSync, gatewayDeps, (target) => target.credentials.host);

export const windowsCertificateStorePkiSyncFactory = ({
  certificateSyncDAL,
  certificateDAL,
  pkiSyncDAL,
  gatewayConnectionService,
  gatewayRoutingService,
  gatewayReadService,
  keyStore,
  kmsDataKeyService,
  certificateSecretDAL,
  kmsKeyService
}: TWindowsCertificateStorePkiSyncFactoryDeps) => {
  const gatewayDeps = { gatewayConnectionService, gatewayRoutingService, gatewayReadService, keyStore };

  // The record and the sync's certificate links are read from the primary: the previous run, or a renewal, wrote
  // them moments ago, and a replica that lags would hand this run a state without them.
  const loadDestinationState = async (pkiSync: TPkiSyncWithCredentials) => {
    const [syncRow, records] = await Promise.all([
      pkiSyncDAL.findById(pkiSync.id, pkiSyncDAL.primaryNode()),
      certificateSyncDAL.findByPkiSyncId(pkiSync.id, certificateSyncDAL.primaryNode())
    ]);
    const state = readDestinationState(syncRow?.destinationState);
    if (!state) throw new PkiSyncError({ shouldRetry: false, message: UNREADABLE_RECORD_MESSAGE });
    return { state, records };
  };

  // The record is written over what is stored, so a run of the same sync that overlapped this one (its lock lapsed)
  // and saved first would otherwise lose what only it put on the server: a copy it imported would stay there
  // unrecorded, never deleted. read is the record as this run last read or wrote it.
  const saveDestinationState = (
    pkiSync: TPkiSyncWithCredentials,
    state: TWindowsCertificateStoreDestinationState,
    read: TWindowsCertificateStoreDestinationState,
    clearPendingBy?: string
  ) =>
    pkiSyncDAL.updateDestinationState(pkiSync.id, (raw) => {
      const stored = readDestinationState(raw);
      if (!stored) throw new PkiSyncError({ shouldRetry: false, message: UNREADABLE_RECORD_MESSAGE });
      const next = mergeOverlappingRecord({ read, stored, next: state, clearPendingBy });
      return { ...stored, ...next, imported: uniqueInstalled(next.imported) };
    });

  // The server a sync reaches, as the gateway or gateway pool it goes through and the host name: a WinRM connection
  // names the host, and a sync on an LDAP connection names it itself. Two syncs are on one server only when both parts
  // match, so a server reached under two names or by two routes looks like two servers. Another connection's
  // credentials are still encrypted; one that can't be read is treated as another server.
  const serverOf = async (
    sync: {
      id: string;
      connectionId?: string | null;
      destinationConfig: unknown;
      connection: {
        app: string;
        orgId: string;
        projectId?: string | null;
        gatewayId?: string | null;
        gatewayPoolId?: string | null;
        encryptedCredentials?: unknown;
      };
    },
    self: TPkiSyncWithCredentials,
    // Hosts of the connections already decrypted in this check, so each connection is decrypted once.
    decryptedHosts: Map<string, Promise<string | undefined>>
  ): Promise<string | undefined> => {
    const { connection } = sync;
    let host: string | undefined;
    if (connection.app === AppConnection.LDAP) {
      host = (sync.destinationConfig as Partial<TWindowsCertificateStorePkiSyncConfig>)?.host;
    } else if (connection.app === AppConnection.WinRM && sync.connectionId === self.connectionId) {
      host = String(self.connection.credentials.host ?? "");
    } else if (connection.app === AppConnection.WinRM && Buffer.isBuffer(connection.encryptedCredentials)) {
      const { encryptedCredentials } = connection;
      const cacheKey = sync.connectionId ?? `sync:${sync.id}`;
      if (!decryptedHosts.has(cacheKey)) {
        decryptedHosts.set(
          cacheKey,
          decryptAppConnectionCredentials({
            orgId: connection.orgId,
            encryptedCredentials,
            kmsDataKeyService,
            projectId: connection.projectId
          }).then(
            (credentials) => (credentials as { host?: string }).host,
            (error: unknown) => {
              logger.warn(
                error,
                `Could not read the connection of Windows Server Certificate Store sync [syncId=${sync.id}] [connectionId=${cacheKey}]`
              );
              return undefined;
            }
          )
        );
      }
      host = await decryptedHosts.get(cacheKey);
    }
    if (!host) return undefined;
    // A sync on this sync's own connection takes the route this run connects through.
    const route = sync.connectionId === self.connectionId ? self.connection : connection;
    return `${route.gatewayPoolId ?? route.gatewayId ?? ""}|${host.toLowerCase()}`;
  };

  // The copies among these that another Windows Server Certificate Store sync in the organization, on the same server, links or
  // records, which this sync must never delete. Servers are compared by the identity both records hold, or else by
  // gateway and host name, and a sync whose server can't be told counts as on the same server.
  const findCopiesHeldElsewhere = async (
    pkiSync: TPkiSyncWithCredentials,
    copies: TStoreImportedCopy[],
    ownServer: string | undefined
  ) => {
    const held = new Set<string>();
    if (copies.length === 0) return held;
    const holders = await pkiSyncDAL.findWindowsCertificateStoreSyncsHoldingCertificates(
      {
        orgId: pkiSync.connection.orgId,
        excludePkiSyncId: pkiSync.id,
        certificateIds: [
          ...new Set(copies.map((copy) => copy.certificateId).filter((id): id is string => Boolean(id)))
        ],
        thumbprints: [...new Set(copies.map((copy) => copy.thumbprint.toUpperCase()))]
      },
      pkiSyncDAL.primaryNode()
    );
    const decryptedHosts = new Map<string, Promise<string | undefined>>();
    let ownRoute: Promise<string | undefined> | undefined;
    for (const holder of holders) {
      // A record that can't be read counts as naming every copy.
      const record = readDestinationState(holder.destinationState);
      let sameServer: boolean;
      if (ownServer && record?.server) {
        sameServer = ownServer === record.server;
      } else {
        ownRoute ??= serverOf(pkiSync, pkiSync, decryptedHosts);
        const [mine, theirs] = await Promise.all([ownRoute, serverOf(holder, pkiSync, decryptedHosts)]);
        sameServer = !mine || !theirs || mine === theirs;
      }
      if (sameServer) {
        const holderStore =
          (holder.destinationConfig as Partial<TWindowsCertificateStorePkiSyncConfig>)?.store ??
          WindowsCertificateStoreName.My;
        const recorded = new Set((record ? record.imported : copies).map(refKey));
        copies.forEach((copy) => {
          const thumbprint = copy.thumbprint.toUpperCase();
          const linked =
            holderStore === copy.store &&
            holder.links.some(
              (link) =>
                (copy.certificateId && link.certificateId === copy.certificateId) ||
                link.externalIdentifier?.toUpperCase() === thumbprint
            );
          if (linked || recorded.has(refKey(copy))) held.add(refKey(copy));
        });
      }
    }
    return held;
  };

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

    // The sync replaces a certificate it didn't install on its bindings, so two syncs on one HTTP.sys entry would
    // replace each other's certificate on every run. Syncs in this organization on another connection to the same server
    // count too, so the server is compared, not the connection. The other sync may be in an application the caller can't see, so the
    // message doesn't name it. Two names for one server (an IP address and a hostname) still look like two servers.
    if (bindings.length > 0) {
      // Only a sync that lists one of these SSL entries can clash, so only its server is looked up.
      const ownKeys = new Set(bindings.map(sslEntryKeyOf));
      const candidates = (
        await pkiSyncDAL.findByDestinationAndOrgId(PkiSync.WindowsCertificateStore, pkiSync.connection.orgId)
      ).filter(
        (other) =>
          other.id !== pkiSync.id &&
          ((other.syncOptions as Partial<TWindowsCertificateStorePkiSyncOptions>)?.iisBindings ?? []).some((binding) =>
            ownKeys.has(sslEntryKeyOf(binding))
          )
      );
      const decryptedHosts = new Map<string, Promise<string | undefined>>();
      const server = candidates.length > 0 ? await serverOf(pkiSync, pkiSync, decryptedHosts) : undefined;
      const candidateServers = server
        ? await Promise.all(candidates.map((candidate) => serverOf(candidate, pkiSync, decryptedHosts)))
        : [];
      const others = server ? candidates.filter((_, index) => candidateServers[index] === server) : [];
      for (const other of others) {
        const otherKeys = new Set(
          ((other.syncOptions as Partial<TWindowsCertificateStorePkiSyncOptions>)?.iisBindings ?? []).map(sslEntryKeyOf)
        );
        const shared = bindings.find((binding) => otherKeys.has(sslEntryKeyOf(binding)));
        if (shared) {
          throw new PkiSyncError({
            shouldRetry: false,
            message: `Binding ${bindingLabel(shared)} uses the same SSL certificate entry as a binding of another sync on this server, so the two syncs would keep replacing each other's certificate. Take the binding out of one of them.`
          });
        }
      }
    }

    const target = await buildWinRMTarget(pkiSync, gatewayDeps);
    const gatewayLabel = await resolveGatewayLabel(gatewayReadService, target.gatewayId);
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
        `Windows Server Certificate Store PKI sync [syncId=${pkiSync.id}]: health check failed, installed nothing (${buildHealthCheckCommandFailureMessage(healthCheck)})`
      );
      return buildHealthCheckFailureSyncResult(certificateMap, healthCheck);
    }

    const failedUploads: Array<{ name: string; error: string }> = [];
    // A certificate refused before the server is reached (no readable key, not RSA) is refused again on every run until
    // its key can be read or it is replaced, so it holds back only the copies it would replace. Any other failure may
    // clear on the next run and holds back every delete.
    let retryableFailures = 0;
    const keptThumbprints = new Set<string>();
    const failedRemovals: Array<{ name: string; error: string }> = [];
    const skippedCertificates: Array<{ name: string; reason: string }> = [];
    const installedForCommands: Array<{ commonName?: string; thumbprint?: string }> = [];
    let uploaded = 0;
    let removed = 0;

    const mapCertificateIds = new Set(
      entries.map(([, data]) => data.certificateId).filter((id): id is string => typeof id === "string")
    );
    const { state, records } = await loadDestinationState(pkiSync);
    const runId = crypto.randomBytes(8).toString("hex");
    let lastSavedState = state;
    const keepCopiesReplacedBy = (certificateId: unknown) =>
      keptForFailedInstall({
        certificateId: typeof certificateId === "string" ? certificateId : undefined,
        installed: state.imported,
        records,
        hasBindings: bindings.length > 0
      }).forEach((thumbprint) => keptThumbprints.add(thumbprint));
    type TCopy = { entry: TStoreImportedCopy; imported?: boolean; presentBefore?: boolean };
    const installedCopies: TCopy[] = [];
    // Copies a failed install may have imported before it failed. Recorded so a later cleanup can find them.
    const attemptedCopies: TCopy[] = [];
    // The server the scripts report running on. A server other than the one the record describes starts a new record.
    let reportedServer: string | undefined;
    const noteServer = (result: { server?: string } | undefined) => {
      if (!reportedServer && result?.server) reportedServer = result.server;
    };
    const emptyRecord: TWindowsCertificateStoreDestinationState = { imported: [] };
    // A server older than the sync supports. Its key command changes nothing there, and the run stops at the first
    // certificate.
    let versionRefusal: PkiSyncError | undefined;

    for (const [name, data] of entries) {
      if (!data.cert) {
        keepCopiesReplacedBy(data.certificateId);
        skippedCertificates.push({ name, reason: "Missing certificate data" });
        // eslint-disable-next-line no-continue
        continue;
      }
      const refusal = windowsStoreImportRefusal(data.privateKey);
      if (refusal !== undefined || !data.privateKey) {
        keepCopiesReplacedBy(data.certificateId);
        failedUploads.push({ name, error: refusal ?? NO_PRIVATE_KEY_MESSAGE });
        // eslint-disable-next-line no-continue
        continue;
      }

      const pfxPassword = createWindowsStorePfxPassword();
      const keyName = windowsStoreKeyName(pkiSync.id);
      const certificateId = typeof data.certificateId === "string" ? data.certificateId : undefined;
      let thumbprint: string | undefined;
      let installSent = false;
      let presentBefore: boolean | undefined;
      try {
        thumbprint = getThumbprint(data.cert);
        const pfxParams = {
          certificate: data.cert,
          certificateChain: "",
          privateKey: data.privateKey,
          password: pfxPassword.text,
          // The install script names the copy itself. In the .pfx, a 200-character name would take about 1,070
          // characters of the script.
          alias: ""
        };
        // A .pfx whose key is encrypted with 3DES is never longer than one encrypted with AES, so the size is checked
        // with this one before the server is reached.
        let pfx = await generatePkcs12FromCertificate(pfxParams);

        const installInput: TStoreInstallInput = {
          pfx: sealedPfxPlaceholder(pfx.length),
          keyName,
          thumbprint,
          store,
          friendlyName: name,
          allowExport: options.allowPrivateKeyExport ?? false,
          accounts,
          bindings,
          chain: intermediateCertificates(data.fullCertificateChain ?? data.certificateChain, thumbprint)
        };
        // Checked before the server is reached, so a refused install leaves no key on it.
        assertCertificateFitsReservedChars(installInput);
        assertScriptFitsRunCommand(buildStoreInstallScript(installInput));
        const serverKey = await runStoreScript(
          buildStoreKeyScript({ keyName, thumbprint, store }),
          target,
          gatewayDeps,
          parseStoreKeyResult
        );
        noteServer(serverKey);
        presentBefore = serverKey.present;
        if (serverKey.build < WINDOWS_STORE_MIN_BUILD) {
          versionRefusal = new PkiSyncError({
            shouldRetry: false,
            message: `The Windows Server Certificate Store sync needs Windows Server 2016 or later. ${target.credentials.host} runs Windows build ${serverKey.build}, so nothing was installed.`
          });
          throw versionRefusal;
        }
        if (!serverKey.publicKey) {
          throw new PkiSyncError({
            message: "The server did not return a key to seal the certificate file for. Sync again."
          });
        }
        if (serverKey.build < WINDOWS_STORE_AES_PFX_MIN_BUILD) {
          pfx = await generatePkcs12FromCertificate({ ...pfxParams, keyEncryption: Pkcs12KeyEncryption.TripleDes });
        }
        installInput.pfx = sealPfxForWindowsStore({
          publicKey: serverKey.publicKey,
          pfx,
          password: pfxPassword.bytes
        });
        if (presentBefore === false) {
          const nextServer = reportedServer ?? lastSavedState.server;
          const baseImported =
            lastSavedState.server && nextServer && lastSavedState.server !== nextServer ? [] : lastSavedState.imported;
          const planned: TWindowsCertificateStoreDestinationState = {
            server: nextServer,
            imported: uniqueInstalled([{ thumbprint, store, certificateId, pendingBy: runId }, ...baseImported])
          };
          await saveDestinationState(pkiSync, planned, lastSavedState);
          lastSavedState = planned;
        }
        installSent = true;
        const result = await runStoreScript(buildStoreInstallScript(installInput), target, gatewayDeps);
        installedCopies.push({ entry: { thumbprint, store, certificateId }, imported: result.imported, presentBefore });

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
        installedForCommands.push({ commonName: data.commonName ?? undefined, thumbprint });
        uploaded += 1;
      } catch (err) {
        if (err === versionRefusal) throw err;
        const report = err instanceof StoreScriptError ? err.report : undefined;
        if (thumbprint && installSent)
          attemptedCopies.push({
            entry: { thumbprint, store, certificateId },
            imported: report?.imported,
            presentBefore
          });
        retryableFailures += 1;
        failedUploads.push({ name, error: describeFailure(err) });
      }
    }

    // Run before any old copy is deleted, so a service that reads a certificate from the store by thumbprint (Remote
    // Desktop, SQL Server) is pointed at the new copy first. When it fails, nothing is deleted on this run.
    let postSyncCommand: TPostSyncCommandResult | undefined;
    let postSyncPlanError: Error | undefined;
    if (uploaded > 0) {
      try {
        const postSyncPlan = buildStoreHostCommandPlan(
          HostCommandKind.PostSync,
          options.postSyncCommand,
          installedForCommands
        );
        if (postSyncPlan) {
          postSyncCommand = await runPostSyncCommand({
            syncId: pkiSync.id,
            execute: () => executeWinRMHostCommand(HostCommandKind.PostSync, postSyncPlan, target, gatewayDeps)
          });
        }
      } catch (err) {
        postSyncPlanError = err instanceof Error ? err : new PkiSyncError({ message: String(err) });
      }
    }
    const holdDeletes = Boolean(postSyncPlanError) || postSyncCommand?.status === PkiSyncStatus.Failed;

    // On a server other than the one the record describes, nothing the record names is this sync's, so the record
    // starts again from this run's work and the old server is left as it was.
    const isOtherServer = () => Boolean(state.server && reportedServer && reportedServer !== state.server);
    let prior = isOtherServer() ? emptyRecord : state;
    const current = installedCopies.map(({ entry }) => entry);
    let nextInstalled: TStoreImportedCopy[] = [];
    // A copy is recorded as the sync's only when the key command saw the store without it and the install didn't
    // report that it imported nothing, or when the record already names it. A failed install whose report was lost
    // counts: the Gateway drops a command at its timeout, long after the import. A copy the store already held is not
    // the sync's, so it is never recorded and never deleted.
    const composeRecord = () => {
      const recordedKeys = new Set(prior.imported.map(refKey));
      const own = [...installedCopies, ...attemptedCopies]
        .filter(
          ({ entry, imported, presentBefore }) =>
            recordedKeys.has(refKey(entry)) || (presentBefore === false && imported !== false)
        )
        .map(({ entry }) => entry);
      nextInstalled = [...own, ...prior.imported];
    };
    composeRecord();

    // A copy is deleted only on the server the record describes, after every certificate that can install did and the
    // post-sync command succeeded, so nothing is deleted while a binding or a service could still need it.
    if (prior === state && retryableFailures === 0 && !holdDeletes) {
      const linkedIds = new Set(records.map((record) => record.certificateId));
      const candidateIds = [
        ...new Set(
          [...state.imported.map((entry) => entry.certificateId), ...linkedIds].filter((id): id is string =>
            Boolean(id)
          )
        )
      ].filter((id) => !mapCertificateIds.has(id));
      const activeIds = new Set(
        (await certificateDAL.findActiveCertificatesByIds(candidateIds, certificateDAL.primaryNode())).map(
          (certificate) => certificate.id
        )
      );
      const linkedActiveCertificateIds = new Set([...activeIds].filter((id) => linkedIds.has(id)));
      linkedActiveCertificateIds.forEach((id) => keepCopiesReplacedBy(id));
      const planned = planInstalledCleanup({
        installed: state.imported,
        current,
        mapCertificateIds,
        linkedActiveCertificateIds,
        canRemoveCertificates: Boolean(options.canRemoveCertificates)
      });
      const candidates = planned.retire.filter((entry) => !keptThumbprints.has(entry.thumbprint.toUpperCase()));
      const heldElsewhere = await findCopiesHeldElsewhere(pkiSync, candidates, reportedServer ?? state.server);
      const retire = candidates.filter((entry) => !heldElsewhere.has(refKey(entry)));
      candidates
        .filter((entry) => heldElsewhere.has(refKey(entry)))
        .forEach((entry) =>
          failedRemovals.push({ name: entry.thumbprint, error: heldElsewhereMessage(entry.thumbprint) })
        );
      let gone: TStoreImportedCopy[] = [];

      if (retire.length > 0) {
        try {
          const { result, failure } = await runStoreRemoval({ retire, server: state.server }, target, gatewayDeps);
          noteServer(result);
          if (isOtherServer()) {
            prior = emptyRecord;
            composeRecord();
          } else {
            gone = result.deleted.map((index) => retire[index]).filter(Boolean);
            const deletedKeys = new Set(gone.map(refKey));
            nextInstalled = nextInstalled.filter((entry) => !deletedKeys.has(refKey(entry)));
            failedRemovals.push(...stillServedMessages(result.stillBound, retire));
            result.undeletable.forEach(({ index, reason }) => {
              const entry = retire[index];
              if (entry) failedRemovals.push({ name: entry.thumbprint, error: undeletableMessage(entry, reason) });
            });
          }
          if (failure)
            failedRemovals.push({ name: `${retire.length} certificate(s)`, error: describeFailure(failure) });
        } catch (err) {
          failedRemovals.push({ name: `${retire.length} certificate(s)`, error: describeFailure(err) });
        }
      }

      if (gone.length > 0) {
        const currentIds = new Set(current.map((entry) => entry.certificateId));
        const doneIds = [
          ...new Set(
            gone.map((entry) => entry.certificateId).filter((id): id is string => Boolean(id) && !currentIds.has(id))
          )
        ].filter((id) => !nextInstalled.some((entry) => entry.certificateId === id));
        if (doneIds.length > 0) await certificateSyncDAL.removeCertificates(pkiSync.id, doneIds);
        removed = doneIds.length;
      }
    }

    await saveDestinationState(
      pkiSync,
      { server: reportedServer ?? state.server, imported: nextInstalled },
      state,
      runId
    );

    if (postSyncPlanError) throw postSyncPlanError;

    const hadRecord = state.imported.length > 0;
    const notices = [
      ...(prior !== state && hadRecord && state.server && reportedServer
        ? [serverChangedMessage(state.server, reportedServer)]
        : []),
      ...(failedRemovals.length > 0
        ? [`The sync could not finish cleaning up the server. ${failedRemovals.map(({ error }) => error).join(" ")}`]
        : [])
    ];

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
      partialFailureMessage: notices.length > 0 ? notices.join(" ") : undefined
    };
  };

  // Deletes every copy the sync imported of the named certificates and unlinks them. The server is read first, and while
  // an SSL entry other than the listed bindings' serves a copy, nothing changes: no run moves that entry, so every later
  // run would fail to delete the copy. A copy a listed binding still serves (the next sync moves it to the replacement),
  // or one Windows refuses to delete, stays recorded, for a sync to delete once Remove certificates is on, and the
  // removal fails with the reason. Its row is unlinked regardless: a linked row would count against the sync's
  // one-certificate limit and block every later sync and settings change.
  const removeCertificates = async (
    pkiSync: TPkiSyncWithCredentials,
    certificateNames: string[],
    deps?: { certificateMap?: TCertificateMap }
  ): Promise<void> => {
    const { state, records } = await loadDestinationState(pkiSync);
    const targetIds = new Set(
      certificateNames
        .map((name) => deps?.certificateMap?.[name]?.certificateId)
        .filter((id): id is string => typeof id === "string")
    );
    const selected = uniqueInstalled(
      state.imported.filter((entry) => entry.certificateId && targetIds.has(entry.certificateId))
    );
    const targetRecords = records.filter((record) => targetIds.has(record.certificateId));
    if (selected.length === 0 && targetRecords.length === 0) return;

    // Checked before anything changes: the sync's bindings would keep serving the certificate, so the delete would
    // fail, and an unlinked certificate the bindings still use leaves every later run failing to clean it up.
    const bindings = ((pkiSync.syncOptions ?? {}) as Partial<TWindowsCertificateStorePkiSyncOptions>).iisBindings ?? [];
    // Only a certificate the next sync would put on the bindings replaces this one: one it selects (active, not
    // renewed) and can import. A renewed, revoked or expired one can still be linked while its copy is in the store.
    const otherLinkedIds = records.map((record) => record.certificateId).filter((id) => !targetIds.has(id));
    if (
      bindings.length > 0 &&
      selected.length > 0 &&
      (
        await findImportableWindowsStoreCertificateIds(otherLinkedIds, {
          certificateDAL,
          certificateSecretDAL,
          kmsDataKeyService,
          kmsKeyService
        })
      ).length === 0
    ) {
      const labels = bindings.slice(0, 3).map(bindingLabel).join(", ");
      throw new PkiSyncError({
        shouldRetry: false,
        message: `The sync's IIS bindings serve this certificate (${labels}${
          bindings.length > 3 ? ` and ${bindings.length - 3} more` : ""
        }), and no other linked certificate is an active, unrenewed RSA certificate whose private key Infisical can read, so nothing was removed. Link the certificate that should replace it and sync, then remove this one. Taking the bindings out of the sync's settings doesn't change them in IIS, so they would keep serving this certificate.`
      });
    }

    // A copy another sync on the same server links or records stays in the store and in the record.
    const heldElsewhere = await findCopiesHeldElsewhere(pkiSync, selected, state.server);
    const retire = selected.filter((entry) => !heldElsewhere.has(refKey(entry)));
    const messages = selected
      .filter((entry) => heldElsewhere.has(refKey(entry)))
      .map((entry) => heldElsewhereMessage(entry.thumbprint));

    const target = retire.length > 0 ? await buildWinRMTarget(pkiSync, gatewayDeps) : undefined;
    if (target) {
      const read = await runStoreRemoval({ retire, server: state.server, check: true }, target, gatewayDeps);
      if (read.failure) {
        throw read.failure instanceof Error ? read.failure : new PkiSyncError({ message: String(read.failure) });
      }
      const listedEntries = new Set(bindings.map(sslEntryKeyOf));
      const outside = read.result.stillBound.filter(({ entry }) => !listedEntries.has(entry.toLowerCase()));
      if (outside.length > 0) {
        const inUse = stillServedMessages(outside, retire, (thumbprint, entries) =>
          servingClause(`certificate ${thumbprint}`, entries)
        );
        throw new PkiSyncError({
          shouldRetry: false,
          message: `Nothing was removed or unlinked, because ${inUse.map(({ error }) => error).join(", and ")}. The sync changes only the SSL certificate entries of the IIS bindings in its settings, so it could never delete the certificate. Point ${
            new Set(outside.map(({ entry }) => entry)).size > 1 ? "those entries" : "that entry"
          } at another certificate on the server, then try again.`
        });
      }
    }

    // The rows are unlinked before anything is deleted, so a removal that fails part way leaves the copies recorded for
    // a sync with Remove certificates on to delete.
    if (targetRecords.length > 0) {
      await certificateSyncDAL.removeCertificates(
        pkiSync.id,
        targetRecords.map((record) => record.certificateId)
      );
    }

    let undeletable: { entry: TStoreImportedCopy; reason: string }[] = [];
    if (target) {
      const { result, failure } = await runStoreRemoval({ retire, server: state.server }, target, gatewayDeps);
      if (failure) messages.push(failure instanceof Error ? failure.message : String(failure));
      if (state.server && result.server && result.server !== state.server) {
        throw new PkiSyncError({
          shouldRetry: false,
          message: `The sync now reaches server ${computerName(result.server)}, not ${computerName(
            state.server
          )}, where it last synced, so nothing was deleted. The next sync starts a new record on ${computerName(
            result.server
          )}.`
        });
      }
      stillServedMessages(result.stillBound, retire).forEach(({ error }) => messages.push(error));
      undeletable = result.undeletable
        .map(({ index, reason }) => ({ entry: retire[index], reason }))
        .filter(({ entry }) => Boolean(entry));
      const deletedKeys = new Set(
        result.deleted
          .map((index) => retire[index])
          .filter(Boolean)
          .map(refKey)
      );
      await saveDestinationState(
        pkiSync,
        { ...state, imported: state.imported.filter((entry) => !deletedKeys.has(refKey(entry))) },
        state
      );
    }

    undeletable.forEach(({ entry, reason }) => messages.push(undeletableMessage(entry, reason)));
    if (messages.length > 0) throw new PkiSyncError({ shouldRetry: false, message: messages.join(" ") });
  };

  return { syncCertificates, removeCertificates };
};
