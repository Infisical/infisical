package cipher_test

import (
	"bytes"
	"encoding/base64"
	"errors"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/cipher"
)

func TestAlgorithm_RoundTripAndKeyLength(t *testing.T) {
	plaintext := []byte("kms payload")
	for algorithm, keyLength := range map[cipher.Algorithm]int{cipher.AES256GCM: 32, cipher.AES128GCM: 16} {
		key := bytes.Repeat([]byte{7}, keyLength)
		blob, err := algorithm.Encrypt(plaintext, key)
		if err != nil || len(blob) != 12+len(plaintext)+16 {
			t.Fatalf("%s: Encrypt = %d bytes, %v", algorithm, len(blob), err)
		}
		got, err := algorithm.Decrypt(blob, key)
		if err != nil || !bytes.Equal(got, plaintext) {
			t.Errorf("%s: Decrypt = %q, %v", algorithm, got, err)
		}

		// A key of the other algorithm's size is a valid AES key, but not for this algorithm.
		otherKey := bytes.Repeat([]byte{7}, 48-keyLength)
		if _, err := algorithm.Encrypt(plaintext, otherKey); !errors.Is(err, cipher.ErrInvalidKeyLength) {
			t.Errorf("%s: Encrypt with a %d-byte key: %v", algorithm, len(otherKey), err)
		}
		if _, err := algorithm.Decrypt(blob, otherKey); !errors.Is(err, cipher.ErrInvalidKeyLength) {
			t.Errorf("%s: Decrypt with a %d-byte key: %v", algorithm, len(otherKey), err)
		}
	}
	if cipher.ErrInvalidKeyLength.Error() != "Invalid key length" {
		t.Errorf("error text %q", cipher.ErrInvalidKeyLength)
	}
	if _, err := cipher.Algorithm("aes-192-gcm").Encrypt(plaintext, make([]byte, 24)); err == nil {
		t.Error("unsupported algorithm accepted")
	}
}

// Blobs produced by symmetricCipherService in the TS backend.
func TestAlgorithm_DecryptsTypeScriptBlobs(t *testing.T) {
	for _, v := range []struct {
		algorithm cipher.Algorithm
		key, blob string
	}{
		{cipher.AES256GCM, "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=", "1/XSS/eryz9JMje8Hetdk0Yaq4XVyOogV4OAp1BvSJBY6J4okPvUarsACNI08PSxCDA7ZUKlfag="},
		{cipher.AES128GCM, "AAECAwQFBgcICQoLDA0ODw==", "mMB98GQ0y6dAfM5PpmipN8sR5qpL8o5ZXaJTugh9NeQfX9PGpsVVkorYNrVnqre66xiHcRIwed8="},
	} {
		key, _ := base64.StdEncoding.DecodeString(v.key)
		blob, err := base64.StdEncoding.DecodeString(v.blob)
		if err != nil {
			t.Fatal(err)
		}
		got, err := v.algorithm.Decrypt(blob, key)
		if err != nil || string(got) != "cross-language cipher vector" {
			t.Errorf("%s: %q, %v", v.algorithm, got, err)
		}
	}
}
