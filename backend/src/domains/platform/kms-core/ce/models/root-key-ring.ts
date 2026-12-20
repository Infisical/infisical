import {
  EntityNotFoundError,
  ExternalSystemError,
  RuleViolationError,
  StateConflictError
} from "@app/domains/lib/errors";

import { InternalRootKeyStatus, RootKeyConfig, RootKeyEncryptionStrategy } from "./root-key-config";

const ROTATION_IN_PROGRESS =
  "An encryption key rotation is still in progress. Complete or discard it before changing the root key encryption strategy.";

const ALREADY_STAGED =
  "A key is already staged. Deploy that key, discard it, or retry with replaceStaged=true to replace it.";

const STAGED_KEY_MISSING_ACTIVE_COPY =
  "The staged encryption key wraps a root key that has no active copy, so it cannot be promoted. Discard it and stage a new one.";

// Every KEK copy of every root key. A KEK rotation stages one copy per root key a pod loads, and its promotion swaps
// each one's active copy, so one KEK rotation is several rows sharing a label. At most one rotation is staged and one
// promotion's copies are retained at a time.
export class RootKeyRing {
  private constructor(private readonly configs: readonly RootKeyConfig[]) {}

  static of(configs: RootKeyConfig[]): RootKeyRing {
    return new RootKeyRing([...configs]);
  }

  get isEmpty(): boolean {
    return this.configs.length === 0;
  }

  // The write key's active copy: what the admin page shows as the current encryption key and strategy.
  get active(): RootKeyConfig | null {
    if (this.isEmpty) return null;
    return this.activeCopyOf(this.writeVersion());
  }

  // Every copy of one staged KEK rotation carries the same label and name, so any one stands for it.
  get staged(): RootKeyConfig | null {
    return this.stagedCopies()[0] ?? null;
  }

  stagedCopies(): RootKeyConfig[] {
    return this.configs.filter((config) => config.isStaged);
  }

  // The newest one: what the cleanup and the operator's "previous key" mean.
  get retained(): RootKeyConfig | null {
    return this.retainedNewestFirst()[0] ?? null;
  }

  // A promotion keeps only the copies it retained, so it removes every older one.
  retainedNewestFirst(): RootKeyConfig[] {
    return this.configs
      .filter((config) => config.isRetained)
      .sort((a, b) => (b.supersededAt as Date).getTime() - (a.supersededAt as Date).getTime());
  }

  // The copies one promotion retained, one per root key, which the operator removes together as the previous key.
  retainedWith(row: RootKeyConfig): RootKeyConfig[] {
    const supersededAt = row.supersededAt?.getTime();
    return this.retainedNewestFirst().filter((config) => config.supersededAt?.getTime() === supersededAt);
  }

  activeCopyOf(version: number): RootKeyConfig | null {
    return this.configs.find((config) => config.isActive && config.internalRootKeyVersion === version) ?? null;
  }

  // What a strategy switch rewraps: a retired root key decrypts nothing, so its rows stay as they are.
  activeCopiesInUse(): RootKeyConfig[] {
    return this.configs.filter(
      (config) => config.isActive && config.internalRootKeyStatus !== InternalRootKeyStatus.Retired
    );
  }

  // The root key that encrypts new values. Exactly one version is active: the write switch changes it in one
  // transaction under the root key lock.
  writeVersion(): number {
    const versions = new Set(
      this.configs
        .filter((config) => config.internalRootKeyStatus === InternalRootKeyStatus.Active)
        .map((config) => config.internalRootKeyVersion)
    );
    if (versions.size !== 1) {
      throw new ExternalSystemError({
        message: versions.size
          ? `Root key versions ${[...versions].sort((a, b) => a - b).join(" and ")} are both marked active, so the instance cannot tell which one encrypts new values.`
          : "No root key is marked active, so the instance has no key to encrypt new values with."
      });
    }
    return [...versions][0];
  }

  // Every root key a stored value may need. A staged key has encrypted nothing yet and a retired one no longer
  // decrypts anything; listed explicitly so a status added later is not loaded by accident.
  liveVersions(): number[] {
    const versions = this.configs
      .filter(
        (config) =>
          config.internalRootKeyStatus === InternalRootKeyStatus.Active ||
          config.internalRootKeyStatus === InternalRootKeyStatus.Retiring
      )
      .map((config) => config.internalRootKeyVersion);
    return [...new Set(versions)].sort((a, b) => a - b);
  }

