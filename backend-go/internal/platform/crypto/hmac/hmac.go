// Package hmac generates and verifies RFC 2104 message authentication codes
// for KMS HMAC keys.
package hmac

import (
	stdhmac "crypto/hmac"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // HMAC-SHA1 is offered for interoperability (TOTP, legacy webhooks)
	"crypto/sha256"
	"crypto/sha512"
	"hash"

	"github.com/infisical/api/internal/platform/errutil"
)

type Algorithm string

const (
	SHA1   Algorithm = "HMAC_SHA_1"
	SHA224 Algorithm = "HMAC_SHA_224"
	SHA256 Algorithm = "HMAC_SHA_256"
	SHA384 Algorithm = "HMAC_SHA_384"
	SHA512 Algorithm = "HMAC_SHA_512"
)

// Algorithms lists every supported algorithm in API enum order.
var Algorithms = []Algorithm{SHA1, SHA224, SHA256, SHA384, SHA512}

// Service computes MACs for one algorithm.
type Service struct {
	newHash       func() hash.Hash
	keyByteLength int
}

// New rejects an algorithm outside Algorithms with a 400.
func New(algorithm Algorithm) (*Service, error) {
	switch algorithm {
	case SHA1:
		return &Service{newHash: sha1.New, keyByteLength: 20}, nil
	case SHA224:
		return &Service{newHash: sha256.New224, keyByteLength: 28}, nil
	case SHA256:
		return &Service{newHash: sha256.New, keyByteLength: 32}, nil
	case SHA384:
		return &Service{newHash: sha512.New384, keyByteLength: 48}, nil
	case SHA512:
		return &Service{newHash: sha512.New, keyByteLength: 64}, nil
	default:
		return nil, errutil.BadRequest("Unsupported HMAC algorithm: %s", string(algorithm))
	}
}

func (s *Service) GenerateMAC(data, key []byte) []byte {
	mac := stdhmac.New(s.newHash, key)
	mac.Write(data)
	return mac.Sum(nil)
}

// VerifyMAC compares in constant time; a MAC of the wrong length never matches.
func (s *Service) VerifyMAC(data, mac, key []byte) bool {
	return stdhmac.Equal(s.GenerateMAC(data, key), mac)
}

// GenerateKeyMaterial returns a random key as long as the hash output.
func (s *Service) GenerateKeyMaterial() []byte {
	key := make([]byte, s.keyByteLength)
	// crypto/rand.Read never returns an error; it aborts the process if the OS source fails.
	_, _ = rand.Read(key)
	return key
}

func (s *Service) KeyByteLength() int {
	return s.keyByteLength
}
