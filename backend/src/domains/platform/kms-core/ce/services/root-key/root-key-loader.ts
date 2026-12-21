import { ReadFrom } from "@app/domains/lib/data-access";
import { ExternalSystemError } from "@app/domains/lib/errors";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { setLegacyKeyMaterial, TLegacyKeySnapshot } from "@app/lib/crypto/legacy-key";
import { logger } from "@app/lib/logger";

import { KekHistoryEntry } from "../../models/kek-history-entry";
import { LegacyEncryptionKey } from "../../models/legacy-encryption-key";
import { LiveRootKeys } from "../../models/live-root-keys";
import { RootKey } from "../../models/root-key";
import { KMS_ROOT_CONFIG_UUID, RootKeyConfig, RootKeyEncryptionStrategy } from "../../models/root-key-config";
import { RootKeyRing } from "../../models/root-key-ring";
import { TKmsCoreStores } from "../dependencies";
import { removeRootKeyConfig } from "./root-key-helpers";
import { RootKeyWrappings } from "./root-key-wrappings";
import type { TKmsCoreEnv } from "./service";

const missingOlderKeyError = (version: number, writeVersion: number, errors: unknown[]) => {
  logger?.error({ err: errors[0] }, `KMS: No stored copy of root key version ${version} could be decrypted`);
  return new ExternalSystemError({
    message: `The configured encryption key opens root key version ${writeVersion} but not version ${version}, which still decrypts values stored before the root key rotation finished. Set an encryption key that opens both and restart.`
  });
};

// The root keys `versions` names, from those this boot opened.
const keysOf = (opened: Map<number, { rootKey: RootKey }>, versions: number[]) =>
  versions.map((version) => {
    const entry = opened.get(version);
    if (!entry) {
      throw new ExternalSystemError({
        message: `The root keys changed while this instance was starting, and it has not loaded root key version ${version}. Restart the instance.`
      });
    }
    return { version, rootKey: entry.rootKey };
  });

