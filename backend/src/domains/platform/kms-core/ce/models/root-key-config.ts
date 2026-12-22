import { randomUUID } from "node:crypto";

import { RuleViolationError, StateConflictError } from "@app/domains/lib/errors";
import { containsLogUnsafeCharacters, LOG_UNSAFE_TEXT_MESSAGE } from "@app/lib/validator/log-safe-text";

export enum RootKeyEncryptionStrategy {
  Software = "SOFTWARE",
  HSM = "HSM"
}

export enum InternalRootKeyStatus {
  // Created and waiting for a boot to promote it. Has encrypted nothing yet.
  Staged = "staged",
  Active = "active",
  // Replaced as the write key, still used to decrypt until re-encryption finishes.
  Retiring = "retiring",
  Retired = "retired"
}

// Read from activatedAt and supersededAt through RootKeyConfig.kekState; no column stores it.
export enum KekState {
  Active = "active",
  Staged = "staged",
  Retained = "retained"
}

// Rows written before root key rotation existed hold root key 1.
export const FIRST_INTERNAL_ROOT_KEY_VERSION = 1;

const MAX_KEK_NAME_LENGTH = 64;

// Root key 1's original row. The previous release looks this id up for its strategy and admin status, and promotes a
// KEK rotation by rewriting this row in place. This release tells copies apart by their timestamps, so after a KEK
// promotion this row is a retained copy and is removed with it. Boot finds rows by trial decryption.
export const KMS_ROOT_CONFIG_UUID = "00000000-0000-0000-0000-000000000000";

const DAY_MS = 24 * 60 * 60 * 1000;

const ABANDONED_ROTATION_MAX_AGE_MS = 30 * DAY_MS;

// A superseded-key boot this recent counts as a live straggler, so the expiring-key delete asks the operator to
// confirm. Shorter than the removal window: the weekly cleanup has nobody to make that call.
const STRAGGLER_EVIDENCE_WINDOW_MS = 60 * 60 * 1000;

const HSM_ROTATION_REFUSED =
  "This instance wraps its root key with an HSM, so there is no environment variable to rotate. Rotate the key on the HSM itself, or switch the encryption strategy to software first.";

