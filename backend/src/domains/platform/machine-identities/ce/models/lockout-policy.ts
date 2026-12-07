export type TLockoutPolicyRecord = {
  lockoutEnabled: boolean;
  lockoutThreshold: number;
  lockoutDurationSeconds: number;
  lockoutCounterResetSeconds: number;
};

// What the lockout cache holds for one identity, auth method and slug (UA client ID, LDAP username). Frozen JSON shape:
// pods of the previous release read it.
export type TLockoutState = {
  lockedOut: boolean;
  failedAttempts: number;
};

// Universal Auth's and LDAP's failed-login lockout. Value object: it only answers questions about a state and computes
// the next one.
export class LockoutPolicy {
  private constructor(
    private readonly enabled: boolean,
    private readonly threshold: number,
    private readonly durationSeconds: number,
    private readonly counterResetSeconds: number
  ) {}

  static restore(record: TLockoutPolicyRecord): LockoutPolicy {
    return new LockoutPolicy(
      record.lockoutEnabled,
      record.lockoutThreshold,
      record.lockoutDurationSeconds,
      record.lockoutCounterResetSeconds
    );
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  // Checked before verifying credentials. A lockout recorded while the policy was on stops counting once it is off.
  refuses(state: TLockoutState | undefined): boolean {
    return this.enabled && Boolean(state?.lockedOut);
  }

  // The state after one more failed attempt, and how long to keep it: the lockout duration once locked, else the
  // counter's reset window. The counter and the lockout share one key and one TTL. Call it under the lockout lock on
  // a state read under it, after refusing a state that is already locked.
  recordFailure(state: TLockoutState | undefined): { state: TLockoutState; expiryInSeconds: number } {
    const failedAttempts = (state?.failedAttempts ?? 0) + 1;
    const lockedOut = Boolean(state?.lockedOut) || failedAttempts >= this.threshold;
    return {
      state: { lockedOut, failedAttempts },
      expiryInSeconds: lockedOut ? this.durationSeconds : this.counterResetSeconds
    };
  }

  toJSON(): TLockoutPolicyRecord {
    return {
      lockoutEnabled: this.enabled,
      lockoutThreshold: this.threshold,
      lockoutDurationSeconds: this.durationSeconds,
      lockoutCounterResetSeconds: this.counterResetSeconds
    };
  }
}
