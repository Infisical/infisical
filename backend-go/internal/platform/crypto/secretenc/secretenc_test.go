package secretenc

import (
	"errors"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/asymmetric"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
	"github.com/infisical/api/internal/platform/crypto/symmetric"
)

type fixture struct {
	PrivateKey string `json:"privateKey"`
	LatestKey  struct {
		EncryptedKey string `json:"encryptedKey"`
		Nonce        string `json:"nonce"`
		Sender       struct {
			PublicKey string `json:"publicKey"`
		} `json:"sender"`
	} `json:"latestKey"`
	Row struct {
		AccessCiphertext   string `json:"accessCiphertext"`
		AccessIV           string `json:"accessIV"`
		AccessTag          string `json:"accessTag"`
		AccessIDCiphertext string `json:"accessIdCiphertext"`
		AccessIDIV         string `json:"accessIdIV"`
		AccessIDTag        string `json:"accessIdTag"`
	} `json:"row"`
	Decrypted struct {
		Access   string `json:"access"`
		AccessID string `json:"accessId"`
		Refresh  string `json:"refresh"`
	} `json:"decrypted"`
}

func load(t *testing.T) (fixture, SealedProjectKey) {
	t.Helper()
	fips.SetForTest(false)
	t.Cleanup(fips.ResetForTest)
	var f fixture
	vectors.Load(t, "secretEncryption", &f)
	return f, SealedProjectKey{
		EncryptedKey:    f.LatestKey.EncryptedKey,
		Nonce:           f.LatestKey.Nonce,
		SenderPublicKey: f.LatestKey.Sender.PublicKey,
	}
}

func TestIntegrationAuth_DecryptsTSRow(t *testing.T) {
	f, sealed := load(t)
	decryptor, err := Open(sealed, f.PrivateKey)
	if err != nil {
		t.Fatal(err)
	}

	got, err := decryptor.IntegrationAuth(
		Field{f.Row.AccessCiphertext, f.Row.AccessIV, f.Row.AccessTag},
		Field{f.Row.AccessIDCiphertext, f.Row.AccessIDIV, f.Row.AccessIDTag},
		Field{},
	)
	if err != nil {
		t.Fatal(err)
	}
	want := IntegrationAuth{Access: f.Decrypted.Access, AccessID: f.Decrypted.AccessID, Refresh: f.Decrypted.Refresh}
	if got != want || got.Access == "" || got.Refresh != "" {
		t.Errorf("got %+v, want %+v", got, want)
	}

	secret, err := decryptor.Secret(
		Field{f.Row.AccessCiphertext, f.Row.AccessIV, f.Row.AccessTag},
		Field{f.Row.AccessIDCiphertext, f.Row.AccessIDIV, f.Row.AccessIDTag},
		Field{Ciphertext: "only-a-ciphertext"},
	)
	if err != nil || secret != (Secret{Key: want.Access, Value: want.AccessID}) {
		t.Errorf("secret = %+v, %v", secret, err)
	}
}

func TestOpen_Rejections(t *testing.T) {
	f, sealed := load(t)

	withoutSender := sealed
	withoutSender.SenderPublicKey = ""
	if _, err := Open(withoutSender, f.PrivateKey); !errors.Is(err, ErrSenderPublicKeyMissing) || err.Error() != "Latest key sender public key not found" {
		t.Errorf("missing sender key: %v", err)
	}

	stranger, err := asymmetric.GenerateKeyPairNaCl()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Open(sealed, stranger.PrivateKey); err == nil {
		t.Error("another member's private key opened the project key")
	}
}

func TestField_Rejections(t *testing.T) {
	f, sealed := load(t)
	decryptor, err := Open(sealed, f.PrivateKey)
	if err != nil {
		t.Fatal(err)
	}

	tampered := Field{f.Row.AccessIDCiphertext, f.Row.AccessIV, f.Row.AccessTag}
	if _, err := decryptor.Field(tampered); err == nil {
		t.Error("ciphertext swapped between fields decrypted")
	}
	if _, err := decryptor.IntegrationAuth(Field{}, tampered, Field{}); err == nil {
		t.Error("a row with one bad field decrypted")
	}

	other := &Decryptor{projectKey: []byte("ffffffffffffffffffffffffffffffff")}
	if _, err := other.Field(Field{f.Row.AccessCiphertext, f.Row.AccessIV, f.Row.AccessTag}); err == nil {
		t.Error("another project's key decrypted the field")
	}

	short := &Decryptor{projectKey: []byte("short")}
	if _, err := short.Field(Field{f.Row.AccessCiphertext, f.Row.AccessIV, f.Row.AccessTag}); !errors.Is(err, symmetric.ErrInvalidKeyLength) {
		t.Errorf("short key: %v", err)
	}
}
