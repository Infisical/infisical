package kdf

import (
	"encoding/base64"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

// Ports cookie-signing-key.test.ts.
func TestDeriveCookieSigningKey(t *testing.T) {
	rootKey := make([]byte, 32)
	for i := range rootKey {
		rootKey[i] = byte(i)
	}

	got, err := DeriveCookieSigningKey(rootKey)
	if err != nil {
		t.Fatal(err)
	}
	if got != "uFYvATtAEhzPYlypzAyQnrPGMoUA3GwqtIEVO6PlBqY=" {
		t.Errorf("known-answer mismatch: %q", got)
	}
	if again, _ := DeriveCookieSigningKey(rootKey); again != got {
		t.Error("derivation is not deterministic")
	}

	other := make([]byte, 32)
	if otherKey, _ := DeriveCookieSigningKey(other); otherKey == got {
		t.Error("different root keys derived the same cookie key")
	}
	if raw, _ := base64.StdEncoding.DecodeString(got); len(raw) != 32 {
		t.Errorf("derived key is %d bytes, want 32", len(raw))
	}
	if got == base64.StdEncoding.EncodeToString(rootKey) {
		t.Error("derived key equals the root key")
	}

	var f struct{ RootKey, Derived string }
	vectors.Load(t, "cookieSigningKey", &f)
	if fromFixture, _ := DeriveCookieSigningKey(vectors.B64(t, f.RootKey)); fromFixture != f.Derived {
		t.Errorf("TS vector mismatch: %q, want %q", fromFixture, f.Derived)
	}
}

func TestArgon2id32_MatchesNodeArgon2(t *testing.T) {
	var f struct{ Password, Salt, Hash string }
	vectors.Load(t, "argon2", &f)

	got := base64.StdEncoding.EncodeToString(Argon2id32([]byte(f.Password), []byte(f.Salt)))
	if got != f.Hash {
		t.Errorf("got %q, want %q", got, f.Hash)
	}
}

func TestDeriveCookieSigningKey_DiffersForOneBitOfRootKey(t *testing.T) {
	rootKey := make([]byte, 32)
	for i := range rootKey {
		rootKey[i] = byte(i)
	}
	neighbor := append([]byte(nil), rootKey...)
	neighbor[31]-- // 0x1f to 0x1e, one bit apart

	key, err := DeriveCookieSigningKey(rootKey)
	if err != nil {
		t.Fatal(err)
	}
	neighborKey, err := DeriveCookieSigningKey(neighbor)
	if err != nil {
		t.Fatal(err)
	}
	if key == neighborKey {
		t.Error("root keys one bit apart derived the same cookie key")
	}
}
