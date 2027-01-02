package models

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"regexp"
)

const (
	kekLabelDomain = "infisical:kek-fingerprint:v1"
	fipsKeyHint    = "You can generate a 256-bit key using the following command: `openssl rand -base64 32`"
)

// EncryptionKeyEnv is the two environment variables that can hold the instance encryption key.
type EncryptionKeyEnv struct {
	EncryptionKey     string
	RootEncryptionKey string
}

// InstanceEncryptionKey is the env key (KEK) that wraps the root key under the software strategy.
type InstanceEncryptionKey struct {
	bytes []byte
}

var paddedBase64 = regexp.MustCompile(`^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$`)

func isBase64(value string) bool { return paddedBase64.MatchString(value) }

// IsBase64EncryptionKey reports whether a value is a padded, standard-alphabet
// base64 256-bit key. A legacy ENCRYPTION_KEY is 32 bytes of text and such a
// key is 44 characters, so no value can be read both ways.
func IsBase64EncryptionKey(value string) bool {
	if value == "" || !isBase64(value) {
		return false
	}
	decoded, err := base64.StdEncoding.DecodeString(value)
	return err == nil && len(decoded) == 32
}

// RelabelEncryptionKeyEnv moves a base64 ENCRYPTION_KEY (always, under FIPS)
// to ROOT_ENCRYPTION_KEY, replacing whatever was there.
func RelabelEncryptionKeyEnv(env EncryptionKeyEnv, fipsEnabled bool) EncryptionKeyEnv {
	if !fipsEnabled && !IsBase64EncryptionKey(env.EncryptionKey) {
		return env
	}
	return EncryptionKeyEnv{RootEncryptionKey: env.EncryptionKey}
}

// InstanceEncryptionKeyFromEnv is the only copy of the rule that turns the env
// into key bytes: a rotation predicts the key a booting instance will compute
// from the value it hands the operator.
func InstanceEncryptionKeyFromEnv(env EncryptionKeyEnv) (*InstanceEncryptionKey, error) {
	value := env.EncryptionKey
	if value == "" {
		value = env.RootEncryptionKey
	}
	if value == "" {
		return nil, ruleViolation("Instance encryption key not found. Did you set the ENCRYPTION_KEY environment variable?")
	}
	var key []byte
	if env.EncryptionKey != "" && !IsBase64EncryptionKey(env.EncryptionKey) {
		key = []byte(value)
	} else {
		// Node decodes base64 leniently; anything a strict decoder refuses cannot be 32 bytes anyway.
		key, _ = base64.StdEncoding.DecodeString(value)
	}
	if len(key) != 32 {
		return nil, ruleViolation("The configured encryption key resolves to %d bytes, but 32 are required. Generate a 256-bit key with 'openssl rand -base64 32'.", len(key))
	}
	return &InstanceEncryptionKey{bytes: key}, nil
}

// InstanceEncryptionKeyFromRotationValue reads a rotation's value the way the
// operator will set it: as ENCRYPTION_KEY, in every mode.
func InstanceEncryptionKeyFromRotationValue(value string) (*InstanceEncryptionKey, error) {
	return InstanceEncryptionKeyFromEnv(EncryptionKeyEnv{EncryptionKey: value})
}

// AssertEncryptionKeyConfigured is what a boot on the software strategy needs.
func AssertEncryptionKeyConfigured(env EncryptionKeyEnv, fipsEnabled bool) error {
	if fipsEnabled {
		key := env.EncryptionKey
		if key == "" {
			key = env.RootEncryptionKey
		}
		if key == "" {
			return ruleViolation("FIPS mode is enabled, but the ENCRYPTION_KEY environment variable is not set.\n%s", fipsKeyHint)
		}
		if !isBase64(key) {
			return ruleViolation("FIPS mode is enabled, but the ENCRYPTION_KEY environment variable is not a base64 encoded 256-bit key.\n%s", fipsKeyHint)
		}
		if decoded, _ := base64.StdEncoding.DecodeString(key); len(decoded)*8 != 256 {
			return ruleViolation("FIPS mode is enabled, but the ENCRYPTION_KEY environment variable is not a 256-bit key.\n%s", fipsKeyHint)
		}
	}
	if env.RootEncryptionKey == "" && env.EncryptionKey == "" {
		return ruleViolation("Root KMS encryption strategy is set to software. Please set the ENCRYPTION_KEY environment variable and restart your deployment.\nYou can enable HSM encryption in the Server Console.")
	}
	return nil
}

func AssertEncryptionKeyConfiguredForSwitch(env EncryptionKeyEnv) error {
	if env.RootEncryptionKey == "" && env.EncryptionKey == "" {
		return ruleViolation("Root KMS encryption strategy is set to software. Please set the ENCRYPTION_KEY environment variable and restart your deployment before trying to update the encryption strategy to software mode.")
	}
	return nil
}

// Label is a truncated SHA-256 of the key, only for matching a restored dump
// to an archived key. It is not reversible, so it is safe to log and expose.
func (k *InstanceEncryptionKey) Label() string {
	h := sha256.New()
	h.Write([]byte(kekLabelDomain))
	h.Write(k.bytes)
	return hex.EncodeToString(h.Sum(nil))[:32]
}

func (k *InstanceEncryptionKey) WrapRootKey(rootKey *RootKey) ([]byte, error) {
	return aesGCMEncrypt(rootKey.ExportForWrapping(), k.bytes)
}

func (k *InstanceEncryptionKey) UnwrapRootKey(encryptedRootKey []byte) (*RootKey, error) {
	plain, err := aesGCMDecrypt(encryptedRootKey, k.bytes)
	if err != nil {
		return nil, err
	}
	return RootKeyFromBytes(plain), nil
}
