// Package asymmetric is the public-key encryption used for user and project
// keys. Outside FIPS mode it is NaCl box (X25519 + XSalsa20-Poly1305); in FIPS
// mode it is X25519 + SHA-256 + AES-256-GCM with DER-encoded keys. The two
// formats are not interchangeable, and the instance's FIPS mode picks one.
package asymmetric

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"errors"
	"fmt"
	"unicode/utf8"

	"golang.org/x/crypto/nacl/box"

	"github.com/infisical/api/internal/platform/crypto/b64"
	"github.com/infisical/api/internal/platform/crypto/cryptoerr"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/crypto/internal/nodeutf8"
)

const (
	nonceSize  = 24
	gcmIVSize  = 12
	gcmTagSize = 16
)

type KeyPair struct {
	PublicKey  string
	PrivateKey string
}

type Encrypted struct {
	Ciphertext string
	Nonce      string
}

// DecryptInput carries the sender's public key and the recipient's private key.
type DecryptInput struct {
	Ciphertext string
	Nonce      string
	PublicKey  string
	PrivateKey string
}

func GenerateKeyPair() (KeyPair, error) {
	fipsEnabled, err := fips.Enabled()
	if err != nil {
		return KeyPair{}, err
	}
	if fipsEnabled {
		return GenerateKeyPairFIPS()
	}
	return GenerateKeyPairNaCl()
}

func Encrypt(plaintext, publicKey, privateKey string) (Encrypted, error) {
	fipsEnabled, err := fips.Enabled()
	if err != nil {
		return Encrypted{}, err
	}
	if fipsEnabled {
		return EncryptFIPS(plaintext, publicKey, privateKey)
	}
	return EncryptNaCl(plaintext, publicKey, privateKey)
}

func Decrypt(in DecryptInput) (string, error) {
	fipsEnabled, err := fips.Enabled()
	if err != nil {
		return "", err
	}
	if fipsEnabled {
		return DecryptFIPS(in)
	}
	return DecryptNaCl(in)
}

// GenerateKeyPairNaCl returns raw 32-byte keys, base64 encoded.
func GenerateKeyPairNaCl() (KeyPair, error) {
	public, private, err := box.GenerateKey(rand.Reader)
	if err != nil {
		return KeyPair{}, err
	}
	return KeyPair{PublicKey: b64.Encode(public[:]), PrivateKey: b64.Encode(private[:])}, nil
}

func EncryptNaCl(plaintext, publicKey, privateKey string) (Encrypted, error) {
	public, err := decodeNaClKey(publicKey, "public")
	if err != nil {
		return Encrypted{}, err
	}
	private, err := decodeNaClKey(privateKey, "secret")
	if err != nil {
		return Encrypted{}, err
	}

	var nonce [nonceSize]byte
	// crypto/rand.Read never returns an error; it aborts the process if the OS source fails.
	_, _ = rand.Read(nonce[:])

	sealed := box.Seal(nil, []byte(plaintext), &nonce, public, private)
	return Encrypted{Ciphertext: b64.Encode(sealed), Nonce: b64.Encode(nonce[:])}, nil
}

func DecryptNaCl(in DecryptInput) (string, error) {
	ciphertext, err := decodeStrict(in.Ciphertext)
	if err != nil {
		return "", err
	}
	nonceBytes, err := decodeStrict(in.Nonce)
	if err != nil {
		return "", err
	}
	public, err := decodeNaClKey(in.PublicKey, "public")
	if err != nil {
		return "", err
	}
	private, err := decodeNaClKey(in.PrivateKey, "secret")
	if err != nil {
		return "", err
	}
	if len(nonceBytes) != nonceSize {
		return "", errors.New("bad nonce size")
	}

	var nonce [nonceSize]byte
	copy(nonce[:], nonceBytes)
	plaintext, ok := box.Open(nil, ciphertext, &nonce, public, private)
	if !ok {
		return "", errors.New("Invalid ciphertext or keys") //nolint:staticcheck // message matches the TS backend
	}
	// tweetnacl-util turns the bytes into text with decodeURIComponent, which
	// throws on anything that is not UTF-8 instead of substituting U+FFFD.
	if !utf8.Valid(plaintext) {
		return "", errors.New("URI malformed")
	}
	return string(plaintext), nil
}

