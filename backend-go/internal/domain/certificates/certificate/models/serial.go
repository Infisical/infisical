package models

import "strings"

// minimalSerialNumber is the serial in lowercase without leading zeros: a parser drops the leading zeros and
// DER sign byte a stored serial may keep.
func minimalSerialNumber(serialNumber string) string {
	minimal := strings.TrimLeft(strings.ToLower(serialNumber), "0")
	if minimal == "" && serialNumber != "" {
		return "0"
	}
	return minimal
}

// SerialNumberLockKey is the advisory lock key every spelling of one serial number shares.
func SerialNumberLockKey(serialNumber string) string {
	return "certificate-serial:" + minimalSerialNumber(serialNumber)
}
