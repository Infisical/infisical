package models

import (
	"bytes"
	"errors"
	"testing"

	"github.com/stretchr/testify/require"
)

func TestGenerateKeyMaterial_MLKEM(t *testing.T) {
	for _, algorithm := range []string{AlgorithmMLKEM768, AlgorithmMLKEM1024} {
		t.Run(algorithm, func(t *testing.T) {
			material, err := GenerateKeyMaterial(KeyUsageEncapsulateDecapsulate, algorithm)
			require.NoError(t, err)

			imported, err := ImportKeyMaterial(material.ExportBytes(), KeyUsageEncapsulateDecapsulate, algorithm)
			require.NoError(t, err)

			spki, err := imported.PublicKey()
			require.NoError(t, err)
			require.Greater(t, len(spki), kemConfigs[algorithm].publicKeyBytes)

			ciphertext, sharedSecret, err := material.Encapsulate()
			require.NoError(t, err)
			require.Len(t, ciphertext, kemConfigs[algorithm].ciphertextBytes)
			require.Len(t, sharedSecret, kemSharedSecretBytes)

			recovered, err := imported.Decapsulate(ciphertext)
			require.NoError(t, err)
			require.Equal(t, sharedSecret, recovered)
		})
	}
}

func TestGenerateKeyMaterial_MLKEM512NotImplemented(t *testing.T) {
	_, err := GenerateKeyMaterial(KeyUsageEncapsulateDecapsulate, AlgorithmMLKEM512)
	require.True(t, IsNotImplemented(err))
}

func TestImportKeyMaterial_MLKEMRejections(t *testing.T) {
	material, err := GenerateKeyMaterial(KeyUsageEncapsulateDecapsulate, AlgorithmMLKEM768)
	require.NoError(t, err)
	der := material.ExportBytes()

	_, err = ImportKeyMaterial(der, KeyUsageEncapsulateDecapsulate, AlgorithmMLKEM1024)
	require.ErrorContains(t, err, "Key material does not match the declared algorithm. Expected ML-KEM-1024 but the key is ML-KEM-768.")

	for name, bad := range map[string][]byte{
		"empty":          {},
		"garbage":        []byte("not a key"),
		"trailing bytes": append(bytes.Clone(der), 0x00),
		"truncated":      der[:len(der)-1],
	} {
		t.Run(name, func(t *testing.T) {
			_, err := ImportKeyMaterial(bad, KeyUsageEncapsulateDecapsulate, AlgorithmMLKEM768)
			require.ErrorContains(t, err, kemInvalidPrivateKeyMessage)
		})
	}
}

func TestKeyMaterial_Decapsulate_WrongCiphertextLength(t *testing.T) {
	material, err := GenerateKeyMaterial(KeyUsageEncapsulateDecapsulate, AlgorithmMLKEM768)
	require.NoError(t, err)
	_, err = material.Decapsulate(make([]byte, 10))
	require.ErrorContains(t, err, "Invalid ciphertext length for ML-KEM-768. Expected 1088 bytes, got 10.")
}

func TestKeyMaterial_WrapKey_RoundTripAndRejections(t *testing.T) {
	material, err := GenerateKeyMaterial(KeyUsageEncapsulateDecapsulate, AlgorithmMLKEM1024)
	require.NoError(t, err)
	plaintext := []byte("a data key to move")

	wrapped, err := material.WrapKey(plaintext)
	require.NoError(t, err)
	require.Equal(t, []byte{kemWrapVersion, 3}, wrapped[:2])
	require.Len(t, wrapped, kemWrapHeaderBytes+1568+kemWrapIVBytes+kemWrapAuthTagBytes+len(plaintext))

	unwrapped, err := material.UnwrapKey(wrapped)
	require.NoError(t, err)
	require.Equal(t, plaintext, unwrapped)

	_, err = material.WrapKey(nil)
	require.ErrorContains(t, err, "Plaintext to wrap cannot be empty.")
	_, err = material.WrapKey(make([]byte, MaxKemWrapPlaintextBytes+1))
	require.ErrorContains(t, err, "Plaintext to wrap cannot exceed 65536 bytes.")

	tamperedTag := bytes.Clone(wrapped)
	tamperedTag[len(tamperedTag)-1] ^= 1
	wrongVersion := bytes.Clone(wrapped)
	wrongVersion[0] = 2
	wrongAlgorithm := bytes.Clone(wrapped)
	wrongAlgorithm[1] = 2
	other, err := GenerateKeyMaterial(KeyUsageEncapsulateDecapsulate, AlgorithmMLKEM1024)
	require.NoError(t, err)
	fromOtherKey, err := other.WrapKey(plaintext)
	require.NoError(t, err)

	for name, bad := range map[string][]byte{
		"tampered": tamperedTag, "wrong version": wrongVersion, "wrong algorithm": wrongAlgorithm,
		"too short": wrapped[:100], "other key": fromOtherKey,
	} {
		t.Run(name, func(t *testing.T) {
			_, err := material.UnwrapKey(bad)
			require.True(t, errors.Is(err, ErrWrappedKeyInvalid), "got %v", err)
		})
	}
}

func TestKeyMaterial_KemOperations_RefuseOtherUsages(t *testing.T) {
	material, err := GenerateKeyMaterial(KeyUsageEncryptDecrypt, AlgorithmAES256GCM)
	require.NoError(t, err)
	_, _, err = material.Encapsulate()
	require.ErrorContains(t, err, "Unsupported key type, expected encapsulate-decapsulate but got encrypt-decrypt")
	_, err = material.UnwrapKey([]byte("x"))
	require.ErrorContains(t, err, "Unsupported key type")
}
