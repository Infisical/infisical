package userkey

import (
	"testing"

	"github.com/infisical/api/internal/platform/crypto/asymmetric"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
	"github.com/infisical/api/internal/platform/crypto/srp"
)

type fixture struct {
	Email, Password string
	V2              struct {
		ProtectedKey, ProtectedKeyIV, ProtectedKeyTag string
		PublicKey, PlainPrivateKey                    string
		EncryptedPrivateKey, IV, Tag, Salt, Verifier  string
	}
	V1 struct {
		Password, PrivateKey, Ciphertext, IV, Tag string
	}
}

func load(t *testing.T) fixture {
	var f fixture
	vectors.Load(t, "userKey", &f)
	return f
}

func v2Row(f *fixture) EncryptionKeys {
	return EncryptionKeys{
		EncryptionVersion: EncryptionV2,
		ProtectedKey:      f.V2.ProtectedKey, ProtectedKeyIV: f.V2.ProtectedKeyIV, ProtectedKeyTag: f.V2.ProtectedKeyTag,
		EncryptedPrivateKey: f.V2.EncryptedPrivateKey, IV: f.V2.IV, Tag: f.V2.Tag, Salt: f.V2.Salt,
	}
}

func TestPrivateKey_V2_TypeScriptKeys(t *testing.T) {
	f := load(t)
	got, err := PrivateKey(f.Password, v2Row(&f))
	if err != nil || got != f.V2.PlainPrivateKey {
		t.Fatalf("got %q, %v", got, err)
	}
	if _, err := PrivateKey(f.Password+"x", v2Row(&f)); err == nil {
		t.Error("decrypted with the wrong password")
	}
}

func TestPrivateKey_V1_TypeScriptKeys(t *testing.T) {
	f := load(t)
	row := EncryptionKeys{EncryptionVersion: EncryptionV1, EncryptedPrivateKey: f.V1.Ciphertext, IV: f.V1.IV, Tag: f.V1.Tag, Salt: "s"}
	got, err := PrivateKey(f.V1.Password, row)
	if err != nil || got != f.V1.PrivateKey {
		t.Fatalf("got %q, %v", got, err)
	}
	if _, err := PrivateKey("wrong", row); err == nil {
		t.Error("decrypted with the wrong password")
	}
}

func TestPrivateKey_Rejections(t *testing.T) {
	f := load(t)

	missingV1 := EncryptionKeys{EncryptionVersion: EncryptionV1, IV: "a", Tag: "b", Salt: "c"}
	if _, err := PrivateKey("pw", missingV1); err == nil || err.Error() != "User encrypted private key not found" {
		t.Errorf("v1 without ciphertext: %v", err)
	}

	missingSalt := v2Row(&f)
	missingSalt.Salt = ""
	if _, err := PrivateKey(f.Password, missingSalt); err == nil || err.Error() != "User encrypted private key not found" {
		t.Errorf("v2 without salt: %v", err)
	}

	noProtectedKey := v2Row(&f)
	noProtectedKey.ProtectedKey = ""
	if _, err := PrivateKey(f.Password, noProtectedKey); err == nil || err.Error() != "GetUserPrivateKey: Encryption version not found" {
		t.Errorf("v2 without protected key: %v", err)
	}

	unknown := v2Row(&f)
	unknown.EncryptionVersion = 3
	if _, err := PrivateKey(f.Password, unknown); err == nil || err.Error() != "GetUserPrivateKey: Encryption version not found" {
		t.Errorf("unknown version: %v", err)
	}
}

func TestV1PasswordKey(t *testing.T) {
	cases := map[string]string{
		"abc":                                   "00000000000000000000000000000abc",
		"0123456789abcdef0123456789abcdef":      "0123456789abcdef0123456789abcdef",
		"0123456789abcdef0123456789abcdefEXTRA": "0123456789abcdef0123456789abcdef",
		"":                                      "00000000000000000000000000000000",
	}
	for password, want := range cases {
		if got := v1PasswordKey(password); got != want {
			t.Errorf("v1PasswordKey(%q) = %q, want %q", password, got, want)
		}
	}
}

func TestGenerateSrpKeys_RoundTrip(t *testing.T) {
	t.Cleanup(fips.ResetForTest)
	fips.SetForTest(false)

	keys, err := GenerateSrpKeys("new@example.com", "a password", nil)
	if err != nil {
		t.Fatal(err)
	}
	got, err := PrivateKey("a password", EncryptionKeys{
		EncryptionVersion: EncryptionV2,
		ProtectedKey:      keys.ProtectedKey, ProtectedKeyIV: keys.ProtectedKeyIV, ProtectedKeyTag: keys.ProtectedKeyTag,
		EncryptedPrivateKey: keys.EncryptedPrivateKey, IV: keys.EncryptedPrivateKeyIV, Tag: keys.EncryptedPrivateKeyTag,
		Salt: keys.Salt,
	})
	if err != nil || got != keys.PlainPrivateKey {
		t.Fatalf("got %q, %v", got, err)
	}

	server, err := srp.GenerateServerKey(keys.Verifier)
	if err != nil || len(server.PublicKey) != 1024 {
		t.Fatalf("verifier unusable for login: %v", err)
	}

	custom := &asymmetric.KeyPair{PublicKey: "pub", PrivateKey: "priv"}
	withCustom, err := GenerateSrpKeys("new@example.com", "a password", custom)
	if err != nil || withCustom.PublicKey != "pub" || withCustom.PlainPrivateKey != "priv" {
		t.Fatalf("custom keys ignored: %+v, %v", withCustom, err)
	}
}

func TestBuildProjectKey_RecipientCanOpen(t *testing.T) {
	t.Cleanup(fips.ResetForTest)
	fips.SetForTest(false)

	sender, _ := asymmetric.GenerateKeyPair()
	recipient, _ := asymmetric.GenerateKeyPair()

	sealed, err := BuildProjectKey(sender.PrivateKey, recipient.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	key, err := asymmetric.Decrypt(asymmetric.DecryptInput{
		Ciphertext: sealed.Ciphertext, Nonce: sealed.Nonce, PublicKey: sender.PublicKey, PrivateKey: recipient.PrivateKey,
	})
	if err != nil || len(key) != 32 {
		t.Fatalf("project key %q, %v; want 32 hex digits", key, err)
	}
}
