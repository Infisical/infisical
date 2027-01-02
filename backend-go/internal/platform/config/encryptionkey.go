package config

import "github.com/infisical/api/internal/platform/crypto/rootkey"

// relabelEncryptionKey moves ENCRYPTION_KEY to ROOT_ENCRYPTION_KEY, the slot read as base64. FIPS always
// reads ENCRYPTION_KEY as a base64 256-bit key; outside FIPS only a value in that format moves.
func (c *Config) relabelEncryptionKey(fipsEnabled bool) {
	c.EncryptionKey, c.RootEncryptionKey = c.envEncryptionKey, c.envRootEncryptionKey
	if !fipsEnabled && !rootkey.IsBase64EncryptionKey(c.envEncryptionKey) {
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
