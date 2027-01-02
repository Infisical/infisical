// Package kem implements ML-KEM (FIPS 203) key encapsulation for KMS keys,
// and a key-wrapping envelope built on it.
//
// A wrapped key is
//
//	version (1) || algorithm id (1) || KEM ciphertext || IV (12) || GCM tag (16) || AES-256-GCM ciphertext
//
// where the AES key is HKDF-SHA256(shared secret, salt = KEM ciphertext,
// info = "infisical-kms-ml-kem-wrap-v1:<algorithm>") and the first two fields
// plus the KEM ciphertext are authenticated as additional data.
//
// Lattice operations run in the PQC OpenSSL binary rather than crypto/mlkem:
// the standard library has no ML-KEM-512 and cannot load the expanded-key
// PKCS#8 form that imported keys may use.
package kem

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"regexp"
	"slices"

	"github.com/infisical/api/internal/platform/crypto/pqcopenssl"
	"github.com/infisical/api/internal/platform/errutil"
)

type Algorithm string

const (
	MLKEM512  Algorithm = "ML_KEM_512"
	MLKEM768  Algorithm = "ML_KEM_768"
	MLKEM1024 Algorithm = "ML_KEM_1024"
)

const (
	sharedSecretBytes = 32
	seedBytes         = 64
	wrapVersion       = 0x01
	wrapHeaderBytes   = 2
	wrapIVBytes       = 12
	wrapTagBytes      = 16
	wrapKEKBytes      = 32
	wrapInfoPrefix    = "infisical-kms-ml-kem-wrap-v1:"
)

// Limits request schemas enforce on KEM inputs.
const (
	MaxCiphertextBytes    = 1568
	MaxWrapPlaintextBytes = 64 * 1024
	MaxWrappedKeyBytes    = wrapHeaderBytes + MaxCiphertextBytes + wrapIVBytes + wrapTagBytes + MaxWrapPlaintextBytes
)

type parameters struct {
	opensslName      string
	oidHex           string
	wrapAlgorithmID  byte
	ciphertextBytes  int
	publicKeyBytes   int
	expandedKeyBytes int
}

var parametersByAlgorithm = map[Algorithm]parameters{
	MLKEM512:  {opensslName: "ML-KEM-512", oidHex: "608648016503040401", wrapAlgorithmID: 1, ciphertextBytes: 768, publicKeyBytes: 800, expandedKeyBytes: 1632},
	MLKEM768:  {opensslName: "ML-KEM-768", oidHex: "608648016503040402", wrapAlgorithmID: 2, ciphertextBytes: 1088, publicKeyBytes: 1184, expandedKeyBytes: 2400},
	MLKEM1024: {opensslName: "ML-KEM-1024", oidHex: "608648016503040403", wrapAlgorithmID: 3, ciphertextBytes: 1568, publicKeyBytes: 1568, expandedKeyBytes: 3168},
}

var algorithmByOID = map[string]Algorithm{
	parametersByAlgorithm[MLKEM512].oidHex:  MLKEM512,
	parametersByAlgorithm[MLKEM768].oidHex:  MLKEM768,
	parametersByAlgorithm[MLKEM1024].oidHex: MLKEM1024,
}

func IsAlgorithm(algorithm string) bool {
	_, ok := parametersByAlgorithm[Algorithm(algorithm)]
	return ok
}

// PrivateKeyInvalidError is an imported private key that is not a canonical
// ML-KEM PKCS#8 key of the declared algorithm. Callers map it to a 400.
type PrivateKeyInvalidError struct {
	Message string
}

func (e *PrivateKeyInvalidError) Error() string { return e.Message }

const privateKeyInvalidMessage = "Invalid private key material. Provide an ML-KEM private key in RFC 9935 PKCS#8 DER format (seed, expandedKey, or both)."

func errPrivateKeyInvalid() error {
	return &PrivateKeyInvalidError{Message: privateKeyInvalidMessage}
}

// ErrWrappedKeyInvalid covers every reason a wrapped key does not open: wrong
// size, wrong version or algorithm, or failed authentication. One error for
// all of them keeps the envelope from acting as a decryption oracle.
var ErrWrappedKeyInvalid = errors.New("The wrapped key could not be unwrapped with this key.") //nolint:staticcheck // user-facing message shared with the TS backend

// Service performs ML-KEM operations for one parameter set.
type Service struct {
	algorithm Algorithm
	params    parameters
}

