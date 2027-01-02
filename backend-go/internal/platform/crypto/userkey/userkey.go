// Package userkey handles the end-to-end key material kept per user: SRP
// credentials, the password-protected private key, and project key wrapping.
package userkey

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"strings"
	"unicode/utf16"

	"github.com/infisical/api/internal/platform/crypto/asymmetric"
	"github.com/infisical/api/internal/platform/crypto/b64"
	"github.com/infisical/api/internal/platform/crypto/kdf"
	"github.com/infisical/api/internal/platform/crypto/srp"
	"github.com/infisical/api/internal/platform/crypto/symmetric"
	"github.com/infisical/api/internal/platform/errutil"
)

// Encryption versions stored in user_encryption_keys.encryptionVersion.
const (
	EncryptionV1 = 1
	EncryptionV2 = 2
)

const (
	protectionKeyBytes  = 32
	projectKeySeedBytes = 16
	v1KeyLength         = 32
)

// SrpKeys is everything stored for a new user's encryption keys.
type SrpKeys struct {
	ProtectedKey           string
	ProtectedKeyIV         string
	ProtectedKeyTag        string
	PublicKey              string
	PlainPrivateKey        string
	EncryptedPrivateKey    string
	EncryptedPrivateKeyIV  string
	EncryptedPrivateKeyTag string
	Salt                   string
	Verifier               string
}

// GenerateSrpKeys builds the SRP verifier and V2 key hierarchy for a user:
// a random key protects the private key, and the Argon2id hash of the
// password protects that key. customKeys, when non-nil, replaces the
// generated asymmetric pair.
func GenerateSrpKeys(email, password string, customKeys *asymmetric.KeyPair) (SrpKeys, error) {
	pair, err := asymmetric.GenerateKeyPair()
	if err != nil {
		return SrpKeys{}, err
	}
	if customKeys != nil {
		if customKeys.PrivateKey != "" {
			pair.PrivateKey = customKeys.PrivateKey
		}
		if customKeys.PublicKey != "" {
			pair.PublicKey = customKeys.PublicKey
		}
	}

	verifier := srp.GenerateVerifier(email, password)
	derivedKey := derivePasswordKey(password, verifier.Salt)

	key := make([]byte, protectionKeyBytes)
	// crypto/rand.Read never returns an error; it aborts the process if the OS source fails.
	_, _ = rand.Read(key)

	encryptedPrivateKey, err := symmetric.EncryptWithBase64Key(pair.PrivateKey, b64.Encode(key))
	if err != nil {
		return SrpKeys{}, err
	}
	protectedKey, err := symmetric.EncryptWithBase64Key(hex.EncodeToString(key), b64.Encode(derivedKey))
	if err != nil {
		return SrpKeys{}, err
	}

	return SrpKeys{
		ProtectedKey:           protectedKey.Ciphertext,
		ProtectedKeyIV:         protectedKey.IV,
		ProtectedKeyTag:        protectedKey.Tag,
		PublicKey:              pair.PublicKey,
		PlainPrivateKey:        pair.PrivateKey,
		EncryptedPrivateKey:    encryptedPrivateKey.Ciphertext,
		EncryptedPrivateKeyIV:  encryptedPrivateKey.IV,
		EncryptedPrivateKeyTag: encryptedPrivateKey.Tag,
		Salt:                   verifier.Salt,
		Verifier:               verifier.Verifier,
	}, nil
}

// EncryptionKeys is the subset of a user_encryption_keys row needed to
// recover the private key. Nullable columns are empty strings when NULL.
type EncryptionKeys struct {
	EncryptionVersion   int
	ProtectedKey        string
	ProtectedKeyIV      string
	ProtectedKeyTag     string
	EncryptedPrivateKey string
	IV                  string
	Tag                 string
	Salt                string
}

// PrivateKey decrypts the user's private key with their password.
func PrivateKey(password string, user EncryptionKeys) (string, error) { //nolint:gocritic // a row of strings, copied once per login
	privateKey := symmetric.Encrypted{Ciphertext: user.EncryptedPrivateKey, IV: user.IV, Tag: user.Tag}

	if user.EncryptionVersion == EncryptionV1 {
		if user.EncryptedPrivateKey == "" || user.IV == "" || user.Tag == "" || user.Salt == "" {
			return "", errutil.BadRequest("User encrypted private key not found")
		}
		return symmetric.DecryptWithRawKey(privateKey, []byte(v1PasswordKey(password)))
	}

	if user.EncryptionVersion == EncryptionV2 && user.ProtectedKey != "" && user.ProtectedKeyIV != "" && user.ProtectedKeyTag != "" {
		if user.Salt == "" || user.EncryptedPrivateKey == "" || user.IV == "" || user.Tag == "" {
			return "", errutil.BadRequest("User encrypted private key not found")
		}

		derivedKey := derivePasswordKey(password, user.Salt)
		protected := symmetric.Encrypted{Ciphertext: user.ProtectedKey, IV: user.ProtectedKeyIV, Tag: user.ProtectedKeyTag}
		keyHex, err := symmetric.DecryptWithRawKey(protected, derivedKey)
		if err != nil {
			return "", err
		}
		key, err := hex.DecodeString(keyHex)
		if err != nil {
			return "", symmetric.ErrInvalidKeyLength
		}
		return symmetric.DecryptWithRawKey(privateKey, key)
	}

	return "", errors.New("GetUserPrivateKey: Encryption version not found")
}

// ProjectKey is a fresh random project key sealed for a recipient.
type ProjectKey struct {
	Nonce      string
	Ciphertext string
}

// BuildProjectKey seals 16 random bytes (as hex text) from privateKey to publicKey.
func BuildProjectKey(privateKey, publicKey string) (ProjectKey, error) {
	seed := make([]byte, projectKeySeedBytes)
	// crypto/rand.Read never returns an error; it aborts the process if the OS source fails.
	_, _ = rand.Read(seed)

	sealed, err := asymmetric.Encrypt(hex.EncodeToString(seed), publicKey, privateKey)
	if err != nil {
		return ProjectKey{}, err
	}
	return ProjectKey{Nonce: sealed.Nonce, Ciphertext: sealed.Ciphertext}, nil
}

// The Argon2 salt is the hex salt string's own bytes, not the bytes it encodes.
func derivePasswordKey(password, saltHex string) []byte {
	return kdf.Argon2id32([]byte(password), []byte(saltHex))
}

// v1PasswordKey stretches the password into the 32-byte V1 key the way the
// original client did: the first 32 UTF-16 code units, left-padded with "0"
// to 32 + (units kept - UTF-8 bytes of the whole password) code units. The
// lengths only agree for ASCII passwords of up to 32 characters; for others
// the key is not 32 bytes and decryption fails, as it does in TS.
func v1PasswordKey(password string) string {
	units := utf16.Encode([]rune(password))
	if len(units) > v1KeyLength {
		units = units[:v1KeyLength]
	}
	targetLength := v1KeyLength + (len(units) - len(password))

	prefix := string(utf16.Decode(units))
	if padding := targetLength - len(units); padding > 0 {
		return strings.Repeat("0", padding) + prefix
	}
	return prefix
}
