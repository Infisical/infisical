package asymmetric

import (
	"errors"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/b64"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
	"github.com/infisical/api/internal/platform/errutil"
)

type scheme struct {
	Alice  KeyPair
	Bob    KeyPair
	Sealed Encrypted
}

type fixture struct {
	Plaintext string
	NaCl      scheme `json:"nacl"`
	FIPS      scheme `json:"fips"`
}

func load(t *testing.T) fixture {
	var f fixture
	vectors.Load(t, "asymmetric", &f)
	return f
}

func TestDecryptNaCl_TypeScriptCiphertext(t *testing.T) {
	f := load(t)
	got, err := DecryptNaCl(DecryptInput{
		Ciphertext: f.NaCl.Sealed.Ciphertext, Nonce: f.NaCl.Sealed.Nonce,
		PublicKey: f.NaCl.Alice.PublicKey, PrivateKey: f.NaCl.Bob.PrivateKey,
	})
	if err != nil || got != f.Plaintext {
		t.Fatalf("got %q, %v", got, err)
	}
}

func TestDecryptFIPS_TypeScriptCiphertext(t *testing.T) {
	f := load(t)
	got, err := DecryptFIPS(DecryptInput{
		Ciphertext: f.FIPS.Sealed.Ciphertext, Nonce: f.FIPS.Sealed.Nonce,
		PublicKey: f.FIPS.Alice.PublicKey, PrivateKey: f.FIPS.Bob.PrivateKey,
	})
	if err != nil || got != f.Plaintext {
		t.Fatalf("got %q, %v", got, err)
	}
}

func TestModeDispatch_RoundTrip(t *testing.T) {
	t.Cleanup(fips.ResetForTest)

	for _, fipsEnabled := range []bool{false, true} {
		fips.SetForTest(fipsEnabled)

		alice, err := GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		bob, err := GenerateKeyPair()
		if err != nil {
			t.Fatal(err)
		}
		wantKeyBytes := 32
		if fipsEnabled {
			wantKeyBytes = 44 // X25519 SPKI DER
		}
		if n := len(b64.DecodeLenient(alice.PublicKey)); n != wantKeyBytes {
			t.Errorf("fips=%v: public key is %d bytes, want %d", fipsEnabled, n, wantKeyBytes)
		}

		sealed, err := Encrypt("project key ✓", bob.PublicKey, alice.PrivateKey)
		if err != nil {
			t.Fatal(err)
		}
		if n := len(b64.DecodeLenient(sealed.Nonce)); n != 24 {
			t.Errorf("fips=%v: nonce is %d bytes, want 24", fipsEnabled, n)
		}
		got, err := Decrypt(DecryptInput{Ciphertext: sealed.Ciphertext, Nonce: sealed.Nonce, PublicKey: alice.PublicKey, PrivateKey: bob.PrivateKey})
		if err != nil || got != "project key ✓" {
			t.Errorf("fips=%v: round trip %q, %v", fipsEnabled, got, err)
		}

		eve, _ := GenerateKeyPair()
		if _, err := Decrypt(DecryptInput{Ciphertext: sealed.Ciphertext, Nonce: sealed.Nonce, PublicKey: alice.PublicKey, PrivateKey: eve.PrivateKey}); err == nil {
			t.Errorf("fips=%v: decrypted with the wrong private key", fipsEnabled)
		}
	}
}

func TestDecrypt_RejectsBeforeInitialize(t *testing.T) {
	fips.ResetForTest()
	if _, err := Decrypt(DecryptInput{}); err == nil {
		t.Fatal("expected the not-initialized error")
	}
}

func TestDecryptNaCl_Rejections(t *testing.T) {
	f := load(t)
	valid := DecryptInput{
		Ciphertext: f.NaCl.Sealed.Ciphertext, Nonce: f.NaCl.Sealed.Nonce,
		PublicKey: f.NaCl.Alice.PublicKey, PrivateKey: f.NaCl.Bob.PrivateKey,
	}

	wrongKey := valid
	wrongKey.PrivateKey = f.NaCl.Alice.PrivateKey
	if _, err := DecryptNaCl(wrongKey); err == nil || err.Error() != "Invalid ciphertext or keys" {
		t.Errorf("wrong key: %v", err)
	}

	notBase64 := valid
	notBase64.Ciphertext = "not base64!"
	if _, err := DecryptNaCl(notBase64); err == nil {
		t.Error("accepted malformed base64")
	}

	fipsKey := valid
	fipsKey.PublicKey = f.FIPS.Alice.PublicKey
	if _, err := DecryptNaCl(fipsKey); err == nil {
		t.Error("accepted a DER key as a NaCl key")
	}
}

func TestDecryptFIPS_Rejections(t *testing.T) {
	f := load(t)
	valid := DecryptInput{
		Ciphertext: f.FIPS.Sealed.Ciphertext, Nonce: f.FIPS.Sealed.Nonce,
		PublicKey: f.FIPS.Alice.PublicKey, PrivateKey: f.FIPS.Bob.PrivateKey,
	}

	wrongKey := valid
	wrongKey.PrivateKey = f.FIPS.Alice.PrivateKey
	_, err := DecryptFIPS(wrongKey)
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Name != "CryptographyError" || appErr.Message != "Invalid ciphertext or keys" {
		t.Errorf("wrong key: %v", err)
	}

	naclKey := valid
	naclKey.PublicKey = f.NaCl.Alice.PublicKey
	if _, err := DecryptFIPS(naclKey); err == nil {
		t.Error("accepted a raw NaCl key as a DER key")
	}
}
