package models

import (
	"crypto/sha256"
	"crypto/subtle"
)

// BuildWrappedKeyPayload returns sha256(label) || key, so a key copied onto a
// row with another label fails to open instead of being handed out.
func BuildWrappedKeyPayload(label string, key []byte) []byte {
	hash := sha256.Sum256([]byte(label))
	return append(hash[:], key...)
}

// OpenWrappedKeyPayload returns nil when the payload was not wrapped for this
// label or is not the expected size.
func OpenWrappedKeyPayload(payload []byte, label string, keyBytes int) []byte {
	hash := sha256.Sum256([]byte(label))
	if len(payload) != len(hash)+keyBytes || subtle.ConstantTimeCompare(payload[:len(hash)], hash[:]) != 1 {
		return nil
	}
	return payload[len(hash):]
}
