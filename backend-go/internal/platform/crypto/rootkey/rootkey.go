// Package rootkey encrypts and decrypts with the instance root encryption key
// from the environment: ROOT_ENCRYPTION_KEY (base64, 256-bit) or the older
// ENCRYPTION_KEY (text used byte for byte). It also holds the legacy key
// material snapshot that keeps pre-KMS rows readable across key relabels.
package rootkey

import (
	"encoding/base64"
	"sync"

	"github.com/infisical/api/internal/platform/crypto/cryptoerr"
	"github.com/infisical/api/internal/platform/crypto/symmetric"
)

// Key encodings as stored in the "keyEncoding" / "encoding" columns.
const (
	EncodingUTF8   = "utf8"
	EncodingBase64 = "base64"
)

// Keys is the pair of environment key variables. An empty string means unset.
type Keys struct {
	EncryptionKey     string
	RootEncryptionKey string
}

func (k Keys) hasAnyKey() bool {
	return k.EncryptionKey != "" || k.RootEncryptionKey != ""
}

// IsBase64EncryptionKey reports whether value is padded standard base64 that
// decodes to exactly 32 bytes, the form ROOT_ENCRYPTION_KEY requires.
func IsBase64EncryptionKey(value string) bool {
	if value == "" {
		return false
	}
	// The round trip rejects the line breaks Go's decoder skips.
	decoded, err := base64.StdEncoding.Strict().DecodeString(value)
	return err == nil && len(decoded) == 32 && base64.StdEncoding.EncodeToString(decoded) == value
}

// RelabelEncryptionKeyEnv moves ENCRYPTION_KEY into ROOT_ENCRYPTION_KEY when
// it can only work there: always in FIPS mode, and otherwise when it is a
// base64 256-bit key (read as text it would be 44 bytes, not an AES key). The
// move overwrites any ROOT_ENCRYPTION_KEY already set, including with nothing.
func RelabelEncryptionKeyEnv(keys Keys, fipsEnabled bool) Keys {
	if !fipsEnabled && !IsBase64EncryptionKey(keys.EncryptionKey) {
		return keys
	}
	return Keys{RootEncryptionKey: keys.EncryptionKey}
}

// LegacyMaterial is the env key material snapshotted into the database for the
// pre-KMS tables. Current is what writes use; Original is the pre-relabel
// value, kept only so rows written under it still decrypt.
type LegacyMaterial struct {
	Current  Keys
	Original *Keys
}

// Encrypted is a root-key ciphertext together with the columns describing it.
type Encrypted struct {
	IV         string
	Tag        string
	Ciphertext string
	Algorithm  string
	Encoding   string
}

// Cipher encrypts with the root key. The zero value is not usable; call New.
type Cipher struct {
	config Keys
	env    Keys

	mu     sync.RWMutex
	legacy *LegacyMaterial
}

// New builds a Cipher. config is the validated application config (already
// relabelled for FIPS); env is the raw ROOT_ENCRYPTION_KEY / ENCRYPTION_KEY
// process environment, which decryption falls back to when config has no key.
func New(config, env Keys) *Cipher {
	return &Cipher{config: config, env: env}
}

func (c *Cipher) SetLegacyMaterial(material LegacyMaterial) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.legacy = &material
}

func (c *Cipher) ResetLegacyMaterial() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.legacy = nil
}

// LegacyMaterial returns the loaded snapshot, or nil before one is loaded.
func (c *Cipher) LegacyMaterial() *LegacyMaterial {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.legacy == nil {
		return nil
	}
	material := *c.legacy
	return &material
}

// LegacyDecryptionCandidates lists the key sets to try, current first. It is
// empty when no snapshot is loaded, in which case callers use the environment.
func (c *Cipher) LegacyDecryptionCandidates() []Keys {
	material := c.LegacyMaterial()
	if material == nil {
		return nil
	}

	var candidates []Keys
	if material.Current.hasAnyKey() {
		candidates = append(candidates, material.Current)
	}
	if material.Original != nil && material.Original.hasAnyKey() && *material.Original != material.Current {
		candidates = append(candidates, *material.Original)
	}
	return candidates
}

