package x509util

import (
	"crypto/rand"
	"encoding/hex"
	"math/big"
	"time"
)

// ClockSkew widens just-in-time certificates at both ends for hosts whose clocks drift from ours.
const ClockSkew = 2 * time.Minute

// NewSerialNumber returns 20 random bytes as lowercase hex with the sign bit cleared and a
// non-zero first byte, so the DER INTEGER is always positive and 20 bytes long.
func NewSerialNumber() (string, error) {
	b := make([]byte, 20)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	b[0] &= 0x7f
	if b[0] == 0 {
		b[0] = 0x01
	}
	return hex.EncodeToString(b), nil
}

// SerialToBigInt parses a hex serial number.
func SerialToBigInt(serial string) (*big.Int, bool) {
	return new(big.Int).SetString(serial, 16)
}

// SerialToHex prints a certificate serial the way stored serials are written: lowercase hex, even length.
func SerialToHex(n *big.Int) string {
	s := n.Text(16)
	if len(s)%2 == 1 {
		s = "0" + s
	}
	return s
}

func NotBeforeWithClockSkew(t time.Time) time.Time { return t.Add(-ClockSkew) }
func NotAfterWithClockSkew(t time.Time) time.Time  { return t.Add(ClockSkew) }
