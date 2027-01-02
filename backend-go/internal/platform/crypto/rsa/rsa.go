// Package rsa holds the raw RSA operations protocols such as SCEP need:
// PKCS#1 v1.5 and OAEP key transport, and PKCS#1 v1.5 signatures.
package rsa

import (
	"crypto"
	"crypto/rand"
	stdrsa "crypto/rsa"
	"crypto/sha1" //nolint:gosec // digest chosen by the peer's protocol message
	"crypto/sha256"
	"crypto/sha512"
	"crypto/x509"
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

// OAEPDecrypt is RSAES-OAEP decryption. hashName is an OpenSSL digest name
// such as "sha256"; the same digest is used for MGF1.
func OAEPDecrypt(encryptedKey, privateKeyDER []byte, hashName string, label []byte) ([]byte, error) {
	private, err := parsePrivateKey(privateKeyDER)
	if err != nil {
		return nil, err
	}
	newHash, _, err := digestByName(hashName)
	if err != nil {
		return nil, err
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

// Verify checks an RSA PKCS#1 v1.5 signature against the public key of a DER
// certificate. digestAlgorithm is a digest name in any case ("sha256", "SHA1").
// An unparsable certificate or unknown digest is an error; a signature that
// does not verify is (false, nil).
func Verify(data, signature, certificateDER []byte, digestAlgorithm string) (bool, error) {
	certificate, err := x509.ParseCertificate(certificateDER)
	if err != nil {
		return false, err
	}
	public, ok := certificate.PublicKey.(*stdrsa.PublicKey)
	if !ok {
		return false, nil
	}
	newHash, hashID, err := digestByName(digestAlgorithm)
	if err != nil {
		return false, err
	}

	h := newHash()
	h.Write(data)
	return stdrsa.VerifyPKCS1v15(public, hashID, h.Sum(nil), signature) == nil, nil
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

func digestByName(name string) (func() hash.Hash, crypto.Hash, error) {
	switch strings.ToLower(strings.ReplaceAll(name, "-", "")) {
	case "sha1":
		return sha1.New, crypto.SHA1, nil
	case "sha224":
		return sha256.New224, crypto.SHA224, nil
	case "sha256":
		return sha256.New, crypto.SHA256, nil
	case "sha384":
		return sha512.New384, crypto.SHA384, nil
	case "sha512":
		return sha512.New, crypto.SHA512, nil
	default:
		return nil, 0, fmt.Errorf("Invalid digest: %s", name) //nolint:staticcheck // message matches the TS backend
	}
}
