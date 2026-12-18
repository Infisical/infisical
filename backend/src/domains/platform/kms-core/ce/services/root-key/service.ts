import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, StateConflictError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";

import { InstanceEncryptionKey } from "../../models/instance-encryption-key";
import { LoadedRootKeys } from "../../models/loaded-root-keys";
import { RootKeyConfig, RootKeyEncryptionStrategy } from "../../models/root-key-config";
import { RootKeyRing } from "../../models/root-key-ring";
import { TKmsCoreStores } from "../dependencies";
import { removeRootKeyConfig } from "./root-key-helpers";
import { RootKeyWrappings } from "./root-key-wrappings";

export type TKmsCoreEnv = {
  ENCRYPTION_KEY?: string;
  ROOT_ENCRYPTION_KEY?: string;
  KMS_ROOT_KEY_RETENTION_DAYS: number;
  // Whether HSM variables are set, which decides if HSM is offered as a strategy.
  isHsmConfigured: boolean;
};

export type TEncryptionStrategyOption = { enabled: boolean; strategy: RootKeyEncryptionStrategy };

export type TRootKeyStatus = {
  encryptionStrategy: string | null;
  active: { label: string | null; name: string | null; activatedAt: Date };
  staged: { label: string | null; name: string | null; createdAt: Date } | null;
  expiring: {
    label: string | null;
    name: string | null;
    supersededAt: Date;
    lastResolvedAt: Date | null;
    expiresAt: Date;
  } | null;
};

export type TRotationHistoryEntry = {
  label: string;
  name: string | null;
  activatedAt: Date;
  supersededAt: Date | null;
  retiredAt: Date | null;
};

export type TCreatedRotation = {
  label: string;
  name: string | null;
  // Returned exactly once. Never stored, never logged.
  key: string;
  // Set when the previous rotation's key hasn't been removed yet: applying this key removes it right away.
  removesExpiringKey?: { label: string | null; name: string | null; lastResolvedAt: Date | null };
};

export type TUpdatedRotation = {
  label: string;
  name: string | null;
};

export type TKmsRootKeyService = {
  encryptWithRootKey(): (plainText: Buffer) => Buffer<ArrayBuffer>;
  decryptWithRootKey(): (cipherText: Buffer) => Buffer<ArrayBuffer>;
  getCookieSigningKey(): string;
  listEncryptionStrategies(): Promise<{ strategies: TEncryptionStrategyOption[] }>;
  updateEncryptionStrategy(strategy: RootKeyEncryptionStrategy): Promise<void>;
  getRootKey(): Promise<TRootKeyStatus>;
  listRotations(page: { offset: number; limit: number }): Promise<{
    rotations: TRotationHistoryEntry[];
    totalCount: number;
  }>;
  createRotation(input: { replaceStaged?: boolean; name?: string | null }): Promise<TCreatedRotation>;
  updateKeyName(input: { label: string; name: string | null }): Promise<TUpdatedRotation>;
  deleteStagedKey(input: { label: string }): Promise<void>;
  deleteExpiringKey(input: { label: string; force?: boolean }): Promise<void>;
  removeInactiveKeys(): Promise<void>;
};