func New(algorithm Algorithm) (*Service, error) {
	params, ok := parametersByAlgorithm[algorithm]
	if !ok {
		return nil, fmt.Errorf("unsupported KEM algorithm: %s", algorithm)
	}
	return &Service{algorithm: algorithm, params: params}, nil
}

// GeneratePrivateKey returns a PKCS#8 DER private key.
func (s *Service) GeneratePrivateKey(ctx context.Context) ([]byte, error) {
	return pqcopenssl.GenerateKey(ctx, s.params.opensslName)
}

// PublicKey returns the SPKI DER public key of a PKCS#8 DER private key.
func (s *Service) PublicKey(ctx context.Context, privateKey []byte) ([]byte, error) {
	return pqcopenssl.DerivePublicKey(ctx, privateKey)
}

var (
	environmentFailure = regexp.MustCompile(`(?i)cannot open shared object|symbol lookup error|fetch failed|unable to load provider|algorithm .* not found`)
	keyDecodeFailure   = regexp.MustCompile(`(?i)could not find private key|invalid key|unable to load|error reading|asn1|decoding|bad `)
)

// isKeyDecodeFailure tells a key OpenSSL refused from a broken OpenSSL
// installation, which must surface as a server error instead.
func isKeyDecodeFailure(err *pqcopenssl.ExitError) bool {
	if err.Code == 126 || err.Code == 127 {
		return false
	}
	if environmentFailure.MatchString(err.Stderr) {
		return false
	}
	return keyDecodeFailure.MatchString(err.Stderr)
}

// ValidatePrivateKey checks imported key material: canonical PKCS#8, the
// declared parameter set, a well-formed inner key, and an embedded public key
// (if any) that belongs to the private key.
func (s *Service) ValidatePrivateKey(ctx context.Context, privateKey []byte) error {
	parsed, ok := parsePKCS8(privateKey)
	if !ok {
		return errPrivateKeyInvalid()
	}
	if parsed.algorithm != s.algorithm {
		return &PrivateKeyInvalidError{Message: fmt.Sprintf(
			"Key material does not match the declared algorithm. Expected %s but the key is %s.",
			s.params.opensslName, parametersByAlgorithm[parsed.algorithm].opensslName,
		)}
	}
	if !isValidInnerKey(parsed.innerKey, s.params.expandedKeyBytes) {
		return errPrivateKeyInvalid()
	}
	if parsed.embeddedPublicKey != nil && len(parsed.embeddedPublicKey) != s.params.publicKeyBytes {
		return errPrivateKeyInvalid()
	}

	derivedSPKI, err := pqcopenssl.DerivePublicKey(ctx, privateKey)
	if err != nil {
		var exitErr *pqcopenssl.ExitError
		if errors.As(err, &exitErr) && isKeyDecodeFailure(exitErr) {
			return errPrivateKeyInvalid()
		}
		return err
	}

	if parsed.embeddedPublicKey != nil {
		derived, ok := rawPublicKeyFromSPKI(derivedSPKI)
		if !ok || !bytes.Equal(derived, parsed.embeddedPublicKey) {
			return &PrivateKeyInvalidError{Message: "Invalid private key material. The embedded ML-KEM public key does not match the private key."}
		}
	}
	return nil
}

// Encapsulate generates a shared secret and its ciphertext for a public key.
func (s *Service) Encapsulate(ctx context.Context, publicKey []byte) (pqcopenssl.Encapsulated, error) {
	result, err := pqcopenssl.Encapsulate(ctx, publicKey)
	if err != nil {
		return pqcopenssl.Encapsulated{}, err
	}
	if len(result.Ciphertext) != s.params.ciphertextBytes || len(result.SharedSecret) != sharedSecretBytes {
		return pqcopenssl.Encapsulated{}, fmt.Errorf(
			"unexpected ML-KEM encapsulation output size for %s: ciphertext=%d, sharedSecret=%d",
			s.algorithm, len(result.Ciphertext), len(result.SharedSecret),
		)
	}
	return result, nil
}

