package blindindex

import (
	"encoding/base64"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/kdf"
)

// Same root key, same HKDF, different context. If the contexts ever collide,
// a cookie signing key and a blind index key become one secret used for two
// unrelated purposes.
func TestDeriveSecretValueKey_DomainSeparatedFromCookieSigningKey(t *testing.T) {
	rootKey := make([]byte, 32)
	for i := range rootKey {
		rootKey[i] = byte(i)
	}
	blindIndexKey, err := DeriveSecretValueKey(rootKey)
	if err != nil {
		t.Fatal(err)
	}
	cookieKey, err := kdf.DeriveCookieSigningKey(rootKey)
	if err != nil {
		t.Fatal(err)
	}
	if cookieKey == base64.StdEncoding.EncodeToString(blindIndexKey) {
		t.Error("cookie signing key equals the blind index key")
	}
}