// tweetnacl-util rejects anything that is not padded standard base64.
func decodeStrict(s string) ([]byte, error) {
	decoded, err := base64.StdEncoding.Strict().DecodeString(s)
	// The round trip rejects the line breaks Go's decoder skips.
	if err != nil || base64.StdEncoding.EncodeToString(decoded) != s {
		return nil, errors.New("invalid encoding")
	}
	return decoded, nil
}

func decodeNaClKey(encoded, kind string) (*[32]byte, error) {
	decoded, err := decodeStrict(encoded)
	if err != nil {
		return nil, err
	}
	if len(decoded) != 32 {
		return nil, errors.New("bad " + kind + " key size")
	}
	var key [32]byte
	copy(key[:], decoded)
	return &key, nil
}

// GenerateKeyPairFIPS returns an X25519 pair as base64 SPKI DER (public) and
// base64 PKCS#8 DER (private).
func GenerateKeyPairFIPS() (KeyPair, error) {
	private, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return KeyPair{}, cryptoerr.Wrap("Failed to generate key pair", err)
	}
	publicDER, err := x509.MarshalPKIXPublicKey(private.PublicKey())
	if err != nil {
		return KeyPair{}, cryptoerr.Wrap("Failed to generate key pair", err)
	}
	privateDER, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		return KeyPair{}, cryptoerr.Wrap("Failed to generate key pair", err)
	}
	return KeyPair{PublicKey: b64.Encode(publicDER), PrivateKey: b64.Encode(privateDER)}, nil
}

func EncryptFIPS(plaintext, publicKey, privateKey string) (Encrypted, error) {
	gcm, err := fipsSharedCipher(publicKey, privateKey)
	if err != nil {
		return Encrypted{}, err
	}

	nonce := make([]byte, nonceSize)
	// crypto/rand.Read never returns an error; it aborts the process if the OS source fails.
	_, _ = rand.Read(nonce)

	sealed := gcm.Seal(nil, nonce[:gcmIVSize], []byte(plaintext), nil)
	return Encrypted{Ciphertext: b64.Encode(sealed), Nonce: b64.Encode(nonce)}, nil
}

func DecryptFIPS(in DecryptInput) (string, error) {
	gcm, err := fipsSharedCipher(in.PublicKey, in.PrivateKey)
	if err != nil {
		return "", err
	}

	nonce := b64.DecodeLenient(in.Nonce)
	sealed := b64.DecodeLenient(in.Ciphertext)
	if len(nonce) == 0 {
		return "", cryptoerr.New("Invalid initialization vector")
	}
	if len(sealed) < gcmTagSize {
		return "", cryptoerr.New(fmt.Sprintf("Invalid authentication tag length: %d", len(sealed)))
	}
	if len(nonce) < gcmIVSize {
		return "", cryptoerr.New("Invalid ciphertext or keys")
	}

	plaintext, err := gcm.Open(nil, nonce[:gcmIVSize], sealed, nil)
	if err != nil {
		return "", cryptoerr.New("Invalid ciphertext or keys")
	}
	return nodeutf8.Decode(plaintext), nil
}

// fipsSharedCipher derives the AES-256-GCM key as SHA-256 of the X25519 shared secret.
func fipsSharedCipher(publicKey, privateKey string) (cipher.AEAD, error) {
	parsedPublic, err := x509.ParsePKIXPublicKey(b64.DecodeLenient(publicKey))
	public, ok := parsedPublic.(*ecdh.PublicKey)
	if err != nil || !ok {
		return nil, cryptoerr.New("Failed to read asymmetric key")
	}

	// Node reports the OpenSSL parse error here; only its own message for an
	// empty key is stable enough to share.
	parsedPrivate, err := x509.ParsePKCS8PrivateKey(b64.DecodeLenient(privateKey))
	private, ok := parsedPrivate.(*ecdh.PrivateKey)
	if err != nil || !ok {
		return nil, cryptoerr.New("Failed to read private key")
	}

	shared, err := private.ECDH(public)
	if err != nil {
		return nil, err
	}
	key := sha256.Sum256(shared)
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}
