// Package fips holds the process-wide FIPS mode switch. The mode is decided
// once at boot and every FIPS-dependent primitive (asymmetric encryption,
// password hashing, MD5) reads it from here.
package fips

import (
	"context"
	"sync"

	"github.com/infisical/api/internal/platform/crypto/cryptoerr"
)

var state struct {
	mu          sync.RWMutex
	initialized bool
	enabled     bool
}

// SettingReader returns the FIPS flag persisted in the super admin row, or
// nil when the instance has never stored one (a fresh deployment).
type SettingReader func(ctx context.Context) (*bool, error)

// Initialize decides the FIPS mode. envFipsEnabled is FIPS_ENABLED == "true".
// The persisted setting is only read when the environment asks for FIPS, so a
// non-FIPS boot never touches the database. A second call returns the mode
// already decided.
func Initialize(ctx context.Context, envFipsEnabled bool, readSetting SettingReader) (bool, error) {
	state.mu.Lock()
	defer state.mu.Unlock()

	if state.initialized {
		return state.enabled, nil
	}

	enabled := false
	if envFipsEnabled {
		persisted, err := readSetting(ctx)
		if err != nil {
			return false, err
		}
		enabled = persisted == nil || *persisted
	}

	state.enabled = enabled
	state.initialized = true
	return enabled, nil
}

func Enabled() (bool, error) {
	state.mu.RLock()
	defer state.mu.RUnlock()

	if !state.initialized {
		return false, cryptoerr.New("Internal cryptography module is not initialized")
	}
	return state.enabled, nil
}

func VerifyLicense(isFipsLicensed, isDevelopmentMode bool) error {
	enabled, err := Enabled()
	if err != nil {
		return err
	}
	if !isDevelopmentMode && enabled && !isFipsLicensed {
		return cryptoerr.New("FIPS mode is enabled but your license does not include FIPS support. Please contact support.")
	}
	return nil
}

// SetForTest forces the mode without going through Initialize.
func SetForTest(enabled bool) {
	state.mu.Lock()
	defer state.mu.Unlock()
	state.initialized = true
	state.enabled = enabled
}

// ResetForTest returns the package to its uninitialized state.
func ResetForTest() {
	state.mu.Lock()
	defer state.mu.Unlock()
	state.initialized = false
	state.enabled = false
}
