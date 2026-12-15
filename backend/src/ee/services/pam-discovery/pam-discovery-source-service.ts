import { ForbiddenError } from "@casl/ability";
import pLimit from "p-limit";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import {
  PamResourcePermissionActions,
  PamResourcePermissionSub,
  TPamPermissionService
} from "@app/domains/pam/pam/ce/module";
import type {
  TGatewayAttachService,
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanLimit, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";
import { TProjectPermissionService } from "@app/domains/platform/projects/ce/module";
import { EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, DatabaseError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { getResourceLimits, NO_RESOURCE_LIMITS, ResourceLimit, resourceLimitsForPlan } from "@app/lib/resource-limits";
import { createSshCert, createSshKeyPair, SshCertKeyAlgorithm, SshCertType } from "@app/lib/ssh";
import { QueueJobs, QueueName, TQueueServiceFactory } from "@app/queue";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import {
  ROTATION_STATUS,
  TPamAccountRotationServiceFactory
} from "../pam-account-rotation/pam-account-rotation-service";
import { TPamAccountDALFactory } from "../pam-account/pam-account-dal";
import { TPamAccountServiceFactory } from "../pam-account/pam-account-service";
import { TPamFolderDALFactory } from "../pam-folder/pam-folder-dal";
import { PamAccountType, PamPostgresAuthMethod, PamProductRole, PamSshAuthMethod } from "../pam/pam-enums";
import { checkAccountAccess, checkFolderPermission, verifyProductMembership } from "../pam/pam-permission";
import { validateGatewayAttachment } from "../pam/pam-validators";
import { TPamAccountDependencyDALFactory } from "./pam-account-dependency-dal";
import { TPamDiscoveredAccountDALFactory } from "./pam-discovered-account-dal";
import {
  PamDiscoveryImportStatus,
  PamDiscoveryRunStatus,
  PamDiscoveryRunTrigger,
  PamDiscoverySchedule,
  PamDiscoveryType
} from "./pam-discovery-enums";
import { PAM_DISCOVERY_FACTORY_MAP } from "./pam-discovery-factory";
import { getCredentialAccountIds } from "./pam-discovery-fns";
import {
  getCredentialAccountType,
  getDiscoveryTypeConfig,
  validateDiscoveryConfiguration
} from "./pam-discovery-schemas";
import { TPamDiscoverySourceDALFactory } from "./pam-discovery-source-dal";
import { TPamDiscoverySourceRunDALFactory } from "./pam-discovery-source-run-dal";
import {
  TCreateDiscoverySourceDTO,
  TDiscoveryMachineError,
  TDeleteDiscoverySourceDTO,
  TGetDiscoverySourceDTO,
  TImportDiscoveredDTO,
  TImportDiscoveredResult,
  TListAccountDependenciesDTO,
  TListDiscoveredDTO,
  TListDiscoverySourcesDTO,
  TListRunsDTO,
  TTriggerScanDTO,
  TUpdateDiscoverySourceDTO
} from "./pam-discovery-types";

type TPamDiscoverySourceServiceFactoryDep = {
  pamDiscoverySourceDAL: TPamDiscoverySourceDALFactory;
  pamDiscoverySourceRunDAL: TPamDiscoverySourceRunDALFactory;
  pamDiscoveredAccountDAL: TPamDiscoveredAccountDALFactory;
  pamAccountDependencyDAL: TPamAccountDependencyDALFactory;
  pamAccountDAL: Pick<TPamAccountDALFactory, "findById" | "findByIdWithDetails" | "countByOrgId">;
  pamFolderDAL: Pick<TPamFolderDALFactory, "findById" | "countAccountsByFolderId">;
  pamAccountService: Pick<TPamAccountServiceFactory, "create">;
  pamAccountRotationService: Pick<
    TPamAccountRotationServiceFactory,
    "setRotationAccount" | "rotateNow" | "getSharedIdentity"
  >;
  projectPermissionService: TProjectPermissionService;
  pamPermissionService: TPamPermissionService;
  orgPermissionService: TOrgPermissionService;
  kmsDataKeyService: TKmsDataKeyService;
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById">;
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  gatewayAttachService: Pick<
    TGatewayAttachService,
    "resolveAttachableGatewayFromPool" | "assertIndividualGatewayAllowed"
  >;
  orgDAL: Pick<TOrgDALFactory, "findById">;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  queueService: Pick<TQueueServiceFactory, "queue" | "start">;
  cronJob: TCronJobFactory;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  licenseService: Pick<TLicenseService, "getPlan">;
};

// hard ceiling on how long a single scan may run
const MAX_SCAN_DURATION_MS = 45 * 60 * 1000;

// bound concurrent discovered-account upserts so a large result set can't exhaust the DB connection pool
const DISCOVERED_UPSERT_CONCURRENCY = 8;

const IMPORT_ROTATION_CONCURRENCY = 5;

export const MAX_ROTATIONS_PER_IMPORT = 50;

const MAX_STORED_MACHINE_ERRORS = 500;
const MAX_MACHINE_ERROR_LENGTH = 1000;

// Cuts by code point: a split surrogate pair is invalid in jsonb and would fail the run.
const truncate = (value: string, max: number) => Array.from(value).slice(0, max).join("");

const boundMachineErrors = (machineErrors: TDiscoveryMachineError[]): TDiscoveryMachineError[] => {
  const kept = machineErrors.slice(0, MAX_STORED_MACHINE_ERRORS).map(({ machine, error }) => ({
    machine: truncate(machine, 255),
    error: truncate(error, MAX_MACHINE_ERROR_LENGTH)
  }));
  const omitted = machineErrors.length - kept.length;
  if (omitted > 0) {
    kept.push({
      machine: `${omitted} more machines`,
      error: `Not shown. A scan keeps the first ${MAX_STORED_MACHINE_ERRORS} machine errors.`
    });
  }
  return kept;
};

export const toResultMessage = (err: unknown, fallback: string, logMessage: string) => {
  if (
    err instanceof BadRequestError ||
    err instanceof NotFoundError ||
    err instanceof ForbiddenRequestError ||
    err instanceof ForbiddenError ||
    err instanceof PermissionDeniedError ||
    err instanceof RuleViolationError ||
    err instanceof EntityNotFoundError
  ) {
    return err.message;
  }
  logger.error(err, logMessage);
  return fallback;
};

const withScanTimeout = async <T>(scan: Promise<T>, controller: AbortController, timeoutMs: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new BadRequestError({
          message: `Scan exceeded the maximum duration of ${Math.round(timeoutMs / 60000)} minutes`
        })
      );
    }, timeoutMs);
  });
  try {
    return await Promise.race([scan, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    // wait for the aborted scan to actually stop before finalizing the run
    await scan.catch(() => {});
  }
};

export type TPamDiscoverySourceServiceFactory = ReturnType<typeof pamDiscoverySourceServiceFactory>;

export const pamDiscoverySourceServiceFactory = (deps: TPamDiscoverySourceServiceFactoryDep) => {
  const {
    pamDiscoverySourceDAL,
    projectDAL,
    pamDiscoverySourceRunDAL,
    pamDiscoveredAccountDAL,
    pamAccountDependencyDAL,
    pamAccountDAL,
    pamFolderDAL,
    pamAccountService,
    pamAccountRotationService,
    projectPermissionService,
    pamPermissionService,
    kmsDataKeyService,
    gatewayConnectionService,
    gatewayRoutingService,
    queueService,
    cronJob,
    auditLogService,
    licenseService
  } = deps;

  const enqueueScan = (sourceId: string, triggeredBy: PamDiscoveryRunTrigger) =>
    queueService.queue(
      QueueName.PamDiscoveryScan,
      QueueJobs.PamDiscoverySourceScan,
      { sourceId, triggeredBy },
      { jobId: `pam-discovery-scan-${sourceId}`, removeOnComplete: true, removeOnFail: true }
    );

  const getProjectCipher = (projectId: string) =>
    kmsDataKeyService.createCipherPairWithDataKey({ type: KmsDataKey.SecretManager, projectId });

  const decryptToObject = (blob: Buffer, decryptor: (i: { cipherTextBlob: Buffer }) => Buffer) =>
    JSON.parse(decryptor({ cipherTextBlob: blob }).toString("utf-8")) as Record<string, unknown>;

  // one cert is minted per scan and reused for every host, so it must outlive the whole run
  const SSH_CERT_TTL = "1h";

  // certificate accounts can't be presented by an ssh client, so sign an ephemeral user cert the gateway will present;
  // password/private-key accounts pass through unchanged
  const buildGatewaySshCredentials = async (
    account: {
      accountType: string;
      encryptedCredentials: Buffer;
      encryptedInternalMetadata?: Buffer | null;
      id: string;
    },
    decryptor: (i: { cipherTextBlob: Buffer }) => Buffer
  ): Promise<Record<string, unknown>> => {
    const credentials = decryptToObject(account.encryptedCredentials, decryptor) as {
      authMethod: string;
      username: string;
      privateKey?: string;
      certificate?: string;
    };

    if (
      account.accountType === PamAccountType.SSH &&
      credentials.authMethod === PamSshAuthMethod.Certificate &&
      account.encryptedInternalMetadata
    ) {
      const metadata = decryptToObject(account.encryptedInternalMetadata, decryptor) as {
        caPrivateKey?: string;
        caKeyAlgorithm?: string;
      };
      if (metadata.caPrivateKey) {
        const keyAlgorithm = (metadata.caKeyAlgorithm as SshCertKeyAlgorithm) || SshCertKeyAlgorithm.ED25519;
        const { publicKey, privateKey } = await createSshKeyPair(keyAlgorithm);
        const { signedPublicKey } = await createSshCert({
          caPrivateKey: metadata.caPrivateKey,
          clientPublicKey: publicKey,
          keyId: `pam-discovery-${account.id}`,
          principals: [credentials.username],
          requestedTtl: SSH_CERT_TTL,
          certType: SshCertType.USER
        });
        credentials.privateKey = privateKey;
        credentials.certificate = signedPublicKey;
      }
    }

    return credentials as Record<string, unknown>;
  };

  const verifyAdmin = async (projectId: string, ctx: TActorContext) => {
    const productPermission = await verifyProductMembership(projectPermissionService, projectId, ctx);
    if (!productPermission.hasRole({ slug: PamProductRole.Admin })) {
      throw new ForbiddenRequestError({ message: "Discovery requires the PAM product Admin role" });
    }
  };

  const resolveCredentialAccount = async (
    projectId: string,
    discoveryType: PamDiscoveryType,
    credentialAccountId: string,
    ctx: TActorContext
  ) => {
    const account = await pamAccountDAL.findByIdWithDetails(credentialAccountId);
    if (!account || account.projectId !== projectId) {
      throw new NotFoundError({ message: `Credential account with ID '${credentialAccountId}' not found` });
    }
    await checkAccountAccess(
      pamPermissionService,
      credentialAccountId,
      account.folderId,
      projectId,
      PamResourcePermissionActions.LaunchSessions,
      ctx
    );
    const expectedType = getCredentialAccountType(discoveryType);
    if (account.accountType !== expectedType) {
      throw new BadRequestError({ message: `Credential account must be of type '${expectedType}'` });
    }

    // discovery transmits a password to every scanned host, so a password account may only be used by an actor
    // allowed to view its secret
    if (
      account.accountType === PamAccountType.SSH ||
      account.accountType === PamAccountType.Postgres ||
      account.accountType === PamAccountType.MsSQL
    ) {
      const { decryptor } = await getProjectCipher(projectId);
      const { authMethod } = decryptToObject(account.encryptedCredentials, decryptor) as { authMethod?: string };

      if (account.accountType === PamAccountType.Postgres && authMethod === PamPostgresAuthMethod.AwsIam) {
        throw new BadRequestError({
          message: `PostgreSQL account '${account.name}' uses AWS IAM authentication, which cannot scan. Its login token is minted for one host, port, and user, so it cannot be reused across the instances a source scans. Select an account that authenticates with a password.`
        });
      }

      if (account.accountType === PamAccountType.MsSQL && authMethod !== "sql-login") {
        throw new BadRequestError({
          message: `SQL Server account '${account.name}' uses Windows authentication, which cannot scan. Select an account that uses SQL Server authentication.`
        });
      }

      const sendsPassword =
        account.accountType === PamAccountType.Postgres
          ? authMethod !== PamPostgresAuthMethod.AwsIam
          : authMethod === PamSshAuthMethod.Password || authMethod === "sql-login";
      if (sendsPassword) {
        await checkAccountAccess(
          pamPermissionService,
          credentialAccountId,
          account.folderId,
          projectId,
          PamResourcePermissionActions.ViewCredentials,
          ctx
        );
      }
    }

    return account;
  };

  const mapDbError = (err: unknown, name?: string): never => {
    if (err instanceof DatabaseError) {
      const code = (err.error as { code?: string })?.code;
      if (code === DatabaseErrorCode.UniqueViolation) {
        throw new BadRequestError({ message: `A discovery source named "${name}" already exists` });
      }
      if (code === DatabaseErrorCode.ForeignKeyViolation) {
        throw new BadRequestError({
          message: "Invalid reference: the specified gateway, pool, or account does not exist"
        });
      }
    }
    throw err;
  };

  const withLastRunStatus = async <T extends { id: string }>(sources: T[]) => {
    if (sources.length === 0) {
      return sources.map((s) => ({
        ...s,
        lastRunStatus: null as PamDiscoveryRunStatus | null,
        lastRunError: null as string | null
      }));
    }
    const runs = await pamDiscoverySourceRunDAL.find(
      { $in: { discoverySourceId: sources.map((s) => s.id) } },
      { sort: [["createdAt", "desc"]] }
    );
    const latestBySource = new Map<string, { status: PamDiscoveryRunStatus; errorMessage?: string | null }>();
    runs.forEach((r) => {
      if (!latestBySource.has(r.discoverySourceId)) {
        latestBySource.set(r.discoverySourceId, {
          status: r.status as PamDiscoveryRunStatus,
          errorMessage: r.errorMessage
        });
      }
    });
    return sources.map((s) => {
      const latest = latestBySource.get(s.id);
      return { ...s, lastRunStatus: latest?.status ?? null, lastRunError: latest?.errorMessage ?? null };
    });
  };

  const list = async ({ projectId, search, actor: ctx }: TListDiscoverySourcesDTO) => {
    await verifyAdmin(projectId, ctx);
    const sources = await pamDiscoverySourceDAL.find(
      { projectId, ...(search ? { $search: { name: search } } : {}) },
      { sort: [["name", "asc"]] }
    );
    return withLastRunStatus(sources);
  };

  const getById = async ({ projectId, sourceId, discoveryType, actor: ctx }: TGetDiscoverySourceDTO) => {
    await verifyAdmin(projectId, ctx);
    const source = await pamDiscoverySourceDAL.findById(sourceId);
    if (!source || source.projectId !== projectId || source.discoveryType !== discoveryType) {
      throw new NotFoundError({ message: `Discovery source with ID '${sourceId}' not found` });
    }
    const [withStatus] = await withLastRunStatus([source]);
    return withStatus;
  };

  const create = async ({
    projectId,
    discoveryType,
    name,
    credentialAccountId,
    gatewayId,
    gatewayPoolId,
    schedule,
    configuration,
    actor: ctx
  }: TCreateDiscoverySourceDTO) => {
    await verifyAdmin(projectId, ctx);
    getDiscoveryTypeConfig(discoveryType);

    const resourceLimits = await getResourceLimits(licenseService, ctx.org.id);
    if (resourceLimits.max(ResourceLimit.PamDiscoverySourcesPerOrg) !== null) {
      resourceLimits.assertWithin({
        limit: ResourceLimit.PamDiscoverySourcesPerOrg,
        used: await pamDiscoverySourceDAL.countInOrgTree(ctx.org.rootOrgId),
        describe: (max) =>
          `Your organization already has the maximum of ${max} PAM discovery sources. Delete discovery sources you no longer use before creating another.`
      });
    }

    if (!gatewayId && !gatewayPoolId) {
      throw new BadRequestError({ message: "A gateway or gateway pool is required" });
    }
    await validateGatewayAttachment(deps, gatewayId, gatewayPoolId, ctx);

    const discoveryConfiguration = validateDiscoveryConfiguration(discoveryType, configuration);
    await Promise.all(
      getCredentialAccountIds(credentialAccountId, discoveryConfiguration).map((id) =>
        resolveCredentialAccount(projectId, discoveryType, id, ctx)
      )
    );

    try {
      return await pamDiscoverySourceDAL.create({
        projectId,
        discoveryType,
        name,
        credentialAccountId,
        gatewayId,
        gatewayPoolId,
        schedule,
        discoveryConfiguration
      });
    } catch (err) {
      return mapDbError(err, name);
    }
  };

  const update = async ({
    projectId,
    sourceId,
    discoveryType,
    name,
    credentialAccountId,
    gatewayId,
    gatewayPoolId,
    schedule,
    configuration,
    actor: ctx
  }: TUpdateDiscoverySourceDTO) => {
    await verifyAdmin(projectId, ctx);
    const source = await pamDiscoverySourceDAL.findById(sourceId);
    if (!source || source.projectId !== projectId || source.discoveryType !== discoveryType) {
      throw new NotFoundError({ message: `Discovery source with ID '${sourceId}' not found` });
    }

    if (gatewayId !== undefined || gatewayPoolId !== undefined) {
      await validateGatewayAttachment(deps, gatewayId, gatewayPoolId, ctx, {
        previousGatewayId: source.gatewayId
      });
    }

    const discoveryConfiguration =
      configuration !== undefined
        ? validateDiscoveryConfiguration(discoveryType, configuration)
        : ((source.discoveryConfiguration as Record<string, unknown>) ?? {});
    if (credentialAccountId !== undefined || configuration !== undefined) {
      await Promise.all(
        getCredentialAccountIds(credentialAccountId ?? source.credentialAccountId, discoveryConfiguration).map((id) =>
          resolveCredentialAccount(projectId, discoveryType, id, ctx)
        )
      );
    }

    const updateData: Record<string, unknown> = {};
    if (name !== undefined) updateData.name = name;
    if (credentialAccountId !== undefined) updateData.credentialAccountId = credentialAccountId;
    if (gatewayId !== undefined) updateData.gatewayId = gatewayId;
    if (gatewayPoolId !== undefined) updateData.gatewayPoolId = gatewayPoolId;
    if (schedule !== undefined) updateData.schedule = schedule;
    if (configuration !== undefined) updateData.discoveryConfiguration = discoveryConfiguration;

    try {
      return await pamDiscoverySourceDAL.updateById(sourceId, updateData);
    } catch (err) {
      return mapDbError(err, name ?? source.name);
    }
  };

  const deleteSource = async ({ projectId, sourceId, discoveryType, actor: ctx }: TDeleteDiscoverySourceDTO) => {
    await verifyAdmin(projectId, ctx);
    const source = await pamDiscoverySourceDAL.findById(sourceId);
    if (!source || source.projectId !== projectId || source.discoveryType !== discoveryType) {
      throw new NotFoundError({ message: `Discovery source with ID '${sourceId}' not found` });
    }
    return pamDiscoverySourceDAL.deleteById(sourceId);
  };

  const runScan = async (sourceId: string, triggeredBy: PamDiscoveryRunTrigger) => {
    const source = await pamDiscoverySourceDAL.findById(sourceId);
    if (!source) return;

    const run = await pamDiscoverySourceRunDAL.create({
      discoverySourceId: sourceId,
      status: PamDiscoveryRunStatus.Running,
      triggeredBy,
      startedAt: new Date()
    });

    try {
      const configuration = (source.discoveryConfiguration as Record<string, unknown>) ?? {};
      const { encryptor, decryptor } = await getProjectCipher(source.projectId);

      const resolvedAccounts = await Promise.all(
        getCredentialAccountIds(source.credentialAccountId, configuration).map((id) =>
          pamAccountDAL.findByIdWithDetails(id)
        )
      );
      const credentialAccounts = await Promise.all(
        resolvedAccounts
          .filter((account): account is NonNullable<typeof account> => Boolean(account))
          .map(async (account) => ({
            accountType: account.accountType as PamAccountType,
            connectionDetails: decryptToObject(account.encryptedConnectionDetails, decryptor),
            credentials: await buildGatewaySshCredentials(account, decryptor)
          }))
      );
      if (!credentialAccounts.length) throw new BadRequestError({ message: "No credential accounts available" });

      const gatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
        gatewayId: source.gatewayId,
        gatewayPoolId: source.gatewayPoolId
      });
      if (!gatewayId) throw new BadRequestError({ message: "No healthy gateway available for this source" });

      const provider = PAM_DISCOVERY_FACTORY_MAP[source.discoveryType as PamDiscoveryType]({
        projectId: source.projectId,
        gatewayId,
        configuration,
        credentialAccounts,
        gatewayConnectionService
      });

      const controller = new AbortController();
      const {
        accounts: scannedAccounts,
        machineErrors,
        dependencies: scannedDependencies,
        scannedDependencyMachines,
        scannedAccountMachines
      } = await withScanTimeout(provider.scan(controller.signal), controller, MAX_SCAN_DURATION_MS);

      // Rows already stored always refresh; only new rows stop at the plan's cap, and the run says what it skipped.
      const project = await projectDAL.findById(source.projectId);
      const resourceLimits = project ? await getResourceLimits(licenseService, project.orgId) : NO_RESOURCE_LIMITS;
      let skippedAccountCount: number | null = null;
      let skippedDependencyCount: number | null = null;
      const accountsCap = resourceLimits.max(ResourceLimit.PamDiscoveredAccountsPerSource);
      let accounts = scannedAccounts;
      if (accountsCap !== null) {
        const stored = new Set(
          (
            await pamDiscoveredAccountDAL.transaction((tx) =>
              pamDiscoveredAccountDAL.findFingerprintLinks(sourceId, tx)
            )
          ).map((a) => a.fingerprint)
        );
        let room = Math.max(accountsCap - stored.size, 0);
        accounts = scannedAccounts.filter((a) => {
          if (stored.has(a.fingerprint)) return true;
          if (room <= 0) return false;
          room -= 1;
          return true;
        });
        skippedAccountCount = scannedAccounts.length - accounts.length;
      }
      const dependenciesCap = resourceLimits.max(ResourceLimit.PamDependenciesPerAccount);
      let dependencies = scannedDependencies;
      if (dependenciesCap !== null && scannedDependencies.length) {
        // Known dependencies always refresh; new ones are added only while the run-as account has room.
        const dependencyKey = (dep: { fingerprint: string; machine: string; type: string; name: string }) =>
          `${dep.fingerprint}\u0000${dep.machine}\u0000${dep.type}\u0000${dep.name}`;
        // Read on the primary: a lagging replica would drop a saved dependency that the prune below then deletes.
        const stored = await pamAccountDependencyDAL.transaction((tx) =>
          pamAccountDependencyDAL.find(
            {
              projectId: source.projectId,
              $in: { fingerprint: [...new Set(scannedDependencies.map((dep) => dep.fingerprint))] }
            },
            { tx }
          )
        );
        const storedKeys = new Set(stored.map(dependencyKey));
        const scannedKeys = new Set(scannedDependencies.map(dependencyKey));
        const prunedMachines = new Set(scannedDependencyMachines);
        const sourceLinks = await pamDiscoveredAccountDAL.transaction((tx) =>
          pamDiscoveredAccountDAL.findFingerprintLinks(sourceId, tx)
        );
        const sourceAccountIds = new Set(
          sourceLinks.flatMap((a) => [a.id, a.importedAccountId].filter((v): v is string => Boolean(v)))
        );
        const prunedThisScan = (dep: (typeof stored)[number]) =>
          prunedMachines.has(dep.machine) &&
          !scannedKeys.has(dependencyKey(dep)) &&
          sourceAccountIds.has(dep.accountId ?? dep.discoveredAccountId ?? "");
        const perAccount = new Map<string, number>();
        stored
          .filter((dep) => !prunedThisScan(dep))
          .forEach((dep) => perAccount.set(dep.fingerprint, (perAccount.get(dep.fingerprint) ?? 0) + 1));
        dependencies = scannedDependencies.filter((dep) => {
          if (storedKeys.has(dependencyKey(dep))) return true;
          const used = perAccount.get(dep.fingerprint) ?? 0;
          if (used >= dependenciesCap) return false;
          perAccount.set(dep.fingerprint, used + 1);
          return true;
        });
        skippedDependencyCount = scannedDependencies.length - dependencies.length;
      }

      const upsertLimit = pLimit(DISCOVERED_UPSERT_CONCURRENCY);
      const results = await Promise.all(
        accounts.map((d) =>
          upsertLimit(() =>
            pamDiscoveredAccountDAL.upsertByFingerprint(sourceId, d.fingerprint, {
              accountType: d.accountType,
              name: d.name,
              encryptedDetails: encryptor({ plainText: Buffer.from(JSON.stringify(d.details)) }).cipherTextBlob
            })
          )
        )
      );

      // reconcile accounts a re-checked scope no longer returned
      const seenFingerprints = new Set(accounts.map((a) => a.fingerprint));
      const scannedMachines = new Set(scannedAccountMachines);
      const storedAccounts = await pamDiscoveredAccountDAL.findFingerprintLinks(sourceId);
      const goneAccounts = storedAccounts.filter((a) => {
        if (seenFingerprints.has(a.fingerprint)) return false;
        if (a.accountType === PamAccountType.WindowsAd) return true;
        if (
          a.accountType === PamAccountType.Windows ||
          a.accountType === PamAccountType.Postgres ||
          a.accountType === PamAccountType.MsSQL
        ) {
          // fingerprints are `${domain}:${computerObjectGUID}:${username}` and `${host}:${port}:${login}`; in
          // both the machine key is the first two segments, matching what the provider reports as re-checked
          const machineKey = a.fingerprint.split(":").slice(0, 2).join(":");
          return scannedMachines.has(machineKey);
        }
        return false;
      });
      await pamDiscoveredAccountDAL.markStale(goneAccounts.filter((a) => a.importedAccountId).map((a) => a.id));
      await pamDiscoveredAccountDAL.deleteByIds(goneAccounts.filter((a) => !a.importedAccountId).map((a) => a.id));

      // Persist dependencies from the sweep, anchoring each to its run-as account by fingerprint. null =
      // dependency discovery did not run this scan, so the summary omits the dependencies clause.
      let dependencyCount: number | null = null;
      let newDependencyCount: number | null = null;
      if (scannedDependencyMachines.length) {
        const sourceAccounts = await pamDiscoveredAccountDAL.findFingerprintLinks(sourceId);
        const accountByFingerprint = new Map(
          sourceAccounts.map((a) => [
            a.fingerprint,
            { discoveredAccountId: a.id, importedAccountId: a.importedAccountId ?? null }
          ])
        );

        const depLimit = pLimit(DISCOVERED_UPSERT_CONCURRENCY);
        const depResults = (
          await Promise.all(
            dependencies.map((dep) => {
              const match = accountByFingerprint.get(dep.fingerprint);
              if (!match) return Promise.resolve(null); // run-as isn't an account this source discovered
              const accountId = match.importedAccountId;
              return depLimit(() =>
                pamAccountDependencyDAL.upsertByIdentity({
                  projectId: source.projectId,
                  fingerprint: dep.fingerprint,
                  machine: dep.machine,
                  type: dep.type,
                  name: dep.name,
                  data: dep.data,
                  accountId,
                  discoveredAccountId: accountId ? null : match.discoveredAccountId
                })
              );
            })
          )
        ).filter((r): r is { id: string; isNew: boolean } => Boolean(r));

        // Count only anchored dependencies (those matching an account this source knows); un-anchored run-as
        // values aren't persisted or shown, so counting them would inflate the "found" number.
        dependencyCount = depResults.length;
        newDependencyCount = depResults.filter((r) => r.isNew).length;

        await pamAccountDependencyDAL.deleteStaleForSource({
          projectId: source.projectId,
          accountIds: sourceAccounts.map((a) => a.importedAccountId).filter((v): v is string => Boolean(v)),
          discoveredAccountIds: sourceAccounts.map((a) => a.id),
          scannedMachines: scannedDependencyMachines,
          keepIds: depResults.map((r) => r.id)
        });
      }

      const newCount = results.filter((r) => r.isNew).length;
      await pamDiscoverySourceRunDAL.updateById(run.id, {
        status: PamDiscoveryRunStatus.Completed,
        discoveredCount: accounts.length,
        newCount,
        dependencyCount,
        newDependencyCount,
        skippedAccountCount,
        skippedDependencyCount,
        machineErrors: machineErrors.length ? JSON.stringify(boundMachineErrors(machineErrors)) : null,
        completedAt: new Date()
      });

      await auditLogService.createAuditLog({
        projectId: source.projectId,
        actor: { type: ActorType.PLATFORM, metadata: {} },
        event: {
          type: EventType.PAM_DISCOVERY_SCAN,
          metadata: {
            sourceId,
            discoveryType: source.discoveryType,
            runId: run.id,
            status: PamDiscoveryRunStatus.Completed,
            triggeredBy,
            discoveredCount: accounts.length,
            newCount
          }
        }
      });
    } catch (err) {
      logger.error(err, `PAM discovery scan failed [sourceId=${sourceId}]`);
      const errorMessage = err instanceof Error ? err.message : "Scan failed";
      await pamDiscoverySourceRunDAL.updateById(run.id, {
        status: PamDiscoveryRunStatus.Failed,
        errorMessage,
        completedAt: new Date()
      });

      await auditLogService.createAuditLog({
        projectId: source.projectId,
        actor: { type: ActorType.PLATFORM, metadata: {} },
        event: {
          type: EventType.PAM_DISCOVERY_SCAN,
          metadata: {
            sourceId,
            discoveryType: source.discoveryType,
            runId: run.id,
            status: PamDiscoveryRunStatus.Failed,
            triggeredBy,
            errorMessage
          }
        }
      });
    } finally {
      await pamDiscoverySourceDAL.updateById(sourceId, { lastRunAt: new Date() });
    }
  };

  const triggerScan = async ({ projectId, sourceId, discoveryType, actor: ctx }: TTriggerScanDTO) => {
    await verifyAdmin(projectId, ctx);
    const source = await pamDiscoverySourceDAL.findById(sourceId);
    if (!source || source.projectId !== projectId || source.discoveryType !== discoveryType) {
      throw new NotFoundError({ message: `Discovery source with ID '${sourceId}' not found` });
    }
    const running = await pamDiscoverySourceRunDAL.findOne({
      discoverySourceId: sourceId,
      status: PamDiscoveryRunStatus.Running
    });
    if (running) throw new BadRequestError({ message: "A scan is already in progress for this source" });

    await enqueueScan(sourceId, PamDiscoveryRunTrigger.Manual);
    return { message: "Scan started" };
  };

  const listRuns = async ({ projectId, sourceId, offset = 0, limit = 20, actor: ctx }: TListRunsDTO) => {
    await verifyAdmin(projectId, ctx);
    const source = await pamDiscoverySourceDAL.findById(sourceId);
    if (!source || source.projectId !== projectId) {
      throw new NotFoundError({ message: `Discovery source with ID '${sourceId}' not found` });
    }
    const runs = await pamDiscoverySourceRunDAL.find(
      { discoverySourceId: sourceId },
      { sort: [["createdAt", "desc"]], offset, limit }
    );
    return runs;
  };

  const listDiscovered = async ({ projectId, sourceId, search, offset, limit, actor: ctx }: TListDiscoveredDTO) => {
    await verifyAdmin(projectId, ctx);
    const source = await pamDiscoverySourceDAL.findById(sourceId);
    if (!source || source.projectId !== projectId) {
      throw new NotFoundError({ message: `Discovery source with ID '${sourceId}' not found` });
    }
    const { accounts, totalCount } = await pamDiscoveredAccountDAL.listStaged(sourceId, { search, offset, limit });

    const dependencies = await pamAccountDependencyDAL.findByDiscoveredAccountIds(accounts.map((a) => a.id));
    const dependenciesByAccount = new Map<string, { id: string; type: string; name: string; machine: string }[]>();
    for (const dep of dependencies) {
      if (dep.discoveredAccountId) {
        const depList = dependenciesByAccount.get(dep.discoveredAccountId) ?? [];
        depList.push({ id: dep.id, type: dep.type, name: dep.name, machine: dep.machine });
        dependenciesByAccount.set(dep.discoveredAccountId, depList);
      }
    }

    return {
      discoveredAccounts: accounts.map((a) => {
        const accountDependencies = dependenciesByAccount.get(a.id) ?? [];
        return {
          id: a.id,
          accountType: a.accountType as PamAccountType,
          name: a.name,
          fingerprint: a.fingerprint,
          createdAt: a.createdAt,
          dependencyCount: accountDependencies.length,
          dependencies: accountDependencies
        };
      }),
      totalCount
    };
  };

  const listStale = async ({ projectId, sourceId, search, offset, limit, actor: ctx }: TListDiscoveredDTO) => {
    await verifyAdmin(projectId, ctx);
    const source = await pamDiscoverySourceDAL.findById(sourceId);
    if (!source || source.projectId !== projectId) {
      throw new NotFoundError({ message: `Discovery source with ID '${sourceId}' not found` });
    }
    const { accounts, totalCount } = await pamDiscoveredAccountDAL.listStale(sourceId, { search, offset, limit });
    return {
      accounts: accounts.map((a) => ({
        id: a.id,
        accountId: a.importedAccountId,
        name: a.accountName,
        folderId: a.folderId ?? null,
        folderName: a.folderName ?? null,
        accountType: a.accountType as PamAccountType,
        lastDiscoveredAt: a.lastDiscoveredAt ?? null
      })),
      totalCount
    };
  };

  const listAccountDependencies = async ({ accountId, projectId, actor: ctx }: TListAccountDependenciesDTO) => {
    const account = await pamAccountDAL.findByIdWithDetails(accountId);
    if (!account || account.projectId !== projectId) {
      throw new NotFoundError({ message: `Account with ID '${accountId}' not found` });
    }
    await checkAccountAccess(
      pamPermissionService,
      accountId,
      account.folderId,
      projectId,
      PamResourcePermissionActions.ReadAccounts,
      ctx
    );

    const dependencies = await pamAccountDependencyDAL.findByAccountId(accountId);
    const needsDecrypt = dependencies.some((d) => d.rotationStatus === "failed" && d.encryptedLastRotationMessage);
    const decryptor = needsDecrypt ? (await getProjectCipher(projectId)).decryptor : null;

    return dependencies.map((d) => ({
      id: d.id,
      type: d.type,
      name: d.name,
      machine: d.machine,
      data: d.data,
      rotationStatus: d.rotationStatus ?? null,
      lastRotatedAt: d.lastRotatedAt ?? null,
      lastRotationMessage:
        d.rotationStatus === "failed" && d.encryptedLastRotationMessage && decryptor
          ? decryptor({ cipherTextBlob: d.encryptedLastRotationMessage }).toString("utf-8")
          : null
    }));
  };

  const importAccounts = async ({
    projectId,
    sourceId,
    folderId,
    accounts,
    auditLogInfo,
    actor: ctx
  }: TImportDiscoveredDTO) => {
    await verifyAdmin(projectId, ctx);
    if (accounts.filter((a) => a.rotationAccountId).length > MAX_ROTATIONS_PER_IMPORT) {
      throw new BadRequestError({
        message: `An import can rotate at most ${MAX_ROTATIONS_PER_IMPORT} accounts. Split the accounts into smaller imports.`
      });
    }
    const source = await pamDiscoverySourceDAL.findById(sourceId);
    if (!source || source.projectId !== projectId) {
      throw new NotFoundError({ message: `Discovery source with ID '${sourceId}' not found` });
    }
    const folder = await pamFolderDAL.findById(folderId);
    if (!folder || folder.projectId !== projectId) {
      throw new NotFoundError({ message: `Folder with ID '${folderId}' not found` });
    }
    const folderPermission = await checkFolderPermission(pamPermissionService, folderId, projectId, ctx);
    folderPermission.assert({
      action: PamResourcePermissionActions.CreateAccounts,
      subject: PamResourcePermissionSub.PamResource
    });

    // The creates below run in parallel and all see the pre-import count: hand out the room here, in request order.
    const plan = await licenseService.getPlan(ctx.org.id);
    const resourceLimits = resourceLimitsForPlan(plan);
    const folderCap = resourceLimits.max(ResourceLimit.PamAccountsPerFolder);
    const overCap = new Map<string, string>();
    if (plan.isLimited(PlanLimit.PamAccounts) || folderCap !== null) {
      const alreadyImported = new Set(
        (
          await pamDiscoveredAccountDAL.find({
            discoverySourceId: sourceId,
            $in: { id: accounts.map((a) => a.discoveredAccountId) }
          })
        )
          .filter((row) => row.importedAccountId)
          .map((row) => row.id)
      );
      const adding = [...new Set(accounts.map((a) => a.discoveredAccountId).filter((id) => !alreadyImported.has(id)))];
      if (adding.length) {
        let planRoom = adding.length;
        if (plan.isLimited(PlanLimit.PamAccounts)) {
          const orgUsed = await pamAccountDAL.countByOrgId(ctx.org.id);
          planRoom = 0;
          while (planRoom < adding.length && !plan.exceeds(PlanLimit.PamAccounts, orgUsed, planRoom + 1)) planRoom += 1;
        }
        let folderRoom = adding.length;
        if (folderCap !== null) {
          folderRoom = Math.max(folderCap - (await pamFolderDAL.countAccountsByFolderId(folderId)), 0);
        }
        adding.forEach((id, index) => {
          if (index >= planRoom) {
            overCap.set(
              id,
              "Failed to import PAM accounts due to plan limit reached. Upgrade plan to add more PAM accounts."
            );
          } else if (index >= folderRoom) {
            overCap.set(
              id,
              `This folder has reached its maximum of ${folderCap} accounts. Import the rest into another folder.`
            );
          }
        });
      }
    }

    const { decryptor } = await getProjectCipher(projectId);
    const rotationLimit = pLimit(IMPORT_ROTATION_CONCURRENCY);

    const auditAfterImport = (event: Parameters<typeof auditLogService.createAuditLog>[0]) =>
      auditLogService
        .createAuditLog(event)
        .catch((err) => logger.error(err, `PAM discovery import audit log write failed [sourceId=${sourceId}]`));

    const rotateImported = async (accountId: string, accountType: string, rotationAccountId: string) => {
      let names: { accountName: string; rotationAccountName: string | null; scheduledRotationEnabled: boolean };
      try {
        // the Rotation tab warns before rotating a password another account stores; an import can't ask, so it skips
        const shared = await pamAccountRotationService.getSharedIdentity({ accountId, projectId, actor: ctx });
        if (shared.length) {
          return {
            rotationStatus: ROTATION_STATUS.Failed,
            rotationMessage: `Not rotated, because its password is also stored in ${shared.map((ref) => `'${ref.name}'`).join(", ")}`
          };
        }
        names = await pamAccountRotationService.setRotationAccount({
          accountId,
          rotationAccountId,
          projectId,
          actor: ctx
        });
      } catch (err) {
        return {
          rotationStatus: ROTATION_STATUS.Failed,
          rotationMessage: toResultMessage(
            err,
            "Failed to set the rotation account",
            `PAM discovery import could not set the rotation account [accountId=${accountId}] [rotationAccountId=${rotationAccountId}]`
          )
        };
      }
      const { accountName, rotationAccountName, scheduledRotationEnabled } = names;
      await auditAfterImport({
        ...auditLogInfo,
        orgId: ctx.org.id,
        projectId,
        event: {
          type: EventType.PAM_ACCOUNT_SET_ROTATION_ACCOUNT,
          metadata: { accountId, accountName, rotationAccountId, rotationAccountName }
        }
      });

      const { rotationStatus, message } = await pamAccountRotationService
        .rotateNow({ accountId, projectId, actor: ctx })
        .catch((err: unknown) => ({
          rotationStatus: ROTATION_STATUS.Failed,
          message: toResultMessage(
            err,
            "Rotation failed",
            `PAM discovery import rotation failed [accountId=${accountId}]`
          )
        }));
      await auditAfterImport({
        ...auditLogInfo,
        orgId: ctx.org.id,
        projectId,
        event: {
          type: EventType.PAM_ACCOUNT_ROTATE_CREDENTIALS,
          metadata: {
            accountId,
            accountName,
            accountType,
            rotationStatus,
            manual: true,
            rotationAccountId,
            rotationAccountName,
            ...(message ? { message } : {})
          }
        }
      });
      return { rotationAccountId, rotationStatus, rotationMessage: message, accountType, scheduledRotationEnabled };
    };

    const seenIds = new Set<string>();
    const results = await Promise.all(
      accounts.map(async (item): Promise<TImportDiscoveredResult> => {
        if (seenIds.has(item.discoveredAccountId)) {
          return {
            discoveredAccountId: item.discoveredAccountId,
            status: PamDiscoveryImportStatus.Error,
            message: "This discovered account appears more than once in the import"
          };
        }
        seenIds.add(item.discoveredAccountId);
        const capMessage = overCap.get(item.discoveredAccountId);
        if (capMessage) {
          return {
            discoveredAccountId: item.discoveredAccountId,
            status: PamDiscoveryImportStatus.Error,
            message: capMessage
          };
        }
        try {
          const discovered = await pamDiscoveredAccountDAL.findById(item.discoveredAccountId);
          if (!discovered || discovered.discoverySourceId !== sourceId) {
            throw new NotFoundError({ message: "Discovered account not found" });
          }
          if (discovered.importedAccountId) {
            // Already imported. Re-run the idempotent backfill so a retry heals a prior import whose backfill
            // didn't complete (the three writes aren't one transaction), rather than stranding still-staged deps.
            await pamAccountDependencyDAL.backfillImported(discovered.id, discovered.importedAccountId);
            return {
              discoveredAccountId: item.discoveredAccountId,
              status: PamDiscoveryImportStatus.Imported,
              accountId: discovered.importedAccountId,
              name: item.name ?? discovered.name
            };
          }

          const details = decryptToObject(discovered.encryptedDetails, decryptor) as {
            connectionDetails: Record<string, unknown>;
            credentials: Record<string, unknown>;
          };

          const account = await pamAccountService.create({
            projectId,
            accountType: discovered.accountType as PamAccountType,
            name: item.name ?? discovered.name,
            folderId,
            templateId: item.templateId,
            connectionDetails: details.connectionDetails,
            credentials: details.credentials,
            // the scan already reached these accounts; skip the per-account connection test
            skipConnectionTest: true,
            actor: ctx
          });

          await pamDiscoveredAccountDAL.updateById(discovered.id, { importedAccountId: account.id });
          // Flip this account's staged dependencies onto the managed account so they're rotation-eligible
          // immediately, without waiting for the next scan.
          await pamAccountDependencyDAL.backfillImported(discovered.id, account.id);

          // runs after the backfill so the rotation's dependency sync pushes the new password to them
          const { rotationAccountId } = item;
          const rotation = rotationAccountId
            ? await rotationLimit(() => rotateImported(account.id, discovered.accountType, rotationAccountId))
            : {};
          return {
            discoveredAccountId: item.discoveredAccountId,
            status: PamDiscoveryImportStatus.Imported,
            accountId: account.id,
            name: item.name ?? discovered.name,
            ...rotation
          };
        } catch (err) {
          return {
            discoveredAccountId: item.discoveredAccountId,
            status: PamDiscoveryImportStatus.Error,
            message: toResultMessage(
              err,
              "Import failed",
              `PAM discovery import failed [sourceId=${sourceId}] [discoveredAccountId=${item.discoveredAccountId}]`
            )
          };
        }
      })
    );

    return { results };
  };

  // Runs on boot: processes scan jobs and registers the daily fan-out for scheduled sources
  const init = () => {
    const appCfg = getConfig();
    if (appCfg.isSecondaryInstance) return;

    queueService.start(QueueName.PamDiscoveryScan, async (job) => {
      await runScan(job.data.sourceId, job.data.triggeredBy as PamDiscoveryRunTrigger);
    });

    cronJob.register({
      name: CronJobName.PamDiscoveryScheduledScan,
      pattern: "0 3 * * *",
      runHashTtlS: 24 * 60 * 60,
      enabled: !appCfg.isSecondaryInstance,
      handler: async () => {
        const sources = await pamDiscoverySourceDAL.findScheduled();
        const now = Date.now();
        const due = sources.filter((s) => {
          const windowMs = (s.schedule === PamDiscoverySchedule.Weekly ? 7 : 1) * 24 * 60 * 60 * 1000;
          return !s.lastRunAt || now - new Date(s.lastRunAt).getTime() >= windowMs;
        });
        await Promise.all(due.map((s) => enqueueScan(s.id, PamDiscoveryRunTrigger.Schedule)));
      }
    });
  };

  return {
    init,
    list,
    getById,
    create,
    update,
    deleteSource,
    triggerScan,
    runScan,
    listRuns,
    listDiscovered,
    listStale,
    importAccounts,
    listAccountDependencies
  };
};
