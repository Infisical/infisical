import type { Knex } from "knex";

import { TDbClient } from "@app/db";
import { poolStoreConnection } from "@app/domains/lib/data-access";
import type { TDomainQueue } from "@app/domains/lib/jobs";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { CronJobName, type TCronJobFactory } from "@app/lib/cron/cron-job";
import { crypto } from "@app/lib/crypto/cryptography";
import type { TLegacyKeySnapshot } from "@app/lib/crypto/legacy-key";

import { buildKmsCoreStoreAccess } from "./data-access/kms-core-stores";
import { ProjectDataKeyCache } from "./data-access/project-data-key-cache";
import { RootKeyReencryptionStore } from "./data-access/root-key-reencryption-store";
import { kmsCoreRootKeyValueTables } from "./data-access/root-key-value-table";
import { LiveRootKeys } from "./models/live-root-keys";
import { KmsDataKeyService, TKmsDataKeyService } from "./services/data-key/service";
import { TKmsCoreHooks, TKmsCoreStores, TRootKeyReencryptor } from "./services/dependencies";
import { KeyCipher } from "./services/helpers/key-cipher";
import {
  ROOT_KEY_REENCRYPTION_MAX_STALLED_COUNT,
  RootKeyReencryptionQueue,
  RootKeyReencryptionQueues
} from "./services/helpers/root-key-reencryption-queue";
import { KmsKeyService, TKmsKeyService } from "./services/kms-key/service";
import { RootKeyReencryptionService, TRootKeyReencryptionService } from "./services/root-key-reencryption/service";
import { RootKeyLoader } from "./services/root-key/root-key-loader";
import { ROOT_KEY_VALUE_TABLES, RootKeyReencryptors } from "./services/root-key/root-key-reencryptors";
import { RootKeyReloader } from "./services/root-key/root-key-reloader";
import { RootKeyWrappings } from "./services/root-key/root-key-wrappings";
import { KmsRootKeyService, TKmsCoreEnv, TKmsRootKeyService } from "./services/root-key/service";

export type { TCipherPair } from "./models/data-key";
export { KmsCiphertextUndecryptableError } from "./models/kms-ciphertext-undecryptable-error";
export { KmsWrappedKeyInvalidError } from "./models/kms-wrapped-key-invalid-error";
export { KmsKeyUsage } from "./models/kms-key";
export type { TKmsKeyDetails } from "./models/kms-key";
export { RootKeyEncryptionStrategy } from "./models/root-key-config";
export { WrappedKeyPayload } from "./models/wrapped-key";
export { KmsDataKey, KmsType } from "./services/data-key/service";
export type {
  TKmsDataKeyService,
  TKmsDataKeyTransaction,
  TEncryptWithKmsDataKeyDTO
} from "./services/data-key/service";
export type {
  TExternalKmsDetails,
  TExternalKmsService,
  TRootKeyReencryptor,
  TRootKeyValueRow,
  TRootKeyValues
} from "./services/dependencies";
export { RootKeyValueTable } from "./data-access/root-key-value-table";
export { ReadFrom } from "@app/domains/lib/data-access";
export type { TReadOptions } from "@app/domains/lib/data-access";
export { KmsKeyOrderBy } from "./services/kms-key/service";
export type { TKmsKeyService } from "./services/kms-key/service";
export type { TKmsRootKeyService } from "./services/root-key/service";
export { InternalRootKeyStatus } from "./models/root-key-config";
export type { TRootKeyGeneration } from "./models/root-key-ring";
export { RootKeyReencryptionProgressStatus } from "./services/root-key-reencryption/service";
export type {
  TRootKeyReencryptionProgress,
  TRootKeyReencryptionService
} from "./services/root-key-reencryption/service";

type TKmsCoreStoreAccess = {
  transactionRunner: TTransactionRunner<TKmsCoreStores>;
  // Used outside a transaction (reads the replica on the server).
  stores: TKmsCoreStores;
};

type TKmsCoreDeps = (
  | {
      db: TDbClient;
      // Reads outside a transaction: the replica on the server, the same connection in a migration (a migration must
      // never read through the global replica).
      readKnex: () => Knex;
    }
  // Tests pass in-memory stores instead.
  | TKmsCoreStoreAccess
) & {
  env: TKmsCoreEnv;
  originalEnv?: TLegacyKeySnapshot;
  hooks: TKmsCoreHooks;
  // Redis for the project data-key cache. Omitted where there's no Redis (migrations, most tests).
  keyStore?: TDomainKeyStore;
  // Runs root key re-encryption, which also needs keyStore. Omitted where nothing runs queue jobs.
  queueService?: Pick<TDomainQueue, "queue" | "start">;
  isFipsEnabled?: () => boolean;
  // For migrations: load only the root key. Historical migrations predate promotion, labels and the legacy snapshot.
  skipRotationState?: boolean;
};

