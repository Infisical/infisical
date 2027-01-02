package rootkey

import (
	"errors"
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/b64"
	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
	"github.com/infisical/api/internal/platform/crypto/symmetric"
	"github.com/infisical/api/internal/platform/errutil"
)

var (
	base64Key = b64.Encode([]byte(strings.Repeat("\x09", 32)))
	hexKey    = "0123456789abcdef0123456789abcdef"
)

func TestIsBase64EncryptionKey(t *testing.T) {
	cases := map[string]bool{
		base64Key:                         true,
		hexKey:                            false,
		"":                                false,
		strings.TrimRight(base64Key, "="): false,
		b64.Encode(make([]byte, 16)):      false,
		b64.Encode(make([]byte, 33)):      false,
		base64Key + "\n":                  false,
	}
	for value, want := range cases {
		if got := IsBase64EncryptionKey(value); got != want {
			t.Errorf("IsBase64EncryptionKey(%q) = %v, want %v", value, got, want)
		}
	}
}

func TestRelabelEncryptionKeyEnv(t *testing.T) {
	cases := []struct {
		name string
		in   Keys
		fips bool
		want Keys
	}{
		{"base64 key moves to root", Keys{EncryptionKey: base64Key}, false, Keys{RootEncryptionKey: base64Key}},
		{"hex key stays outside FIPS", Keys{EncryptionKey: hexKey}, false, Keys{EncryptionKey: hexKey}},
		{"hex key moves in FIPS", Keys{EncryptionKey: hexKey}, true, Keys{RootEncryptionKey: hexKey}},
		{"root key untouched when no encryption key", Keys{RootEncryptionKey: base64Key}, false, Keys{RootEncryptionKey: base64Key}},
		{"base64 encryption key overwrites root", Keys{EncryptionKey: base64Key, RootEncryptionKey: "other"}, false, Keys{RootEncryptionKey: base64Key}},
		{"FIPS drops root when encryption key unset", Keys{RootEncryptionKey: base64Key}, true, Keys{}},
		{"hex key keeps existing root outside FIPS", Keys{EncryptionKey: hexKey, RootEncryptionKey: base64Key}, false, Keys{EncryptionKey: hexKey, RootEncryptionKey: base64Key}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := RelabelEncryptionKeyEnv(tc.in, tc.fips); got != tc.want {
				t.Fatalf("got %+v, want %+v", got, tc.want)
			}
		})
	}
}

func TestDecrypt_TypeScriptCiphertexts(t *testing.T) {
	var sym struct{ Plaintext, Base64Key, TextKey string }
	vectors.Load(t, "symmetric", &sym)
	var f struct{ Root, Text Encrypted }
	vectors.Load(t, "rootKey", &f)

	if f.Root.Encoding != EncodingBase64 || f.Text.Encoding != EncodingUTF8 || f.Root.Algorithm != symmetric.Algorithm {
		t.Fatalf("unexpected fixture metadata: %+v %+v", f.Root, f.Text)
	}

	c := New(Keys{RootEncryptionKey: sym.Base64Key, EncryptionKey: sym.TextKey}, Keys{})
	for name, enc := range map[string]Encrypted{"root": f.Root, "text": f.Text} {
		got, err := c.Decrypt(symmetric.Encrypted{Ciphertext: enc.Ciphertext, IV: enc.IV, Tag: enc.Tag}, enc.Encoding)
		if err != nil || got != sym.Plaintext {
			t.Errorf("%s: %q, %v", name, got, err)
		}
	}
}

func TestEncrypt_PrefersRootKey(t *testing.T) {
	c := New(Keys{RootEncryptionKey: base64Key, EncryptionKey: hexKey}, Keys{})
	enc, err := c.Encrypt("payload")
	if err != nil {
		t.Fatal(err)
	}
	if enc.Encoding != EncodingBase64 || enc.Algorithm != "aes-256-gcm" {
		t.Fatalf("got %+v", enc)
	}

	c = New(Keys{EncryptionKey: hexKey}, Keys{})
	enc, err = c.Encrypt("payload")
	if err != nil {
		t.Fatal(err)
	}
	if enc.Encoding != EncodingUTF8 {
		t.Fatalf("encoding = %s, want utf8", enc.Encoding)
	}
	got, err := c.Decrypt(symmetric.Encrypted{Ciphertext: enc.Ciphertext, IV: enc.IV, Tag: enc.Tag}, enc.Encoding)
	if err != nil || got != "payload" {
		t.Fatalf("round trip: %q, %v", got, err)
	}
}