export type TRootKeyConfigRecord = {
  id: string;
  encryptedRootKey: Buffer;
  encryptionStrategy?: string | null;
  kekLabel?: string | null;
  kekName?: string | null;
  // Null on a staged copy no pod has promoted yet. Root key 1's row also reads null in migrations that run before
  // 20260819120000_kek-rotation adds this column.
  activatedAt?: Date | null;
  // Set on a retained row: the key a promotion replaced, kept so pods not yet rolled over can boot.
  supersededAt?: Date | null;
  lastResolvedAt?: Date | null;
  // Which root key this row is a copy of. Absent when read before the column exists (a migration).
  internalRootKeyVersion?: number | null;
  internalRootKeyStatus?: string | null;
  // When the root key became the write key, the same on every copy of it. activatedAt is when this copy's KEK took
  // effect, so a KEK promotion sets activatedAt on the new copy and leaves this unchanged.
  internalRootKeyActivatedAt?: Date | null;
  retiredAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

// One KEK-wrapped copy of a root key: the active one, a staged KEK rotation, or a retained key (kekState).
// Rows with the same internalRootKeyVersion are copies of the same root key under different KEKs, so createdAt never
// numbers root keys.
export class RootKeyConfig {
  private constructor(
    readonly id: string,
    private wrappedRootKey: Buffer,
    private strategyName: string | null,
    private label: string | null,
    private name: string | null,
    private activatedOn: Date | null,
    private supersededOn: Date | null,
    private resolvedOn: Date | null,
    private readonly createdOn: Date,
    private readonly updatedOn: Date,
    private readonly rootKeyVersion: number,
    private rootKeyStatus: InternalRootKeyStatus,
    private rootKeyActivatedOn: Date | null,
    private retiredOn: Date | null
  ) {}

  static normalizeName(name?: string | null): string | null {
    if (name == null) return null;
    const trimmed = name.trim();
    if (!trimmed) return null;
    if (trimmed.length > MAX_KEK_NAME_LENGTH) {
      throw new RuleViolationError({
        message: `Encryption key name must be ${MAX_KEK_NAME_LENGTH} characters or fewer.`
      });
    }
    if (containsLogUnsafeCharacters(trimmed)) {
      throw new RuleViolationError({ message: LOG_UNSAFE_TEXT_MESSAGE });
    }
    return trimmed;
  }

  static restore(record: TRootKeyConfigRecord): RootKeyConfig {
    return new RootKeyConfig(
      record.id,
      record.encryptedRootKey,
      record.encryptionStrategy ?? null,
      record.kekLabel ?? null,
      record.kekName ?? null,
      record.activatedAt ?? null,
      record.supersededAt ?? null,
      record.lastResolvedAt ?? null,
      record.createdAt,
      record.updatedAt,
      record.internalRootKeyVersion ?? FIRST_INTERNAL_ROOT_KEY_VERSION,
      (record.internalRootKeyStatus as InternalRootKeyStatus | null | undefined) ?? InternalRootKeyStatus.Active,
      record.internalRootKeyActivatedAt ?? null,
      record.retiredAt ?? null
    );
  }

  // Migrations leave activatedAt unset: they run before the rotation columns exist.
  static bootstrap(input: {
    encryptedRootKey: Buffer;
    strategy: RootKeyEncryptionStrategy;
    withRotationState: boolean;
    kekLabel?: string | null;
  }): RootKeyConfig {
    const now = new Date();
    return new RootKeyConfig(
      KMS_ROOT_CONFIG_UUID,
      input.encryptedRootKey,
      input.strategy,
      input.withRotationState && input.strategy === RootKeyEncryptionStrategy.Software
        ? (input.kekLabel ?? null)
        : null,
      null,
      input.withRotationState ? now : null,
      null,
      null,
      now,
      now,
      FIRST_INTERNAL_ROOT_KEY_VERSION,
      InternalRootKeyStatus.Active,
      input.withRotationState ? now : null,
      null
    );
  }

  // A KEK rotation stages one copy per root key a pod loads, each a copy of that key's active row.
  static stage(input: {
    encryptedRootKey: Buffer;
    kekLabel: string;
    kekName?: string | null;
    copyOf: RootKeyConfig;
  }): RootKeyConfig {
    const now = new Date();
    return new RootKeyConfig(
      randomUUID(),
      input.encryptedRootKey,
      RootKeyEncryptionStrategy.Software,
      input.kekLabel,
      RootKeyConfig.normalizeName(input.kekName),
      null,
      null,
      null,
      now,
      now,
      input.copyOf.rootKeyVersion,
      input.copyOf.rootKeyStatus,
      input.copyOf.rootKeyActivatedOn,
      input.copyOf.retiredOn
    );
  }

  // A root key rotation's new key. Its row is the active KEK copy of a root key nobody writes with yet, so activatedAt
  // is set: without it the row would read as a staged KEK rotation. A booting pod makes it the write key.
  static stageRootKey(input: {
    encryptedRootKey: Buffer;
    version: number;
    strategy: RootKeyEncryptionStrategy;
    kekLabel: string | null;
    kekName: string | null;
  }): RootKeyConfig {
    const now = new Date();
    const isSoftware = input.strategy === RootKeyEncryptionStrategy.Software;
    return new RootKeyConfig(
      randomUUID(),
      input.encryptedRootKey,
      input.strategy,
      isSoftware ? input.kekLabel : null,
      isSoftware ? input.kekName : null,
      now,
      null,
      null,
      now,
      now,
      input.version,
      InternalRootKeyStatus.Staged,
      null,
      null
    );
  }

  // Migrations that run before 20260819120000_kek-rotation read root key 1's row without activatedAt, and it is still
  // the active copy there.
  get kekState(): KekState {
    if (this.supersededOn) return KekState.Retained;
    if (!this.activatedOn && this.id !== KMS_ROOT_CONFIG_UUID) return KekState.Staged;
    return KekState.Active;
  }

  get isActive(): boolean {
    return this.kekState === KekState.Active;
  }

  get isStaged(): boolean {
    return this.kekState === KekState.Staged;
  }

  get isRetained(): boolean {
    return this.kekState === KekState.Retained;
  }

  get strategy(): RootKeyEncryptionStrategy | null {
    return (this.strategyName as RootKeyEncryptionStrategy) ?? null;
  }

  get encryptedRootKey(): Buffer {
    return this.wrappedRootKey;
  }

  get kekLabel(): string | null {
    return this.label;
  }

  get kekName(): string | null {
    return this.name;
  }

  get activatedAt(): Date | null {
    return this.activatedOn;
  }

  get supersededAt(): Date | null {
    return this.supersededOn;
  }

  get lastResolvedAt(): Date | null {
    return this.resolvedOn;
  }

  get createdAt(): Date {
    return this.createdOn;
  }

  get internalRootKeyVersion(): number {
    return this.rootKeyVersion;
  }

  get internalRootKeyStatus(): InternalRootKeyStatus {
    return this.rootKeyStatus;
  }

  get internalRootKeyActivatedAt(): Date | null {
    return this.rootKeyActivatedOn;
  }

  get retiredAt(): Date | null {
    return this.retiredOn;
  }

  // Later of supersededAt and lastResolvedAt plus retention; a straggler boot restarts the clock.
  removalEligibleAt(retentionDays: number): Date | null {
    if (!this.supersededOn) return null;
    const supersededAt = new Date(this.supersededOn).getTime();
    const lastResolvedAt = this.resolvedOn ? new Date(this.resolvedOn).getTime() : supersededAt;
    return new Date(Math.max(supersededAt, lastResolvedAt) + retentionDays * DAY_MS);
  }

  // lastResolvedAt only proves presence: a straggler that never restarts leaves no stamp, so the retention window
  // covers it.
  isRemovalDue(now: Date, retentionDays: number): boolean {
    const eligibleAt = this.removalEligibleAt(retentionDays);
    return eligibleAt !== null && eligibleAt.getTime() <= now.getTime();
  }

  // A staged key nobody deployed for a month still works and would promote itself if it reached a deployment.
  isAbandoned(now: Date): boolean {
    return this.isStaged && now.getTime() - new Date(this.createdOn).getTime() >= ABANDONED_ROTATION_MAX_AGE_MS;
  }

  assertRotatable(): void {
    if (this.strategy === RootKeyEncryptionStrategy.HSM)
      throw new RuleViolationError({ message: HSM_ROTATION_REFUSED });
  }

  // The operator names the key they mean, so a rotation someone else staged or applied since they loaded the page
  // isn't discarded or removed by mistake.
  assertNamed(label: string): void {
    if (this.label === label) return;
    if (this.isStaged) {
      throw new StateConflictError({
        message: this.label
          ? `The staged encryption key is '${this.label}', not '${label}'. Someone else staged a key after you loaded this page. Re-read the current state before discarding.`
          : "The staged encryption key carries no label to match against, so it cannot be named. Restart the instance to record one, then retry."
      });
    }
    throw new StateConflictError({
      message: this.label
        ? `The previous encryption key is '${this.label}', not '${label}'. Another rotation has taken effect since you loaded this page. Re-read the current state before removing it.`
        : "The previous encryption key carries no label to match against, so it cannot be named. Restart the instance to record one, then retry."
    });
  }

  // An instance that started on this key within the hour is likely still running, and removing the key would break
  // its next restart. Nothing reports whether it rolled forward, so the operator confirms with `force`. Returns
  // whether `force` overrode that, for the caller to log.
  assertRemovable(now: Date, force: boolean): boolean {
    if (!this.resolvedOn) return false;
    const lastResolvedAt = new Date(this.resolvedOn).getTime();
    if (now.getTime() - lastResolvedAt >= STRAGGLER_EVIDENCE_WINDOW_MS) return false;
    if (!force) {
      throw new RuleViolationError({
        message: `An instance started on the previous encryption key at ${new Date(
          lastResolvedAt
        ).toISOString()} and may still be running. It would fail to restart if the key were removed now. Roll that instance onto the current key first, or retry with force=true to remove the key anyway.`
      });
    }
    return true;
  }

  // A software row written with a different key than this instance runs with: rewrapping it, or wrapping a new root
  // key beside it, would store a key under a KEK the other rows do not use.
  assertWrittenWith(currentKekLabel: string | null, action = "changing the root key encryption strategy"): void {
    if (this.strategy !== RootKeyEncryptionStrategy.Software) return;
    if (this.label && currentKekLabel && this.label !== currentKekLabel) {
      throw new RuleViolationError({
        message: `This instance is running with encryption key label '${currentKekLabel}', but the active root key was written with '${this.label}'. Restart it with the current encryption key before ${action}.`
      });
    }
  }

  // A strategy change wraps its key before the transaction, so the row must still be the one it read.
  assertWrappedAs(encryptedRootKey: Buffer): void {
    if (!this.wrappedRootKey.equals(encryptedRootKey)) {
      throw new StateConflictError({
        message:
          "The active root key changed while this request was in flight, so the encryption strategy was left unchanged. Retry the change."
      });
    }
  }

  rename(name: string | null): void {
    this.name = RootKeyConfig.normalizeName(name);
  }

  // Software carries the KEK label and name, HSM has neither.
  rewrap(
    encryptedRootKey: Buffer,
    strategy: RootKeyEncryptionStrategy,
    currentKekLabel: string | null,
    currentKekName: string | null = null
  ): void {
    this.wrappedRootKey = encryptedRootKey;
    this.strategyName = strategy;
    this.label = strategy === RootKeyEncryptionStrategy.Software ? currentKekLabel : null;
    this.name = strategy === RootKeyEncryptionStrategy.Software ? currentKekName : null;
  }

  // Unlabelled rows get the label from the pod that can decrypt them, the only place it's derivable.
  labelWith(kekLabel: string | null): boolean {
    if (this.label || !kekLabel) return false;
    this.label = kekLabel;
    return true;
  }

  // Only a retained copy is worth stamping: it's evidence a straggler still holds that key, so the cleanup won't
  // remove it.
  recordResolution(now: Date): boolean {
    if (!this.isRetained) return false;
    this.resolvedOn = now;
    return true;
  }

  // A KEK promotion: this copy becomes the one pods use for its root key. The root key itself does not change.
  activateKek(fallbackKekLabel: string | null, now: Date): void {
    if (!this.isStaged) {
      throw new RuleViolationError({ message: "Only a staged root key config can be promoted." });
    }
    this.strategyName = this.strategyName ?? RootKeyEncryptionStrategy.Software;
    this.label = this.label ?? fallbackKekLabel;
    this.activatedOn = now;
    this.supersededOn = null;
  }

  // The copy a KEK promotion replaced, kept so pods not yet rolled over can boot until the retention window ends.
  supersedeKek(now: Date): void {
    if (!this.isActive) {
      throw new RuleViolationError({ message: "Only the active root key config can be replaced by a staged key." });
    }
    this.activatedOn = this.activatedOn ?? this.createdOn;
    this.supersededOn = now;
    this.resolvedOn = null;
  }

  // A root key promotion: this copy's root key becomes the write key. Every copy of it gets the same activation time.
  activateRootKey(now: Date): void {
    if (this.rootKeyStatus !== InternalRootKeyStatus.Staged) {
      throw new RuleViolationError({ message: "Only a staged root key can become the active root key." });
    }
    this.rootKeyStatus = InternalRootKeyStatus.Active;
    this.rootKeyActivatedOn = now;
  }

  // The write key a root key promotion replaced. It still decrypts what it wrote until re-encryption moves every value.
  startRetiring(): void {
    if (this.rootKeyStatus !== InternalRootKeyStatus.Active) {
      throw new RuleViolationError({ message: "Only the active root key can start retiring." });
    }
    this.rootKeyStatus = InternalRootKeyStatus.Retiring;
  }

  // The end of a root key rotation: every value moved to the write key, so this key decrypts nothing any more. The row
  // stays as history, and pods drop the key on their next restart.
  retireRootKey(now: Date): void {
    if (this.rootKeyStatus !== InternalRootKeyStatus.Retiring) {
      throw new RuleViolationError({ message: "Only a retiring root key can be retired." });
    }
    this.rootKeyStatus = InternalRootKeyStatus.Retired;
    this.retiredOn = now;
  }

  toJSON(): TRootKeyConfigRecord {
    return {
      id: this.id,
      encryptedRootKey: this.wrappedRootKey,
      encryptionStrategy: this.strategyName,
      kekLabel: this.label,
      kekName: this.name,
      activatedAt: this.activatedOn,
      supersededAt: this.supersededOn,
      lastResolvedAt: this.resolvedOn,
      internalRootKeyVersion: this.rootKeyVersion,
      internalRootKeyStatus: this.rootKeyStatus,
      internalRootKeyActivatedAt: this.rootKeyActivatedOn,
      retiredAt: this.retiredOn,
      createdAt: this.createdOn,
      updatedAt: this.updatedOn
    };
  }
}
