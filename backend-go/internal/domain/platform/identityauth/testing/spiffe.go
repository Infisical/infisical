package identityauthtest

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

// SPIFFEAuthority is a JWT-SVID signing key of a test trust domain.
type SPIFFEAuthority struct {
	KeyID string
	key   *ecdsa.PrivateKey
}

func NewSPIFFEAuthority(t *testing.T, keyID string) *SPIFFEAuthority {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate key: %v", err)
	}
	return &SPIFFEAuthority{KeyID: keyID, key: key}
}

// JWK is the authority's public key with the given "use" ("" leaves it out).
func (a *SPIFFEAuthority) JWK(use string) map[string]any {
	encode := func(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }
	// Uncompressed point: 0x04, then the 32-byte X and Y coordinates.
	point, err := a.key.PublicKey.Bytes()
	if err != nil {
		panic(err)
	}
	jwk := map[string]any{
		"kty": "EC", "crv": "P-256", "kid": a.KeyID,
		"x": encode(point[1:33]), "y": encode(point[33:65]),
	}
	if use != "" {
		jwk["use"] = use
	}
	return jwk
}

// SPIFFEBundleJSON is a trust bundle of the keys, as `spire-server bundle show -format spiffe` prints it.
func SPIFFEBundleJSON(t *testing.T, keys ...map[string]any) string {
	t.Helper()
	if keys == nil {
		keys = []map[string]any{}
	}
	bundle, err := json.Marshal(map[string]any{"keys": keys, "spiffe_sequence": 1})
	if err != nil {
		t.Fatalf("marshal bundle: %v", err)
	}
	return string(bundle)
}

// SVID signs a JWT-SVID for the SPIFFE ID and audience that expires after the given time.
func (a *SPIFFEAuthority) SVID(t *testing.T, spiffeID, audience string, expires time.Time) string {
	t.Helper()
	token := jwt.NewWithClaims(jwt.SigningMethodES256, jwt.MapClaims{"sub": spiffeID, "aud": []string{audience}, "exp": expires.Unix()})
	token.Header["kid"] = a.KeyID
	signed, err := token.SignedString(a.key)
	if err != nil {
		t.Fatalf("sign SVID: %v", err)
	}
	return signed
}
