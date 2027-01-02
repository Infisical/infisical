package windowssid

import (
	"testing"

	"github.com/stretchr/testify/require"
)

const computerSID = "S-1-5-21-1111111111-2222222222-3333333333-1105"

var computerSIDBytes = []byte{
	0x01, 0x05, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x15, 0x00, 0x00, 0x00, 0xc7, 0x35, 0x3a, 0x42, 0x8e, 0x6b, 0x74,
	0x84, 0x55, 0xa1, 0xae, 0xc6, 0x51, 0x04, 0x00, 0x00,
}

func TestFromBytes(t *testing.T) {
	sid, err := FromBytes(computerSIDBytes)
	require.NoError(t, err)
	require.Equal(t, computerSID, sid)

	sid, err = FromBytes([]byte{0x01, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05, 0x12, 0x00, 0x00, 0x00})
	require.NoError(t, err)
	require.Equal(t, "S-1-5-18", sid)

	_, err = FromBytes(computerSIDBytes[:20])
	require.Error(t, err)
}

func TestToBytesRoundTrips(t *testing.T) {
	require.Equal(t, computerSIDBytes, ToBytes(computerSID))
}

func TestHasLeadingZeros(t *testing.T) {
	require.True(t, HasLeadingZeros("S-1-5-21-1111111111-2222222222-3333333333-0512"))
	require.False(t, HasLeadingZeros("S-1-5-21-1111111111-2222222222-3333333333-512"))
	require.False(t, HasLeadingZeros("S-1-0-0"))
}

func TestSubAuthoritiesInRange(t *testing.T) {
	require.True(t, SubAuthoritiesInRange(computerSID))
	require.True(t, SubAuthoritiesInRange("S-1-5-21-4294967295"))
	require.False(t, SubAuthoritiesInRange("S-1-5-21-4294967296"))
}

func TestIsValid(t *testing.T) {
	require.True(t, IsValid(computerSID))
	require.False(t, IsValid("S-1-5-21-1111111111-2222222222-3333333333-0512"))
	require.False(t, IsValid("S-1-5-21-4294967296"))
	require.False(t, IsValid("Domain Computers"))
}