  // The KEK copies of one root key, in the order a booting pod tries them.
  resolutionOrderFor(version: number): RootKeyConfig[] {
    return this.resolutionOrder().filter((config) => config.internalRootKeyVersion === version);
  }

  requireActive(): RootKeyConfig {
    const { active } = this;
    if (!active) throw new EntityNotFoundError({ message: "KMS root config not found" });
    return active;
  }

  // Order matters: it keeps resolution deterministic when a key is rotated away and back (two rows then open with
  // the same key), and makes the steady state one decrypt, which under HSM is a device round trip.
  resolutionOrder(): RootKeyConfig[] {
    return [
      ...this.configs.filter((config) => config.isActive),
      ...this.stagedCopies(),
      ...this.retainedNewestFirst()
    ];
  }

  // Null when `stagedId` is no longer staged (another pod promoted it first). Every staged copy becomes its root
  // key's active copy and the copies they replace are retained, so pods that haven't rolled over can still boot.
  // Flags change, rows are not rewritten. Retained copies of earlier promotions come back for removal.
  promote(
    stagedId: string,
    fallbackKekLabel: string | null,
    now: Date
  ): { activated: RootKeyConfig[]; retained: RootKeyConfig[]; superseded: RootKeyConfig[] } | null {
    const staged = this.configs.find((config) => config.id === stagedId);
    if (!staged?.isStaged) return null;

    const activated = this.stagedCopies();
    const versions = new Set(activated.map((config) => config.internalRootKeyVersion));
    // Only a pod that loaded every root key stages a rotation, so each copy has an active copy to replace.
    if ([...versions].some((version) => !this.activeCopyOf(version))) {
      throw new ExternalSystemError({ message: STAGED_KEY_MISSING_ACTIVE_COPY });
    }
    const retained = this.configs.filter((config) => config.isActive && versions.has(config.internalRootKeyVersion));

    const superseded = this.retainedNewestFirst();
    retained.forEach((config) => config.supersedeKek(now));
    activated.forEach((config) => config.activateKek(fallbackKekLabel, now));
    return { activated, retained, superseded };
  }

  // A strategy change is a fleet-wide cutover: a pod holding the retained software copy would boot without the device.
  assertNoRotationInProgress(): void {
    if (this.staged || this.retained) throw new RuleViolationError({ message: ROTATION_IN_PROGRESS });
  }

  assertCanStage(replaceStaged: boolean): void {
    this.requireActive().assertRotatable();
    if (this.staged && !replaceStaged) throw new RuleViolationError({ message: ALREADY_STAGED });
  }

  // A running instance can apply a key staged when the request was read before the request gets its lock.
  assertStagedNotApplied(readEarlier: RootKeyRing): void {
    if (readEarlier.staged && !this.staged) {
      throw new StateConflictError({
        message:
          "The staged key was applied by a running instance while this request was in flight, so it cannot be replaced. There is no rollback once a rotation takes effect."
      });
    }
  }

  status(
    retentionDays: number,
    currentKekLabel: string | null
  ): {
    encryptionStrategy: RootKeyEncryptionStrategy | null;
    active: { label: string | null; name: string | null; activatedAt: Date };
    staged: { label: string | null; name: string | null; createdAt: Date } | null;
    expiring: {
      label: string | null;
      name: string | null;
      supersededAt: Date;
      lastResolvedAt: Date | null;
      expiresAt: Date;
    } | null;
  } {
    const active = this.requireActive();
    const { staged, retained } = this;
    return {
      encryptionStrategy: active.strategy,
      active: {
        // The in-memory label covers an active row the boot backfill hasn't labelled yet.
        label: active.kekLabel ?? currentKekLabel,
        name: active.kekName,
        activatedAt: active.activatedAt ?? active.createdAt
      },
      staged: staged ? { label: staged.kekLabel, name: staged.kekName, createdAt: staged.createdAt } : null,
      expiring:
        retained?.supersededAt && retained.removalEligibleAt(retentionDays)
          ? {
              label: retained.kekLabel,
              name: retained.kekName,
              supersededAt: retained.supersededAt,
              lastResolvedAt: retained.lastResolvedAt,
              expiresAt: retained.removalEligibleAt(retentionDays) as Date
            }
          : null
    };
  }
}
