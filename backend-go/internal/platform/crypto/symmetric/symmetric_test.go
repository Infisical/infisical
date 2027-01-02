package symmetric

import (
	"errors"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/b64"
	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

type fixture struct {
	Plaintext        string
	Base64Key        string
	TextKey          string
	Bits256          Encrypted
	Bits128          Encrypted
	Bits128BufferKey Encrypted
}

func load(t *testing.T) fixture {
	var f fixture
	vectors.Load(t, "symmetric", &f)
	return f
}

func TestDecrypt_TypeScriptCiphertexts(t *testing.T) {
	f := load(t)

	got, err := DecryptWithBase64Key(f.Bits256, f.Base64Key)
	if err != nil || got != f.Plaintext {
		t.Errorf("256-bit: %q, %v", got, err)
	}
	got, err = DecryptWithRawKey(f.Bits128, []byte(f.TextKey))
	if err != nil || got != f.Plaintext {
		t.Errorf("128-bit text key: %q, %v", got, err)
	}
	got, err = DecryptWithRawKey(f.Bits128BufferKey, b64.DecodeLenient(f.Base64Key))
	if err != nil || got != f.Plaintext {
		t.Errorf("128-bit buffer key: %q, %v", got, err)
	}
}

func TestEncrypt_IVSizesAndRoundTrip(t *testing.T) {
	f := load(t)

	enc, err := EncryptWithBase64Key(f.Plaintext, f.Base64Key)
	if err != nil {
		t.Fatal(err)
	}
	if n := len(b64.DecodeLenient(enc.IV)); n != 12 {
		t.Errorf("256-bit IV is %d bytes, want 12", n)
	}
	if n := len(b64.DecodeLenient(enc.Tag)); n != 16 {
		t.Errorf("tag is %d bytes, want 16", n)
	}
	if got, err := DecryptWithBase64Key(enc, f.Base64Key); err != nil || got != f.Plaintext {
		t.Errorf("round trip: %q, %v", got, err)
	}

	enc, err = EncryptWithRawKey(f.Plaintext, []byte(f.TextKey))
	if err != nil {
		t.Fatal(err)
	}
	if n := len(b64.DecodeLenient(enc.IV)); n != 16 {
		t.Errorf("128-bit IV is %d bytes, want 16", n)
	}
	if got, err := DecryptWithRawKey(enc, []byte(f.TextKey)); err != nil || got != f.Plaintext {
		t.Errorf("round trip: %q, %v", got, err)
	}
}

func TestEncrypt_EmptyPlaintext(t *testing.T) {
	f := load(t)
	enc, err := EncryptWithBase64Key("", f.Base64Key)
	if err != nil {
		t.Fatal(err)
	}
	if enc.Ciphertext != "" {
		t.Errorf("ciphertext = %q, want empty", enc.Ciphertext)
	}
	if got, err := DecryptWithBase64Key(enc, f.Base64Key); err != nil || got != "" {
		t.Errorf("round trip: %q, %v", got, err)
	}
}

func TestDecrypt_Rejections(t *testing.T) {
	f := load(t)
	otherKey := b64.Encode(make([]byte, 32))

	tampered := f.Bits256
	tampered.Ciphertext = b64.Encode(append([]byte{0}, b64.DecodeLenient(f.Bits256.Ciphertext)[1:]...))
	shortTag := f.Bits256
	shortTag.Tag = b64.Encode(b64.DecodeLenient(f.Bits256.Tag)[:8])
	noIV := f.Bits256
	noIV.IV = ""

	cases := []struct {
		name string
		enc  Encrypted
		key  string
	}{
		{"wrong key", f.Bits256, otherKey},
		{"tampered ciphertext", tampered, f.Base64Key},
		{"truncated tag", shortTag, f.Base64Key},
		{"missing IV", noIV, f.Base64Key},
		{"128-bit ciphertext with 256-bit key", f.Bits128, f.Base64Key},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got, err := DecryptWithBase64Key(tc.enc, tc.key); err == nil {
				t.Fatalf("decrypted to %q, want an error", got)
			}
		})
	}
}

func TestEncrypt_RejectsWrongKeyLength(t *testing.T) {
	if _, err := EncryptWithBase64Key("x", b64.Encode(make([]byte, 16))); !errors.Is(err, ErrInvalidKeyLength) {
		t.Errorf("16-byte base64 key: %v", err)
	}
	// A base64 256-bit key read as text is 44 bytes, which is why such keys are relabelled.
	if _, err := EncryptWithRawKey("x", []byte(b64.Encode(make([]byte, 32)))); !errors.Is(err, ErrInvalidKeyLength) {
		t.Errorf("44-byte text key: %v", err)
	}
}
