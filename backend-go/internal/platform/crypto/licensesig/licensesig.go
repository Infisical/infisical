// Package licensesig verifies the signature on an offline (air-gapped)
// license against Infisical's license signing key.
package licensesig

import (
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	_ "embed"
	"encoding/pem"
	"errors"
	"fmt"
	"sync"

	"github.com/infisical/api/internal/platform/crypto/b64"
)

//go:embed license_public_key.pem
var publicKeyPEM []byte

var publicKey = sync.OnceValues(func() (*rsa.PublicKey, error) {
	return parsePublicKey(publicKeyPEM)
})

func parsePublicKey(pemData []byte) (*rsa.PublicKey, error) {
	block, _ := pem.Decode(pemData)
	if block == nil {
		return nil, errors.New("license public key is not PEM")
	}
	key, err := x509.ParsePKCS1PublicKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("parsing license public key: %w", err)
	}
	return key, nil
}

// Verify reports whether signature (base64) is Infisical's RSA-SHA256
// signature over the license contents exactly as they appear in the license
// file.
func Verify(licenseContents, signature string) (bool, error) {
	key, err := publicKey()
	if err != nil {
		return false, err
	}
	return verifyWith(key, licenseContents, signature), nil
}

func verifyWith(key *rsa.PublicKey, contents, signature string) bool {
	digest := sha256.Sum256([]byte(contents))
	return rsa.VerifyPKCS1v15(key, crypto.SHA256, digest[:], b64.DecodeLenient(signature)) == nil
}
