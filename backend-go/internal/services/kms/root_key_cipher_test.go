package kms

import (
	"bytes"
	"testing"
)

func TestEncryptWithRootKey_RoundTrip(t *testing.T) {
	service := &Service{rootEncryptionKey: bytes.Repeat([]byte{7}, 32)}
	plaintext := []byte("1//refresh-token")

	blob, err := service.EncryptWithRootKey(plaintext)
	if err != nil {
		t.Fatal(err)
	}
	// 12-byte IV, ciphertext, 16-byte GCM tag, and no version suffix.
	if len(blob) != 12+len(plaintext)+16 {
		t.Fatalf("blob is %d bytes", len(blob))
	}
	decrypted, err := service.DecryptWithRootKey(blob)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(decrypted, plaintext) {
		t.Fatalf("decrypted %q", decrypted)
	}

	other := &Service{rootEncryptionKey: bytes.Repeat([]byte{8}, 32)}
	if _, err := other.DecryptWithRootKey(blob); err == nil {
		t.Fatal("decrypted with a different root key")
	}
}

func TestEncryptWithRootKey_RootKeyNotLoaded(t *testing.T) {
	service := &Service{}
	if _, err := service.EncryptWithRootKey([]byte("token")); err == nil {
		t.Fatal("encrypted without a root key")
	}
	if _, err := service.DecryptWithRootKey(make([]byte, 40)); err == nil {
		t.Fatal("decrypted without a root key")
	}
}