// Ports "legacy root key with a base64 256-bit ENCRYPTION_KEY" from crypto.test.ts.
func TestLegacyBase64EncryptionKey(t *testing.T) {
	key := b64.Encode([]byte(strings.Repeat("\x04", 32)))
	env := Keys{EncryptionKey: key}

	t.Run("encrypts and decrypts through the relabelled snapshot", func(t *testing.T) {
		c := New(Keys{}, env)
		c.SetLegacyMaterial(LegacyMaterial{Current: RelabelEncryptionKeyEnv(env, false), Original: &env})

		enc, err := c.Encrypt("payload")
		if err != nil {
			t.Fatal(err)
		}
		if enc.Encoding != EncodingBase64 {
			t.Fatalf("encoding = %s, want base64", enc.Encoding)
		}
		got, err := c.Decrypt(symmetric.Encrypted{Ciphertext: enc.Ciphertext, IV: enc.IV, Tag: enc.Tag}, enc.Encoding)
		if err != nil || got != "payload" {
			t.Fatalf("round trip: %q, %v", got, err)
		}
	})

	t.Run("decrypts from the environment when no snapshot is loaded", func(t *testing.T) {
		writer := New(Keys{RootEncryptionKey: key}, Keys{})
		enc, err := writer.Encrypt("payload")
		if err != nil {
			t.Fatal(err)
		}

		reader := New(Keys{}, env)
		got, err := reader.Decrypt(symmetric.Encrypted{Ciphertext: enc.Ciphertext, IV: enc.IV, Tag: enc.Tag}, enc.Encoding)
		if err != nil || got != "payload" {
			t.Fatalf("got %q, %v", got, err)
		}
	})
}

func TestDecrypt_FallsBackToOriginalLegacyKey(t *testing.T) {
	oldRoot := b64.Encode([]byte(strings.Repeat("\x01", 32)))
	writer := New(Keys{RootEncryptionKey: oldRoot}, Keys{})
	enc, err := writer.Encrypt("payload")
	if err != nil {
		t.Fatal(err)
	}
	row := symmetric.Encrypted{Ciphertext: enc.Ciphertext, IV: enc.IV, Tag: enc.Tag}

	c := New(Keys{}, Keys{})
	c.SetLegacyMaterial(LegacyMaterial{Current: Keys{RootEncryptionKey: base64Key}, Original: &Keys{RootEncryptionKey: oldRoot}})
	if got := len(c.LegacyDecryptionCandidates()); got != 2 {
		t.Fatalf("%d candidates, want 2", got)
	}
	got, err := c.Decrypt(row, EncodingBase64)
	if err != nil || got != "payload" {
		t.Fatalf("got %q, %v", got, err)
	}

	c.SetLegacyMaterial(LegacyMaterial{Current: Keys{RootEncryptionKey: base64Key}})
	if _, err := c.Decrypt(row, EncodingBase64); err == nil {
		t.Fatal("decrypted without the key the row was written under")
	}
}

func TestLegacyCandidates(t *testing.T) {
	c := New(Keys{}, Keys{})
	if c.LegacyDecryptionCandidates() != nil || c.LegacyEncryptionSnapshot() != nil || c.LegacyMaterial() != nil {
		t.Fatal("expected nothing before a snapshot is loaded")
	}

	current := Keys{RootEncryptionKey: base64Key}
	c.SetLegacyMaterial(LegacyMaterial{Current: current, Original: &current})
	if got := c.LegacyDecryptionCandidates(); len(got) != 1 || got[0] != current {
		t.Fatalf("identical original must not be listed twice: %+v", got)
	}

	c.SetLegacyMaterial(LegacyMaterial{Current: Keys{}, Original: &current})
	if got := c.LegacyDecryptionCandidates(); len(got) != 1 || got[0] != current {
		t.Fatalf("empty current must be skipped: %+v", got)
	}
	if c.LegacyEncryptionSnapshot() != nil {
		t.Fatal("an empty current snapshot must fall back to the environment")
	}

	c.ResetLegacyMaterial()
	if c.LegacyMaterial() != nil {
		t.Fatal("reset left material behind")
	}
}

func TestRootKey_Rejections(t *testing.T) {
	assertMessage := func(t *testing.T, err error, want string) {
		t.Helper()
		var appErr *errutil.Error
		if !errors.As(err, &appErr) || appErr.Name != "CryptographyError" || appErr.Message != want {
			t.Fatalf("err = %v, want CryptographyError %q", err, want)
		}
	}

	empty := New(Keys{}, Keys{})
	_, err := empty.Encrypt("payload")
	assertMessage(t, err, "Tried to encrypt with instance root encryption key, but no root encryption key is set.")

	_, err = empty.Decrypt(symmetric.Encrypted{}, EncodingBase64)
	assertMessage(t, err, "Tried to decrypt with instance root encryption key, but no root encryption key is set.")

	textOnly := New(Keys{EncryptionKey: hexKey}, Keys{})
	_, err = textOnly.Decrypt(symmetric.Encrypted{}, EncodingBase64)
	assertMessage(t, err, "Missing both encryption keys")
}
