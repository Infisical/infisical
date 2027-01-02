package models

import (
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

const mfaLockDelayInterval = 5

var mfaLockDelays = []time.Duration{5 * time.Minute, 30 * time.Minute, 60 * time.Minute}

// Email is empty for an account without an address.
func (u *User) Email() string {
	if u.rec.Email == nil {
		return ""
	}
	return *u.rec.Email
}

func (u *User) Username() string { return u.rec.Username }

// IsPermanentlyLocked is a lock only the unlock email or a password reset lifts.
func (u *User) IsPermanentlyLocked() bool { return u.rec.IsLocked != nil && *u.rec.IsLocked }

// EnableMfa turns on the account's own MFA with the method the sign-in opens on.
func (u *User) EnableMfa(method string) error {
	if u.Email() == "" || u.IsMfaEnabled() {
		return errMfaRequest("Failed to enable MFA")
	}
	enabled := true
	u.rec.IsMfaEnabled, u.rec.SelectedMfaMethod = &enabled, &method
	return nil
}

func (u *User) DisableMfa() {
	disabled := false
	u.rec.IsMfaEnabled = &disabled
}

func (u *User) SelectMfaMethod(method string) { u.rec.SelectedMfaMethod = &method }

// EscalateMfaLock runs after a failed MFA attempt was counted: every fifth failure adds a growing
// delay, and past the last delay the account locks until it is unlocked. It reports whether the
// lock columns changed.
func (u *User) EscalateMfaLock(now time.Time) bool {
	attempts := 0
	if u.rec.ConsecutiveFailedMfaAttempts != nil {
		attempts = *u.rec.ConsecutiveFailedMfaAttempts
	}
	if attempts == 0 {
		return false
	}
	if attempts >= mfaLockDelayInterval*(len(mfaLockDelays)+1) {
		locked := true
		u.rec.IsLocked, u.rec.TemporaryLockDateEnd = &locked, nil
		return true
	}
	if attempts%mfaLockDelayInterval != 0 {
		return false
	}
	until := now.Add(mfaLockDelays[attempts/mfaLockDelayInterval-1])
	u.rec.TemporaryLockDateEnd = &until
	return true
}

func errMfaRequest(name string) error {
	return errutil.BadRequest("The request is invalid").WithName(name)
}
