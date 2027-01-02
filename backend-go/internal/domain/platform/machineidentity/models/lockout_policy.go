package models

// LockoutPolicyRecord is the lockout columns of an auth method row.
type LockoutPolicyRecord struct {
	Enabled             bool
	Threshold           int64
	DurationSeconds     int64
	CounterResetSeconds int64
}

// LockoutState is what the lockout cache holds for one identity, auth method
// and slug (UA client ID, LDAP username). Frozen JSON shape: pods of the
// previous release read it.
type LockoutState struct {
	LockedOut      bool  `json:"lockedOut"`
	FailedAttempts int64 `json:"failedAttempts"`
}

// LockoutPolicy is Universal Auth's and LDAP's failed-login lockout. It only
// answers questions about a state and computes the next one.
type LockoutPolicy struct{ r LockoutPolicyRecord }

func RestoreLockoutPolicy(r LockoutPolicyRecord) LockoutPolicy { return LockoutPolicy{r: r} }

func (p LockoutPolicy) IsEnabled() bool             { return p.r.Enabled }
func (p LockoutPolicy) Record() LockoutPolicyRecord { return p.r }

// Refuses is checked before verifying credentials. A lockout recorded while the
// policy was on stops counting once it is off. state is nil when none is cached.
func (p LockoutPolicy) Refuses(state *LockoutState) bool {
	return p.r.Enabled && state != nil && state.LockedOut
}

// RecordFailure returns the state after one more failed attempt and how long to
// keep it: the lockout duration once locked, else the counter's reset window.
// Call it under the lockout lock on a state read under it.
func (p LockoutPolicy) RecordFailure(state *LockoutState) (next LockoutState, expirySeconds int64) {
	if state != nil {
		next = *state
	}
	next.FailedAttempts++
	next.LockedOut = next.LockedOut || next.FailedAttempts >= p.r.Threshold
	if next.LockedOut {
		return next, p.r.DurationSeconds
	}
	return next, p.r.CounterResetSeconds
}
