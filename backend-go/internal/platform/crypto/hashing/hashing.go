// Package hashing holds the non-password hashes of the TS crypto library: the
// deprecated MD5 helper, Postgres-style hashtext for advisory locks, and
// cache key digests.
package hashing

import (
	"crypto/md5" //nolint:gosec // kept for protocols that mandate MD5; blocked in FIPS mode
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"

	"github.com/infisical/api/internal/platform/crypto/cryptoerr"
	"github.com/infisical/api/internal/platform/crypto/fips"
)

type DigestType string

const (
	DigestHex    DigestType = "hex"
	DigestBase64 DigestType = "base64"
)

// MD5 is refused in FIPS mode.
//
// Deprecated: MD5 is broken; use it only where an external protocol requires it.
func MD5(message string, digest DigestType) (string, error) {
	fipsEnabled, err := fips.Enabled()
	if err != nil {
		return "", err
	}
	if fipsEnabled {
		return "", cryptoerr.New("MD5 is not supported in FIPS mode of operation")
	}

	sum := md5.Sum([]byte(message)) //nolint:gosec // see import
	if digest == DigestBase64 {
		return base64.StdEncoding.EncodeToString(sum[:]), nil
	}
	return hex.EncodeToString(sum[:]), nil
}

// HashText maps a string to a signed 32-bit number for advisory lock keys.
// The values must match the TS backend's while both run against one database.
func HashText(text string) int32 {
	var result uint32
	for i := 0; i < len(text); i++ {
		result = ((result << 5) + result) ^ uint32(text[i])
	}
	return int32(result)
}

// PgAdvisoryLockHashText is HashText folded into the non-negative int4 range.
func PgAdvisoryLockHashText(text string) int64 {
	hash := int64(HashText(text))
	if hash < 0 {
		hash = -hash
	}
	return hash % (1 << 31)
}

// CacheKeyFromBytes is the unpadded base64url SHA-256 of data.
func CacheKeyFromBytes(data []byte) string {
	sum := sha256.Sum256(data)
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

// CacheKeyFromJSON digests the JSON text of a value the caller has already
// serialized the way JSON.stringify would (same key order, no whitespace).
func CacheKeyFromJSON(jsonText json.RawMessage) string {
	return CacheKeyFromBytes(jsonText)
}
