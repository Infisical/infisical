// Package windowssid converts Windows security identifiers between the "S-1-5-21-..." text form and the binary
// form Active Directory stores in objectSid.
// Spec: backend/src/lib/windows-sid/windows-sid-fns.ts.
package windowssid

import (
	"encoding/binary"
	"errors"
	"regexp"
	"strconv"
	"strings"
)

var pattern = regexp.MustCompile(`^S-1-[0-9]{1,10}(-[0-9]{1,10}){1,14}$`)

const (
	headerBytes        = 8
	subAuthorityBytes  = 4
	maxSubAuthority    = 0xffffffff
	identifierAuthSize = 6
)

// SubAuthoritiesInRange reports whether every sub-authority fits in 32 bits.
func SubAuthoritiesInRange(sid string) bool {
	parts := strings.Split(sid, "-")
	if len(parts) < 3 {
		return true
	}
	for _, part := range parts[3:] {
		n, err := strconv.ParseUint(part, 10, 64)
		if err != nil || n > maxSubAuthority {
			return false
		}
	}
	return true
}

// HasLeadingZeros reports a part written with a leading zero, which never matches the SIDs in a Kerberos ticket.
func HasLeadingZeros(sid string) bool {
	parts := strings.Split(sid, "-")
	for _, part := range parts[1:] {
		if len(part) > 1 && part[0] == '0' {
			return true
		}
	}
	return false
}

func IsValid(sid string) bool {
	return pattern.MatchString(sid) && !HasLeadingZeros(sid) && SubAuthoritiesInRange(sid)
}

// ToBytes encodes a SID that IsValid accepts.
func ToBytes(sid string) []byte {
	parts := strings.Split(sid, "-")
	revision, _ := strconv.ParseUint(parts[1], 10, 8)
	authority, _ := strconv.ParseUint(parts[2], 10, 48)
	subAuthorities := parts[3:]
	out := make([]byte, headerBytes+len(subAuthorities)*subAuthorityBytes)
	out[0] = byte(revision)
	out[1] = byte(len(subAuthorities))
	for i := 0; i < identifierAuthSize; i++ {
		out[2+i] = byte(authority >> (8 * (identifierAuthSize - 1 - i)))
	}
	for i, part := range subAuthorities {
		n, _ := strconv.ParseUint(part, 10, 32)
		binary.LittleEndian.PutUint32(out[headerBytes+i*subAuthorityBytes:], uint32(n))
	}
	return out
}

var errTruncated = errors.New("windowssid: SID is truncated")

// FromBytes decodes the binary objectSid Active Directory returns.
func FromBytes(b []byte) (string, error) {
	if len(b) < headerBytes {
		return "", errTruncated
	}
	count := int(b[1])
	if len(b) < headerBytes+count*subAuthorityBytes {
		return "", errTruncated
	}
	var authority uint64
	for i := 0; i < identifierAuthSize; i++ {
		authority = authority<<8 | uint64(b[2+i])
	}
	parts := []string{"S", strconv.Itoa(int(b[0])), strconv.FormatUint(authority, 10)}
	for i := 0; i < count; i++ {
		parts = append(parts, strconv.FormatUint(uint64(binary.LittleEndian.Uint32(b[headerBytes+i*subAuthorityBytes:])), 10))
	}
	return strings.Join(parts, "-"), nil
}