// LegacyEncryptionSnapshot is the key set writes must use, or nil when the
// environment should be used instead.
func (c *Cipher) LegacyEncryptionSnapshot() *Keys {
	material := c.LegacyMaterial()
	if material == nil || !material.Current.hasAnyKey() {
		return nil
	}
	return &material.Current
}

// Encrypt uses the legacy snapshot when one is loaded, so an ENCRYPTION_KEY
// rotation cannot strand the rows it writes, and the config otherwise.
func (c *Cipher) Encrypt(data string) (Encrypted, error) {
	return c.EncryptWith(data, nil)
}

// EncryptWith is Encrypt with an explicit key set standing in for the config,
// for migrations and early boot. The legacy snapshot still takes precedence.
func (c *Cipher) EncryptWith(data string, override *Keys) (Encrypted, error) {
	keys := c.config
	if override != nil {
		keys = *override
	}
	if snapshot := c.LegacyEncryptionSnapshot(); snapshot != nil {
		keys = *snapshot
	}

	if !keys.hasAnyKey() {
		return Encrypted{}, cryptoerr.New("Tried to encrypt with instance root encryption key, but no root encryption key is set.")
	}

	if keys.RootEncryptionKey != "" {
		enc, err := symmetric.EncryptWithBase64Key(data, keys.RootEncryptionKey)
		if err != nil {
			return Encrypted{}, err
		}
		return Encrypted{IV: enc.IV, Tag: enc.Tag, Ciphertext: enc.Ciphertext, Algorithm: symmetric.Algorithm, Encoding: EncodingBase64}, nil
	}

	enc, err := symmetric.EncryptWithRawKey(data, []byte(keys.EncryptionKey))
	if err != nil {
		return Encrypted{}, err
	}
	return Encrypted{IV: enc.IV, Tag: enc.Tag, Ciphertext: enc.Ciphertext, Algorithm: symmetric.Algorithm, Encoding: EncodingUTF8}, nil
}

// Decrypt tries each candidate key set and returns the last failure when none
// of them decrypts the value.
func (c *Cipher) Decrypt(enc symmetric.Encrypted, keyEncoding string) (string, error) {
	candidates := c.LegacyDecryptionCandidates()
	if len(candidates) == 0 {
		env := RelabelEncryptionKeyEnv(c.env, false)
		fallback := c.config
		if fallback.RootEncryptionKey == "" {
			fallback.RootEncryptionKey = env.RootEncryptionKey
		}
		if fallback.EncryptionKey == "" {
			fallback.EncryptionKey = env.EncryptionKey
		}
		candidates = []Keys{fallback}
	}

	hasKey := false
	for _, candidate := range candidates {
		hasKey = hasKey || candidate.hasAnyKey()
	}
	if !hasKey {
		return "", cryptoerr.New("Tried to decrypt with instance root encryption key, but no root encryption key is set.")
	}

	var lastErr error
	for _, candidate := range candidates {
		plaintext, err := DecryptWithKeys(enc, keyEncoding, candidate)
		if err == nil {
			return plaintext, nil
		}
		lastErr = err
	}
	return "", lastErr
}

// DecryptWithKeys decrypts with one key set: the root key for base64-encoded
// rows, the text key for utf8-encoded rows.
func DecryptWithKeys(enc symmetric.Encrypted, keyEncoding string, keys Keys) (string, error) {
	if keys.RootEncryptionKey != "" && keyEncoding == EncodingBase64 {
		return symmetric.DecryptWithBase64Key(enc, keys.RootEncryptionKey)
	}
	if keys.EncryptionKey != "" && keyEncoding == EncodingUTF8 {
		return symmetric.DecryptWithRawKey(enc, []byte(keys.EncryptionKey))
	}
	return "", cryptoerr.New("Missing both encryption keys")
}