// Owns kms_keys, internal_kms, internal_kms_key_version, external_kms, kms_root_config, kms_kek_history,
// kms_legacy_encryption_keys, and the key columns on organizations and projects.
export class KmsCoreModule {
  readonly name = "kms-core";

  private constructor(
    readonly kmsRootKeyService: TKmsRootKeyService,
    readonly kmsKeyService: TKmsKeyService,
    readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly rootKeyReencryptors: RootKeyReencryptors,
    // Only with Redis, which holds the job's position, and a queue to run it on.
    private readonly rootKeyReencryption: {
      service: RootKeyReencryptionService;
      queueService: Pick<TDomainQueue, "start">;
    } | null
  ) {}

  // Loads (or bootstraps) the root key before any service exists, so none can run without it. Build after
  // KmsCoreEeModule: it may need the HSM to unwrap it.
  static async create(deps: TKmsCoreDeps): Promise<KmsCoreModule> {
    const { transactionRunner, stores } = "db" in deps ? buildKmsCoreStoreAccess(deps.db, deps.readKnex) : deps;
    const rootKeyReencryptors = new RootKeyReencryptors();
    if ("db" in deps) {
      kmsCoreRootKeyValueTables(poolStoreConnection(deps.db, deps.readKnex)).forEach((table) =>
        rootKeyReencryptors.register(table)
      );
    }
    const isFipsEnabled = deps.isFipsEnabled ?? (() => crypto.isFipsModeEnabled());
    const { rootKeyWrapper, externalKms } = deps.hooks;
    const rootKeyWrappings = new RootKeyWrappings(deps.env, isFipsEnabled, rootKeyWrapper);

    const rootKeys: LiveRootKeys = await new RootKeyLoader(
      transactionRunner,
      stores,
      deps.env,
      rootKeyWrappings,
      deps.originalEnv,
      deps.skipRotationState
    ).load();

    const rootKeyReloader = new RootKeyReloader(rootKeys, stores, rootKeyWrappings);
    const kmsRootKeyService = new KmsRootKeyService(
      transactionRunner,
      stores,
      rootKeys,
      deps.env,
      rootKeyWrappings,
      rootKeyReloader
    );
    const cache = deps.keyStore ? new ProjectDataKeyCache(deps.keyStore) : undefined;
    const keyCipher = new KeyCipher(stores, rootKeys, rootKeyReloader, externalKms);
    const kmsDataKeyService = new KmsDataKeyService(transactionRunner, stores, rootKeys, keyCipher, cache);
    const kmsKeyService = new KmsKeyService(transactionRunner, stores, rootKeys, keyCipher);
    const rootKeyReencryption =
      deps.keyStore && deps.queueService
        ? {
            service: new RootKeyReencryptionService(
              transactionRunner,
              rootKeyReencryptors,
              rootKeys,
              stores,
              new RootKeyReencryptionStore(deps.keyStore),
              new RootKeyReencryptionQueue(deps.queueService)
            ),
            queueService: deps.queueService
          }
        : null;
    return new KmsCoreModule(
      kmsRootKeyService,
      kmsKeyService,
      kmsDataKeyService,
      rootKeyReencryptors,
      rootKeyReencryption
    );
  }

  // Missing only where nothing runs queue jobs (migrations, tests), which never serve the admin routes.
  get rootKeyReencryptionService(): TRootKeyReencryptionService {
    if (!this.rootKeyReencryption) {
      throw new Error("Root key re-encryption needs Redis and a queue, and this KMS Core was built without them");
    }
    return this.rootKeyReencryption.service;
  }

  // Every domain that stores values encrypted with the root key registers before start(), which seals the list.
  registerRootKeyReencryptor(reencryptor: TRootKeyReencryptor): void {
    this.rootKeyReencryptors.register(reencryptor);
  }

  start(cronJob: Pick<TCronJobFactory, "register">) {
    this.rootKeyReencryptors.seal();
    cronJob.register({
      name: CronJobName.KmsRootKeyCleanup,
      pattern: "0 3 * * 0",
      runHashTtlS: 60 * 60,
      handler: () => this.kmsRootKeyService.removeInactiveKeys()
    });
    const reencryption = this.rootKeyReencryption;
    if (reencryption) {
      // Fails the boot rather than a rotation: a run that skips a table would let the admin retire a key it still needs.
      this.rootKeyReencryptors.assertCovers(ROOT_KEY_VALUE_TABLES);
      reencryption.queueService.start(
        RootKeyReencryptionQueues.queue,
        async () => {
          await reencryption.service.runUntilComplete();
        },
        { maxStalledCount: ROOT_KEY_REENCRYPTION_MAX_STALLED_COUNT }
      );
    }
  }
}
