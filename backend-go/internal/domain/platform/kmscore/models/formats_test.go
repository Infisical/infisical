package models

import (
	"bytes"
	"crypto/sha256"
	"testing"
)

func TestDataKey_Encrypt_AppendsTheVersionTrailer(t *testing.T) {
	key, err := GenerateDataKey()
	if err != nil {
		t.Fatal(err)
	}
	blob, err := key.Encrypt([]byte("secret"))
	if err != nil {
		t.Fatal(err)
	}
	// iv(12) || ciphertext || tag(16) || "v01"
	if len(blob) != 12+len("secret")+16+3 || string(blob[len(blob)-3:]) != "v01" {
		t.Fatalf("blob is %d bytes ending %q", len(blob), blob[len(blob)-3:])
	}
	plain, err := key.Decrypt(blob)
	if err != nil || string(plain) != "secret" {
		t.Fatalf("%q, %v", plain, err)
	}
}

func TestDataKey_Decrypt_RefusesAnotherKeyAndTamperedBlobs(t *testing.T) {
	key, _ := GenerateDataKey()
	other, _ := GenerateDataKey()
	blob, err := key.Encrypt([]byte("secret"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := other.Decrypt(blob); err == nil {
		t.Fatal("another key opened the blob")
	}
	tampered := bytes.Clone(blob)
	tampered[13] ^= 1
	if _, err := key.Decrypt(tampered); err == nil {
		t.Fatal("a tampered blob was opened")
	}
}

func TestWrappedKeyPayload_IsBoundToItsLabel(t *testing.T) {
	key := bytes.Repeat([]byte{7}, 32)
	payload := BuildWrappedKeyPayload("project-data-key", key)

	label := sha256.Sum256([]byte("project-data-key"))
	if !bytes.Equal(payload, append(label[:], key...)) {
		t.Fatal("payload is not sha256(label) || key")
	}
	if got := OpenWrappedKeyPayload(payload, "project-data-key", 32); !bytes.Equal(got, key) {
		t.Fatalf("opened %x", got)
	}
	if got := OpenWrappedKeyPayload(payload, "org-data-key", 32); got != nil {
		t.Fatal("a payload opened under another label")
	}
	if got := OpenWrappedKeyPayload(payload[:len(payload)-1], "project-data-key", 32); got != nil {
		t.Fatal("a short payload was opened")
	}
}

func TestAzureWrappedKey_RoundTripsItsKeyVersion(t *testing.T) {
	wrapped, err := NewAzureWrappedKey("abc123", []byte("ciphertext"))
	if err != nil {
		t.Fatal(err)
	}
	blob := wrapped.Bytes()
	want := append([]byte{0x01, 6}, []byte("abc123ciphertext")...)
	if !bytes.Equal(blob, want) {
		t.Fatalf("blob %x, want %x", blob, want)
	}
	if _, err := AzureWrappedKeyFromBytes(blob); err != nil {
		t.Fatal(err)
	}
}

func TestAzureWrappedKey_RefusesMalformedValues(t *testing.T) {
	const message = "This project key was not wrapped by Azure Key Vault, or its stored value is damaged."
	for name, blob := range map[string][]byte{
		"empty":             {},
		"unknown format":    append([]byte{0x02, 3}, []byte("abcdata")...),
		"version too long":  append([]byte{0x01, 200}, []byte("abc")...),
		"version not ascii": {0x01, 2, 0xff, 0xfe, 1, 2, 3},
	} {
		if _, err := AzureWrappedKeyFromBytes(blob); err == nil || err.Error() == "" {
			t.Errorf("%s: accepted", name)
		} else if !bytes.Contains([]byte(err.Error()), []byte(message)) {
			t.Errorf("%s: got %q", name, err.Error())
		}
	}
	if _, err := NewAzureWrappedKey("not valid!", []byte("x")); err == nil {
		t.Error("an invalid key version was accepted")
	}
	if !IsAzureKeyVersion("0aZ9") || IsAzureKeyVersion("") || IsAzureKeyVersion("a-b") {
		t.Error("IsAzureKeyVersion disagrees with [0-9a-zA-Z]{1,64}")
	}
}