// The one place a pod learns the root key (bootstrapping it on an empty instance), plus the rotation bookkeeping a
// boot owns. Reads the primary: a lagging replica could miss the key this pod holds, or show a stale view to promote
// against.
export class RootKeyLoader {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TKmsCoreStores>,
    private readonly stores: TKmsCoreStores,
    private readonly env: TKmsCoreEnv,
    private readonly rootKeyWrappings: RootKeyWrappings,
    // The env as first parsed, before the FIPS relabel replaced ROOT_ENCRYPTION_KEY.
    private readonly originalEnv?: TLegacyKeySnapshot,
    // For migrations. Historical ones start KMS Core long before the rotation columns and tables exist, so they only
    // load the root key (the legacy helpers fall back to the env, which is right for a migration).
    private readonly skipRotationState = false
  ) {}

  async load(): Promise<LiveRootKeys> {
    const strategy = await this.readRing()
      .then((ring) => ring.active?.strategy ?? null)
      .catch(() => null);
    const isHsmConfigured = await this.rootKeyWrappings.isHsmConfigured();

    // A new instance bootstraps on the HSM when one is plugged in, otherwise on the env key.
    if (strategy) this.rootKeyWrappings.for(strategy).assertCanBoot();
    else if (!isHsmConfigured) this.rootKeyWrappings.for(RootKeyEncryptionStrategy.Software).assertCanBoot();

    const rootKeys = await this.resolve(isHsmConfigured);
    logger?.info(`KMS: Loading ROOT Key into Memory [versions=${rootKeys.versions.join(",")}]`);

    if (this.skipRotationState) return rootKeys;
    await this.ensureLegacyKeyMaterial(rootKeys);
    await this.ensureKekHistory();
    return rootKeys;
  }

  // The active and retiring root keys, since values encrypted with either may still be stored. Every one opens before
  // any KEK bookkeeping runs, so a pod that cannot load them all promotes nothing.
  private async resolve(isHsmConfigured: boolean): Promise<LiveRootKeys> {
    const ring = await this.readRing();
    if (ring.isEmpty)
      return LiveRootKeys.single(await this.rootKeyWrappings.unwrap(await this.bootstrap(isHsmConfigured)));

    const versions = ring.versionsWriteFirst();
    const [writeVersion] = versions;
    const opened = new Map<number, { rootKey: RootKey; row: RootKeyConfig }>();
    for (const version of versions) {
      // eslint-disable-next-line no-await-in-loop -- one unwrap per root key, each an HSM round trip under HSM
      const unwrapped = await this.unwrapVersion(ring, version);
      if (!unwrapped.rootKey) {
        // eslint-disable-next-line no-await-in-loop -- throws, so it runs once
        if (version === writeVersion) throw await this.undecryptableError(unwrapped.errors);
        throw missingOlderKeyError(version, writeVersion, unwrapped.errors);
      }
      opened.set(version, { rootKey: unwrapped.rootKey, row: unwrapped.row });
    }
    if (this.skipRotationState) return LiveRootKeys.of(keysOf(opened, versions), writeVersion);

    const current = (await this.promoteStagedRootKey(ring, opened)) ?? ring;
    // after promotion
    const liveVersions = current.versionsWriteFirst();
    const rootKeys = LiveRootKeys.of(keysOf(opened, liveVersions), current.writeVersion());
    await this.recordResolution(liveVersions.map((version) => (opened.get(version) as { row: RootKeyConfig }).row));
    return rootKeys;
  }

  // The moment a root key rotation takes effect, driven by a booting pod. Only a pod that opened the staged key and
  // every live one promotes, so the write key never moves to a key the pod that moved it cannot use. Returns the ring
  // as read under the lock, or null when no root key is staged or this pod cannot open it.
  private async promoteStagedRootKey(
    ring: RootKeyRing,
    opened: Map<number, { rootKey: RootKey; row: RootKeyConfig }>
  ): Promise<RootKeyRing | null> {
    const version = ring.stagedRootKeyVersion;
    if (version === null) return null;

    const unwrapped = await this.unwrapVersion(ring, version).catch((err: unknown) => ({
      rootKey: null,
      errors: [err]
    }));
    if (!unwrapped.rootKey) {
      logger?.error(
        { err: unwrapped.errors[0] },
        `KMS: Could not open staged root key version ${version}, so this instance starts on the current root key and leaves the rotation for another instance to apply`
      );
      return null;
    }
    opened.set(version, { rootKey: unwrapped.rootKey, row: unwrapped.row });

    const { current, promoted } = await this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.rootKey();
      const ringNow = RootKeyRing.of(await stores.rootKeyConfigStore.findAll());
      const promotion = ringNow.promoteRootKey(version, new Date());
      if (!promotion) return { current: ringNow, promoted: false };
      for (const row of [...promotion.retiring, ...promotion.activated]) {
        // eslint-disable-next-line no-await-in-loop -- one row per KEK copy of the two root keys
        await stores.rootKeyConfigStore.save(row);
      }
      return { current: ringNow, promoted: true };
    });
    if (promoted) logger?.info(`KMS: Promoted staged root key rotation [version=${version}]`);
    return current;
  }

  // Root key `version`, from the first of its KEK copies the configured KEK or HSM unwraps. Several copies exist
  // while a KEK rotation is staged or its previous key is retained.
  private async unwrapVersion(
    ring: RootKeyRing,
    version: number
  ): Promise<{ rootKey: RootKey; row: RootKeyConfig; errors: unknown[] } | { rootKey: null; errors: unknown[] }> {
    const errors: unknown[] = [];
    for (const row of ring.resolutionOrderFor(version)) {
      // eslint-disable-next-line no-await-in-loop -- at most three copies, and the first hit returns
      const rootKey = await this.rootKeyWrappings.unwrap(row).then(
        (key) => key,
        (err: unknown) => {
          if (row.strategy === RootKeyEncryptionStrategy.HSM) throw err;
          errors.push(err);
          return null;
        }
      );
      if (rootKey) return { rootKey, row, errors };
    }
    return { rootKey: null, errors };
  }

  private async undecryptableError(errors: unknown[]) {
    const label = this.rootKeyWrappings.currentKekLabel;
    const history = await this.stores.kekHistoryStore.findPage({ offset: 0, limit: 5 }).catch(() => []);
    const known = history
      .map((entry) => (entry.kekName ? `${entry.kekName} (${entry.kekLabel})` : entry.kekLabel))
      .join(", ");
    logger?.error({ err: errors[0] }, "KMS: No stored root key could be decrypted with the configured encryption key");
    return new ExternalSystemError({
      message: `The configured encryption key (label ${label ?? "unknown"}) does not decrypt this database's root key. ${
        known
          ? `This database was last written with encryption key label(s): ${known}. Set the matching key and restart.`
          : "Set the encryption key this database was created with and restart."
      }`
    });
  }

  private async bootstrap(isHsmConfigured: boolean): Promise<RootKeyConfig> {
    logger?.info(`KMS: Generating new ROOT Key with ${isHsmConfigured ? "HSM" : "software"} encryption`);
    const strategy = isHsmConfigured ? RootKeyEncryptionStrategy.HSM : RootKeyEncryptionStrategy.Software;
    const wrapping = this.rootKeyWrappings.for(strategy);
    const rootKey = await wrapping.generate();

    // Wrap before the transaction opens, since this can be an HSM round trip. A pod that loses the race below
    // discards its key unused.
    const encryptedRootKey = await wrapping.wrap(rootKey).catch((err) => {
      logger?.error({ hsmEnabled: isHsmConfigured, encryptionStrategy: strategy }, "KMS: Failed to encrypt ROOT Key");
      throw err;
    });

    return this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.rootKey();
      const existing = await stores.rootKeyConfigStore.findById(KMS_ROOT_CONFIG_UUID);
      if (existing) return existing;
      const config = RootKeyConfig.bootstrap({
        encryptedRootKey,
        strategy,
        withRotationState: !this.skipRotationState,
        kekLabel: this.rootKeyWrappings.currentKekLabel
      });
      await stores.rootKeyConfigStore.insert(config);
      return config;
    });
  }

  // Rotation bookkeeping for the rows that opened, the write key's first: promote a staged rotation, label them,
  // stamp retained copies.
  private async recordResolution(rows: RootKeyConfig[]) {
    const label = this.rootKeyWrappings.currentKekLabel;
    const [writeRow] = rows;
    if (writeRow.isStaged && (await this.promote(writeRow.id, label))) {
      logger?.info(
        `KMS: Promoted staged encryption key rotation [label=${label ?? "hsm"}] [rotationId=${writeRow.id}]`
      );
    }

    for (const row of rows) {
      if (!row.kekLabel && label) {
        // eslint-disable-next-line no-await-in-loop -- one row per root key a pod loads
        await this.updateRow(row.id, (current) => current.labelWith(label)).catch((err: unknown) =>
          logger?.warn({ err }, "KMS: Failed to label a root key row")
        );
      }

      if (row.isRetained) {
        // eslint-disable-next-line no-await-in-loop
        await this.updateRow(row.id, (current) => current.recordResolution(new Date())).catch((err: unknown) =>
          logger?.warn({ err }, "KMS: Failed to record use of a superseded root key")
        );
        logger?.warn(
          `KMS: This instance started on a superseded encryption key [rootConfigId=${row.id}] [label=${
            label ?? "hsm"
          }]. Roll it onto the current key before the previous one is removed.`
        );
      }
    }
  }

  // The moment a rotation takes effect, driven by a booting pod: generating a key changes nothing until it is deployed.
  private promote(stagedId: string, label: string | null): Promise<boolean> {
    return this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.rootKey();
      const now = new Date();
      const promotion = RootKeyRing.of(await stores.rootKeyConfigStore.findAll()).promote(stagedId, label, now);
      if (!promotion) return false;

      const { activated, retained, superseded } = promotion;
      for (const row of [...retained, ...activated]) {
        // eslint-disable-next-line no-await-in-loop -- one row per root key a pod loads
        await stores.rootKeyConfigStore.save(row);
      }

      const [active] = activated;
      const previous = await stores.kekHistoryStore.findCurrent();
      if (previous) {
        previous.supersede(now);
        await stores.kekHistoryStore.save(previous);
      }
      if (active.kekLabel) {
        await stores.kekHistoryStore.insert(
          KekHistoryEntry.create({ kekLabel: active.kekLabel, kekName: active.kekName, activatedAt: now })
        );
      }

      for (const stale of superseded) {
        // eslint-disable-next-line no-await-in-loop -- at most a couple of rows
        await removeRootKeyConfig(stores, stale);
        logger?.info(
          `KMS: Removed a key superseded by an earlier rotation [rootConfigId=${stale.id}] [label=${stale.kekLabel ?? "unknown"}]`
        );
      }
      return true;
    });
  }

  // Re-reads the row under the root key lock, so a stale copy never overwrites a promotion another pod just made.
  private updateRow(id: string, change: (row: RootKeyConfig) => boolean) {
    return this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.rootKey();
      const row = await stores.rootKeyConfigStore.findById(id);
      if (row && change(row)) await stores.rootKeyConfigStore.save(row);
    });
  }

  private async readRing(): Promise<RootKeyRing> {
    return RootKeyRing.of(await this.stores.rootKeyConfigStore.findAll({ readFrom: ReadFrom.Primary }));
  }

  // Snapshots the legacy tier's env keys under the root key, which survives an env key rotation.
  private async ensureLegacyKeyMaterial(rootKeys: LiveRootKeys) {
    const findExisting = () => this.stores.legacyEncryptionKeyStore.find({ readFrom: ReadFrom.Primary });

    const existing = await findExisting();
    if (existing) {
      setLegacyKeyMaterial(existing.open(rootKeys));
      return;
    }

    const material = LegacyEncryptionKey.materialFromEnv({
      current: { ENCRYPTION_KEY: this.env.ENCRYPTION_KEY, ROOT_ENCRYPTION_KEY: this.env.ROOT_ENCRYPTION_KEY },
      original: this.originalEnv
    });
    if (!material) return;

    await this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.rootKey();
      if (await stores.legacyEncryptionKeyStore.find()) return;
      await stores.legacyEncryptionKeyStore.insert(LegacyEncryptionKey.create(material, rootKeys));
    });

    // Re-read so every pod lands on the row that won the race, not its own candidate.
    const seeded = await findExisting();
    setLegacyKeyMaterial(seeded ? seeded.open(rootKeys) : material);
  }

  // Backfills the key an instance already runs with, so a pre-rotation dump has a label to match an archived key.
  private async ensureKekHistory() {
    const label = this.rootKeyWrappings.currentKekLabel;
    if (!label) return;

    const current = await this.stores.kekHistoryStore.findCurrent({ readFrom: ReadFrom.Primary });
    if (current) return;
    const { active } = await this.readRing();

    await this.transactionRunner
      .run(async ({ stores }) => {
        await stores.locks.rootKey();
        if (await stores.kekHistoryStore.findCurrent()) return;
        await stores.kekHistoryStore.insert(
          KekHistoryEntry.create({
            kekLabel: label,
            kekName: active?.kekName ?? null,
            activatedAt: active?.activatedAt ?? active?.createdAt ?? new Date()
          })
        );
      })
      .catch((err: unknown) => {
        // Never block boot on a bookkeeping row.
        logger?.warn({ err }, "KMS: Failed to record initial encryption key history entry");
      });
  }
}
