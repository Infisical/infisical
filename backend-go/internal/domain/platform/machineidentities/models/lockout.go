package models

// LockoutRecord is the failed-login lockout settings Universal Auth and LDAP store.
type LockoutRecord struct {
	Enabled             bool
	Threshold           int
	DurationSeconds     int
	CounterResetSeconds int
}

// LockoutState is what the lockout cache holds for one identity, auth method and slug (UA client
// ID, LDAP username). The JSON shape is frozen: pods of the previous release read it.
type LockoutState struct {
	LockedOut      bool `json:"lockedOut"`
	FailedAttempts int  `json:"failedAttempts"`
}

// LockoutPolicy answers questions about a lockout state and computes the next one.
type LockoutPolicy struct {
	rec LockoutRecord
}

func RestoreLockoutPolicy(rec LockoutRecord) LockoutPolicy { return LockoutPolicy{rec: rec} }

func (p LockoutPolicy) Record() LockoutRecord { return p.rec }
func (p LockoutPolicy) IsEnabled() bool       { return p.rec.Enabled }

// Refuses is checked before verifying credentials. A lockout recorded while the policy was on
// stops counting once it is off.
func (p LockoutPolicy) Refuses(state *LockoutState) bool {
	return p.rec.Enabled && state != nil && state.LockedOut
}

// RecordFailure returns the state after one more failed attempt and how long to keep it: the
// lockout duration once locked, else the counter's reset window.
func (p LockoutPolicy) RecordFailure(state *LockoutState) (next LockoutState, expirySeconds int) {
	if state != nil {
		next = *state
	}
	next.FailedAttempts++
	next.LockedOut = next.LockedOut || next.FailedAttempts >= p.rec.Threshold
	if next.LockedOut {
		return next, p.rec.DurationSeconds
	}
	return next, p.rec.CounterResetSeconds
}
