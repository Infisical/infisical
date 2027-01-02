package models

import "encoding/binary"

const (
	kmsVersionV1         = "v01"
	kmsVersionV2         = "v02"
	kmsVersionBlobLength = 3
	keyVersionBlobLength = 4
	// Anything shorter that ends in "v02" is malformed and is read as v01
	// instead of reading out of bounds.
	minV02BlobLength = gcmIVLength + gcmTagLength + keyVersionBlobLength + kmsVersionBlobLength
)

// Ciphertext is a blob an internal KMS key produced, split from its trailer.
type Ciphertext struct {
	CipherText []byte
	// KeyVersion is 0 for a v01 blob, which names no version: every version is a candidate.
	KeyVersion uint32
}

// EncodeCiphertextForKey appends the trailer. v02 ([ct][u32BE version]"v02")
// is only written for version > 1, so never-rotated keys keep producing v01.
func EncodeCiphertextForKey(encrypted []byte, keyVersion int) []byte {
	if keyVersion <= 1 {
		return EncodeCiphertextV01(encrypted)
	}
	out := make([]byte, 0, len(encrypted)+keyVersionBlobLength+kmsVersionBlobLength)
	out = append(out, encrypted...)
	out = binary.BigEndian.AppendUint32(out, uint32(keyVersion)) //nolint:gosec // versions are small positive counters
	return append(out, kmsVersionV2...)
}

func EncodeCiphertextV01(encrypted []byte) []byte {
	out := make([]byte, 0, len(encrypted)+kmsVersionBlobLength)
	out = append(out, encrypted...)
	return append(out, kmsVersionV1...)
}

// StripCiphertextV01 drops the last three bytes, whatever they are, as the TS backend does.
func StripCiphertextV01(blob []byte) []byte {
	if len(blob) < kmsVersionBlobLength {
		return nil
	}
	return blob[:len(blob)-kmsVersionBlobLength]
}

// DecodeCiphertext detects v02 by its structure too, never by the trailer alone.
func DecodeCiphertext(blob []byte) Ciphertext {
	if len(blob) >= minV02BlobLength && string(blob[len(blob)-kmsVersionBlobLength:]) == kmsVersionV2 {
		offset := len(blob) - kmsVersionBlobLength - keyVersionBlobLength
		return Ciphertext{CipherText: blob[:offset], KeyVersion: binary.BigEndian.Uint32(blob[offset:])}
	}
	return Ciphertext{CipherText: StripCiphertextV01(blob)}
}
