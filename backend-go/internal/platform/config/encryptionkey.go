package config

import (
	"encoding/base64"
	"strings"
)

const encryptionKeyBytes = 32

// isBase64EncryptionKey reports whether val is a padded, standard-alphabet base64 256-bit key. A legacy
// ENCRYPTION_KEY is 32 bytes of text and such a key is 44 characters, so no value can be read both ways;
// a lenient decoder would also turn a 43-character or base64url value into 32 bytes.
// TODO(port): crypto owns backend/src/lib/crypto/encryption-key-format.ts; use its check once it lands.
func isBase64EncryptionKey(val string) bool {
	// The decoder skips line breaks, which the TypeScript pattern refuses.
	if val == "" || strings.ContainsAny(val, "\r\n") {
		return false
	}
	decoded, err := base64.StdEncoding.DecodeString(val)
	return err == nil && len(decoded) == encryptionKeyBytes
}

// relabelEncryptionKey moves ENCRYPTION_KEY to ROOT_ENCRYPTION_KEY, the slot read as base64. FIPS always
// reads ENCRYPTION_KEY as a base64 256-bit key; outside FIPS only a value in that format moves.
func (c *Config) relabelEncryptionKey(fipsEnabled bool) {
	c.EncryptionKey, c.RootEncryptionKey = c.envEncryptionKey, c.envRootEncryptionKey
	if !fipsEnabled && !isBase64EncryptionKey(c.envEncryptionKey) {
		return
	}
	c.RootEncryptionKey = c.envEncryptionKey
	c.EncryptionKey = ""
}

// WithFIPS returns the configuration to use once the instance's FIPS setting is known. Load cannot read
// that setting (it lives in the database), so it relabels the encryption key as a non-FIPS instance would.
func (c *Config) WithFIPS(fipsEnabled bool) *Config {
	relabelled := *c
	relabelled.relabelEncryptionKey(fipsEnabled)
	return &relabelled
}

// Original returns the configuration with ENCRYPTION_KEY and ROOT_ENCRYPTION_KEY as the environment set
// them, which root key rotation needs to tell which variable the operator configured.
func (c *Config) Original() *Config {
	original := *c
	original.EncryptionKey, original.RootEncryptionKey = c.envEncryptionKey, c.envRootEncryptionKey
	return &original
}