// Decapsulate recovers the shared secret. ML-KEM rejects implicitly: a
// ciphertext of the right length made for another key yields a different
// secret, not an error.
func (s *Service) Decapsulate(ctx context.Context, privateKey, ciphertext []byte) ([]byte, error) {
	if len(ciphertext) != s.params.ciphertextBytes {
		return nil, errutil.BadRequest(
			"Invalid ciphertext length for %s. Expected %d bytes, got %d.",
			s.params.opensslName, s.params.ciphertextBytes, len(ciphertext),
		)
	}
	sharedSecret, err := pqcopenssl.Decapsulate(ctx, privateKey, ciphertext)
	if err != nil {
		return nil, err
	}
	if len(sharedSecret) != sharedSecretBytes {
		return nil, fmt.Errorf("unexpected ML-KEM decapsulation output size for %s: sharedSecret=%d", s.algorithm, len(sharedSecret))
	}
	return sharedSecret, nil
}

// WrapKey seals plaintext (1 byte to 64 KiB) to a public key.
func (s *Service) WrapKey(ctx context.Context, publicKey, plaintext []byte) ([]byte, error) {
	if len(plaintext) == 0 {
		return nil, errutil.BadRequest("Plaintext to wrap cannot be empty.")
	}
	if len(plaintext) > MaxWrapPlaintextBytes {
		return nil, errutil.BadRequest("Plaintext to wrap cannot exceed %d bytes.", MaxWrapPlaintextBytes)
	}

	encapsulated, err := s.Encapsulate(ctx, publicKey)
	if err != nil {
		return nil, err
	}
	aead, err := s.wrapCipher(encapsulated.SharedSecret, encapsulated.Ciphertext)
	if err != nil {
		return nil, err
	}

	header := []byte{wrapVersion, s.params.wrapAlgorithmID}
	associatedData := slices.Concat(header, encapsulated.Ciphertext)
	iv := make([]byte, wrapIVBytes)
	// crypto/rand.Read never returns an error; it aborts the process if the OS source fails.
	_, _ = rand.Read(iv)

	sealed := aead.Seal(nil, iv, plaintext, associatedData)
	encrypted, tag := sealed[:len(plaintext)], sealed[len(plaintext):]

	wrapped := make([]byte, 0, len(associatedData)+wrapIVBytes+len(sealed))
	wrapped = append(wrapped, associatedData...)
	wrapped = append(wrapped, iv...)
	wrapped = append(wrapped, tag...)
	return append(wrapped, encrypted...), nil
}

// UnwrapKey opens a key sealed by WrapKey.
func (s *Service) UnwrapKey(ctx context.Context, privateKey, wrappedKey []byte) ([]byte, error) {
	overhead := wrapHeaderBytes + s.params.ciphertextBytes + wrapIVBytes + wrapTagBytes
	if len(wrappedKey) < overhead+1 || len(wrappedKey) > overhead+MaxWrapPlaintextBytes {
		return nil, ErrWrappedKeyInvalid
	}
	if wrappedKey[0] != wrapVersion || wrappedKey[1] != s.params.wrapAlgorithmID {
		return nil, ErrWrappedKeyInvalid
	}

	ciphertextEnd := wrapHeaderBytes + s.params.ciphertextBytes
	ivEnd := ciphertextEnd + wrapIVBytes
	tagEnd := ivEnd + wrapTagBytes

	associatedData := wrappedKey[:ciphertextEnd]
	kemCiphertext := wrappedKey[wrapHeaderBytes:ciphertextEnd]
	iv := wrappedKey[ciphertextEnd:ivEnd]
	tag := wrappedKey[ivEnd:tagEnd]
	encrypted := wrappedKey[tagEnd:]

	sharedSecret, err := s.Decapsulate(ctx, privateKey, kemCiphertext)
	if err != nil {
		return nil, err
	}
	aead, err := s.wrapCipher(sharedSecret, kemCiphertext)
	if err != nil {
		return nil, err
	}

	sealed := make([]byte, 0, len(encrypted)+len(tag))
	sealed = append(sealed, encrypted...)
	sealed = append(sealed, tag...)
	plaintext, err := aead.Open(nil, iv, sealed, associatedData)
	if err != nil {
		return nil, fmt.Errorf("%w", ErrWrappedKeyInvalid)
	}
	return plaintext, nil
}

func (s *Service) wrapCipher(sharedSecret, kemCiphertext []byte) (cipher.AEAD, error) {
	kek, err := hkdf.Key(sha256.New, sharedSecret, kemCiphertext, wrapInfoPrefix+string(s.algorithm), wrapKEKBytes)
	if err != nil {
		return nil, fmt.Errorf("deriving KEM wrap key: %w", err)
	}
	block, err := aes.NewCipher(kek)
	if err != nil {
		return nil, fmt.Errorf("creating KEM wrap cipher: %w", err)
	}
	return cipher.NewGCM(block)
}
