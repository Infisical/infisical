// Package rsa holds the raw RSA operations protocols such as SCEP need:
// PKCS#1 v1.5 and OAEP key transport, and PKCS#1 v1.5 signatures.
package rsa

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/md5" //nolint:gosec // digest chosen by the peer's protocol message
	"crypto/rand"
	stdrsa "crypto/rsa"
	"crypto/sha1" //nolint:gosec // digest chosen by the peer's protocol message
	"crypto/sha256"
	"crypto/sha3"
	"crypto/sha512"
	"crypto/x509"
	"encoding/asn1"
	"encoding/pem"
	"errors"
	"fmt"
	"hash"
	"strings"
)

// PKCS1Decrypt is RSAES-PKCS1-v1_5 decryption with a PKCS#8 DER private key.
func PKCS1Decrypt(encryptedKey, privateKeyDER []byte) ([]byte, error) {
	private, err := parsePrivateKey(privateKeyDER)
	if err != nil {
		return nil, err
	}
	//nolint:staticcheck // SCEP (RFC 8894) mandates PKCS#1 v1.5 key transport
	return stdrsa.DecryptPKCS1v15(nil, private, encryptedKey)
}

// OAEPDecrypt is RSAES-OAEP decryption. hashName is a digest name such as
// "sha256" or "SHA-256"; the same digest is used for MGF1.
func OAEPDecrypt(encryptedKey, privateKeyDER []byte, hashName string, label []byte) ([]byte, error) {
	private, err := parsePrivateKey(privateKeyDER)
	if err != nil {
		return nil, err
	}
	newHash, ok := oaepDigestByName(hashName)
	if !ok {
		return nil, errors.New("Invalid digest used") //nolint:staticcheck // message matches the TS backend
	}
	return stdrsa.DecryptOAEP(newHash(), nil, private, encryptedKey, label)
}

// PKCS1Encrypt is RSAES-PKCS1-v1_5 encryption to an SPKI DER public key.
func PKCS1Encrypt(key, recipientPublicKeyDER []byte) ([]byte, error) {
	parsed, err := x509.ParsePKIXPublicKey(recipientPublicKeyDER)
	if err != nil {
		return nil, err
	}
	public, ok := parsed.(*stdrsa.PublicKey)
	if !ok {
		return nil, errors.New("recipient public key is not an RSA key")
	}
	//nolint:staticcheck // SCEP (RFC 8894) mandates PKCS#1 v1.5 key transport
	return stdrsa.EncryptPKCS1v15(rand.Reader, public, key)
}

// Sign is an RSA PKCS#1 v1.5 SHA-256 signature with a PKCS#8 DER private key.
func Sign(data, privateKeyDER []byte) ([]byte, error) {
	private, err := parsePrivateKey(privateKeyDER)
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256(data)
	return stdrsa.SignPKCS1v15(rand.Reader, private, crypto.SHA256, digest[:])
}

// Verify checks a signature against the public key of a certificate, DER or
// PEM. digestAlgorithm is a digest name in any case ("sha256", "SHA1"). The
// TS backend hands the key to OpenSSL's EVP verify, which also checks an
// ECDSA signature when the certificate holds an EC key, so this does too.
// An unparsable certificate, an unknown digest or a key that takes no digest
// is an error; a signature that does not verify is (false, nil).
func Verify(data, signature, certificateDER []byte, digestAlgorithm string) (bool, error) {
	certificate, err := parseCertificate(certificateDER)
	if err != nil {
		return false, err
	}
	newHash, hashID, ok := digestByName(digestAlgorithm)
	if !ok {
		return false, errors.New("Invalid digest") //nolint:staticcheck // message matches the TS backend
	}
	h := newHash()
	h.Write(data)
	digest := h.Sum(nil)

	switch public := certificate.PublicKey.(type) {
	case *stdrsa.PublicKey:
		return stdrsa.VerifyPKCS1v15(public, hashID, digest, signature) == nil, nil
	case *ecdsa.PublicKey:
		return ecdsa.VerifyASN1(public, digest, signature), nil
	default:
		return false, errors.New("Unsupported crypto operation") //nolint:staticcheck // message matches the TS backend
	}
}

// parseCertificate reads the first certificate the way Node's
// X509Certificate does: PEM or DER, ignoring whatever follows it.
func parseCertificate(encoded []byte) (*x509.Certificate, error) {
	der := encoded
	if block, _ := pem.Decode(encoded); block != nil {
		der = block.Bytes
	}
	var first asn1.RawValue
	if _, err := asn1.Unmarshal(der, &first); err != nil {
		return nil, fmt.Errorf("parsing certificate: %w", err)
	}
	return x509.ParseCertificate(first.FullBytes)
}

func parsePrivateKey(privateKeyDER []byte) (*stdrsa.PrivateKey, error) {
	parsed, err := x509.ParsePKCS8PrivateKey(privateKeyDER)
	if err != nil {
		return nil, err
	}
	private, ok := parsed.(*stdrsa.PrivateKey)
	if !ok {
		return nil, errors.New("private key is not an RSA key")
	}
	return private, nil
}

// oaepDigestByName also takes the spellings Node resolves for oaepHash but
// not for a signature digest.
func oaepDigestByName(name string) (newHash func() hash.Hash, ok bool) {
	switch strings.ToLower(name) {
	case "sha-1":
		return sha1.New, true
	case "sha-224":
		return sha256.New224, true
	case "sha-256":
		return sha256.New, true
	case "sha-384":
		return sha512.New384, true
	case "sha-512":
		return sha512.New, true
	}
	newHash, _, ok = digestByName(name)
	return newHash, ok
}

func digestByName(name string) (newHash func() hash.Hash, id crypto.Hash, ok bool) {
	switch strings.ToLower(name) {
	case "md5":
		return md5.New, crypto.MD5, true
	case "sha1":
		return sha1.New, crypto.SHA1, true
	case "sha224":
		return sha256.New224, crypto.SHA224, true
	case "sha256":
		return sha256.New, crypto.SHA256, true
	case "sha384":
		return sha512.New384, crypto.SHA384, true
	case "sha512":
		return sha512.New, crypto.SHA512, true
	case "sha512-224":
		return sha512.New512_224, crypto.SHA512_224, true
	case "sha512-256":
		return sha512.New512_256, crypto.SHA512_256, true
	case "sha3-256":
		return func() hash.Hash { return sha3.New256() }, crypto.SHA3_256, true
	case "sha3-384":
		return func() hash.Hash { return sha3.New384() }, crypto.SHA3_384, true
	case "sha3-512":
		return func() hash.Hash { return sha3.New512() }, crypto.SHA3_512, true
	default:
		return nil, 0, false
	}
}
