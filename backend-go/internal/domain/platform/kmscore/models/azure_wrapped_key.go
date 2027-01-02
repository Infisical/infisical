package models

import "regexp"

const (
	azureFormatRsaOaep256    = 0x01
	azureHeaderLength        = 2
	azureMaxKeyVersionLength = 64
	azureMaxCiphertextLength = 1024
	azureWrappedKeyMalformed = "This project key was not wrapped by Azure Key Vault, or its stored value is damaged."
)

var azureKeyVersion = regexp.MustCompile(`^[0-9a-zA-Z]{1,64}$`)

// AzureWrappedKey is a project key wrapped by an Azure Key Vault RSA key,
// stored as [0x01][N][N ASCII key-version bytes][ciphertext]. The version is
// kept so unwrap names the exact key version that wrapped it.
type AzureWrappedKey struct {
	KeyVersion string
	Ciphertext []byte
}

func IsAzureKeyVersion(value string) bool { return azureKeyVersion.MatchString(value) }

func NewAzureWrappedKey(keyVersion string, ciphertext []byte) (*AzureWrappedKey, error) {
	if !IsAzureKeyVersion(keyVersion) || len(ciphertext) < 1 || len(ciphertext) > azureMaxCiphertextLength {
		return nil, ruleViolation(azureWrappedKeyMalformed)
	}
	return &AzureWrappedKey{KeyVersion: keyVersion, Ciphertext: ciphertext}, nil
}

func AzureWrappedKeyFromBytes(blob []byte) (*AzureWrappedKey, error) {
	if len(blob) <= azureHeaderLength || blob[0] != azureFormatRsaOaep256 {
		return nil, ruleViolation(azureWrappedKeyMalformed)
	}
	versionLength := int(blob[1])
	ciphertextStart := azureHeaderLength + versionLength
	if versionLength < 1 || versionLength > azureMaxKeyVersionLength || len(blob) <= ciphertextStart {
		return nil, ruleViolation(azureWrappedKeyMalformed)
	}
	return NewAzureWrappedKey(string(blob[azureHeaderLength:ciphertextStart]), blob[ciphertextStart:])
}

func (k *AzureWrappedKey) Bytes() []byte {
	out := []byte{azureFormatRsaOaep256, byte(len(k.KeyVersion))}
	out = append(out, k.KeyVersion...)
	return append(out, k.Ciphertext...)
}