export class KmsRootKeyService implements TKmsRootKeyService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TKmsCoreStores>,
    private readonly stores: TKmsCoreStores,
    private readonly rootKeys: LoadedRootKeys,
    private readonly env: TKmsCoreEnv,
    private readonly rootKeyWrappings: RootKeyWrappings
  ) {}

  encryptWithRootKey() {
    return (plainText: Buffer) => this.rootKeys.encrypt(plainText);
  }

  decryptWithRootKey() {
    return (cipherText: Buffer) => this.rootKeys.decrypt(cipherText);
  }

  getCookieSigningKey() {
    return this.rootKeys.cookieSigningKey();
  }

  async listEncryptionStrategies() {
    const ring = await this.readRing();
    const { active } = ring;
    if (!active) throw new EntityNotFoundError({ name: "KmsRootConfig", message: "KMS root configuration not found" });

    const strategies: TEncryptionStrategyOption[] = this.rootKeyWrappings
      .offered()
      .map((strategy) => ({ enabled: active.strategy === strategy, strategy }));
    return { strategies };
  }

  async updateEncryptionStrategy(strategy: RootKeyEncryptionStrategy) {
    const ring = await this.readRing();
    ring.assertNoRotationInProgress();

    const active = ring.requireActive();
    if (active.strategy === strategy) return;

    const target = this.rootKeyWrappings.for(strategy);
    target.assertSwitchTarget();
    const { currentKekLabel } = this.rootKeyWrappings;
    active.assertWrittenWith(currentKekLabel);

    // Both can be HSM round trips, so they run before the transaction.
    const rootKey = await this.rootKeyWrappings.unwrap(active);
    const encryptedRootKey = await target.wrap(rootKey);

    await this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.rootKey();
      const ringNow = RootKeyRing.of(await stores.rootKeyConfigStore.findAll());
      ringNow.assertNoRotationInProgress();
      const activeNow = ringNow.requireActive();
      activeNow.assertWrappedAs(active.encryptedRootKey);
      const history =
        strategy === RootKeyEncryptionStrategy.Software && currentKekLabel
          ? await stores.kekHistoryStore.findActiveByLabel(currentKekLabel)
          : null;
      activeNow.rewrap(encryptedRootKey, strategy, currentKekLabel, history?.kekName ?? null);
      await stores.rootKeyConfigStore.save(activeNow);
    });
  }

  async getRootKey(): Promise<TRootKeyStatus> {
    const ring = await this.readRing();
    return ring.status(this.env.KMS_ROOT_KEY_RETENTION_DAYS, this.rootKeyWrappings.currentKekLabel);
  }

  async listRotations({ offset, limit }: { offset: number; limit: number }) {
    const options = { readFrom: ReadFrom.Primary };
    const rows = await this.stores.kekHistoryStore.findPage({ offset, limit }, options);
    const totalCount = await this.stores.kekHistoryStore.count(options);
    const rotations: TRotationHistoryEntry[] = rows.map((row) => ({
      label: row.kekLabel,
      name: row.kekName,
      activatedAt: row.activatedAt,
      supersededAt: row.supersededAt,
      retiredAt: row.retiredAt
    }));
    return { rotations, totalCount };
  }

  // Inert by design: the active key is untouched until a pod boots with the new value.
  async createRotation({
    replaceStaged = false,
    name
  }: {
    replaceStaged?: boolean;
    name?: string | null;
  }): Promise<TCreatedRotation> {
    const normalizedName = RootKeyConfig.normalizeName(name);
    const ringBefore = await this.readRing();
    ringBefore.assertCanStage(replaceStaged);

    const result = await this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.rootKey();

      // Re-read under the lock: a strategy change to HSM holds the same lock, and a pod may have applied the staged key.
      const ring = RootKeyRing.of(await stores.rootKeyConfigStore.findAll());
      ring.assertCanStage(replaceStaged);
      ring.assertStagedNotApplied(ringBefore);
      if (ring.staged) await stores.rootKeyConfigStore.deleteAllStaged();

      const key = crypto.randomBytes(32).toString("base64");
      const kek = InstanceEncryptionKey.fromRotationValue(key);
      const { writeVersion } = this.rootKeys;
      const row = RootKeyConfig.stage({
        encryptedRootKey: kek.wrapRootKey(this.rootKeys.writeKey),
        kekLabel: kek.label,
        kekName: normalizedName,
        internalRootKeyVersion: writeVersion,
        internalRootKeyActivatedAt: ring.resolutionOrderFor(writeVersion)[0]?.internalRootKeyActivatedAt ?? null
      });
      await stores.rootKeyConfigStore.insert(row);
      return { row, retained: ring.retained, key, label: kek.label };
    });

    logger.info(`Encryption key rotation staged [rotationId=${result.row.id}] [label=${result.label}]`);
    return {
      label: result.label,
      name: result.row.kekName,
      key: result.key,
      ...(result.retained
        ? {
            removesExpiringKey: {
              label: result.retained.kekLabel,
              name: result.retained.kekName,
              lastResolvedAt: result.retained.lastResolvedAt
            }
          }
        : {})
    };
  }

  async updateKeyName({ label, name }: { label: string; name: string | null }): Promise<TUpdatedRotation> {
    const normalizedName = RootKeyConfig.normalizeName(name);
    const { currentKekLabel } = this.rootKeyWrappings;

    return this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.rootKey();
      const configs = (await stores.rootKeyConfigStore.findAll()).filter(
        (config) =>
          config.kekLabel === label ||
          (config.isActive &&
            config.strategy === RootKeyEncryptionStrategy.Software &&
            !config.kekLabel &&
            label === currentKekLabel)
      );
      const updatedHistoryCount = await stores.kekHistoryStore.updateNameByLabel(label, normalizedName);

      if (configs.length === 0 && updatedHistoryCount === 0) {
        throw new EntityNotFoundError({ message: `Encryption key with label '${label}' not found.` });
      }

      for (const config of configs) {
        config.labelWith(label);
        config.rename(normalizedName);
        // eslint-disable-next-line no-await-in-loop -- at most three rows in kms_root_config
        await stores.rootKeyConfigStore.save(config);
      }

      return { label, name: normalizedName };
    });
  }

  async deleteStagedKey({ label }: { label: string }) {
    await this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.rootKey();
      const { staged } = RootKeyRing.of(await stores.rootKeyConfigStore.findAll());
      if (!staged) throw new EntityNotFoundError({ message: "There is no staged encryption key to discard." });
      staged.assertNamed(label);

      if (!(await stores.rootKeyConfigStore.delete(staged.id))) {
        throw new StateConflictError({
          message:
            "The key was applied by a running instance while this request was in flight, so it could not be discarded. There is no rollback once a rotation takes effect."
        });
      }
      logger.info(
        `Encryption key rotation discarded [rotationId=${staged.id}] [label=${staged.kekLabel ?? "unknown"}]`
      );
    });
  }

  async deleteExpiringKey({ label, force = false }: { label: string; force?: boolean }) {
    await this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.rootKey();
      const { retained } = RootKeyRing.of(await stores.rootKeyConfigStore.findAll());
      if (!retained) throw new EntityNotFoundError({ message: "There is no previous encryption key to remove." });
      retained.assertNamed(label);

      if (retained.assertRemovable(new Date(), force)) {
        logger.warn(
          `Removing an encryption key an instance started on at ${new Date(
            retained.lastResolvedAt as Date
          ).toISOString()}, forced by the caller [retainedKeyId=${retained.id}]`
        );
      }

      if (!(await removeRootKeyConfig(stores, retained))) {
        throw new StateConflictError({
          message: "The previous encryption key was already removed while this request was in flight."
        });
      }
      logger.info(
        `Encryption key rotation completed, previous key removed [retainedKeyId=${retained.id}] [label=${retained.kekLabel ?? "unknown"}]`
      );
    });
  }

  // Weekly cron: drops abandoned staged keys and retained keys past retention.
  async removeInactiveKeys() {
    const retentionDays = this.env.KMS_ROOT_KEY_RETENTION_DAYS;
    const ring = await this.readRing();
    const retained = ring.retainedNewestFirst();
    const { staged } = ring;

    const now = new Date();
    if (staged?.isAbandoned(now)) {
      const removed = await this.transactionRunner.run(async ({ stores }) => {
        await stores.locks.rootKey();
        // A pod may have promoted it, in which case it is the active key.
        const current = await stores.rootKeyConfigStore.findById(staged.id);
        if (!current?.isStaged) return false;
        return stores.rootKeyConfigStore.delete(staged.id);
      });
      if (removed) {
        logger.info(
          `Discarded an encryption key rotation that was never applied [rotationId=${staged.id}] [label=${staged.kekLabel ?? "unknown"}]`
        );
      }
    }

    if (!retained.length) return;

    // lastResolvedAt can only prove presence: a straggler that never restarts leaves no stamp, so the retention window
    // covers it. Getting this wrong means an instance fails its next restart, naming the key it needs.
    const eligible = retained.filter((row) => row.isRemovalDue(now, retentionDays));
    for (const row of eligible) {
      // eslint-disable-next-line no-await-in-loop -- at most a couple of rows
      const removed = await this.transactionRunner.run(async ({ stores }) => {
        await stores.locks.rootKey();
        const current = await stores.rootKeyConfigStore.findById(row.id);
        if (!current?.isRetained || !current.isRemovalDue(new Date(), retentionDays)) return false;
        return removeRootKeyConfig(stores, current);
      });
      if (removed) {
        logger.info(
          `Removed a superseded encryption key [retainedKeyId=${row.id}] [label=${row.kekLabel ?? "unknown"}]`
        );
      }
    }

    for (const row of retained.filter((candidate) => !eligible.includes(candidate) && candidate.lastResolvedAt)) {
      logger.info(
        `Keeping the previous encryption key: an instance started on it at ${new Date(
          row.lastResolvedAt as Date
        ).toISOString()} [retainedKeyId=${row.id}]`
      );
    }
  }

  // Reads the primary: a lagging replica could show a superseded view.
  private async readRing() {
    return RootKeyRing.of(await this.stores.rootKeyConfigStore.findAll({ readFrom: ReadFrom.Primary }));
  }
}
