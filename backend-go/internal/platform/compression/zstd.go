// Package compression ports backend/src/lib/compression.
//
// To compress data you also encrypt, compress first: ciphertext does not compress. That order is only
// safe when nobody who controls part of the input can observe the output length, or the size difference
// leaks the rest of it (CRIME/BREACH). Check that for your data before reusing this on it.
package compression

import "github.com/klauspost/compress/zstd"

// Both are safe for concurrent use through EncodeAll / DecodeAll.
var (
	encoder, _ = zstd.NewWriter(nil)
	decoder, _ = zstd.NewReader(nil)
)

func CompressZstd(payload []byte) []byte {
	return encoder.EncodeAll(payload, make([]byte, 0, len(payload)/2))
}

func DecompressZstd(compressed []byte) ([]byte, error) {
	return decoder.DecodeAll(compressed, nil)
}
