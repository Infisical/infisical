package iputil

import (
	"testing"

	"github.com/stretchr/testify/require"
)

func TestExtractIPDetails_AddressAndCIDR(t *testing.T) {
	got, err := ExtractIPDetails("10.0.0.1")
	require.NoError(t, err)
	require.Equal(t, TrustedIP{IPAddress: "10.0.0.1", Type: IPv4}, got)

	got, err = ExtractIPDetails("2001:db8::/32")
	require.NoError(t, err)
	require.Equal(t, "2001:db8::", got.IPAddress)
	require.Equal(t, IPv6, got.Type)
	require.Equal(t, 32, *got.Prefix)

	_, err = ExtractIPDetails("not-an-ip/8")
	require.Error(t, err)
}

func TestIsValidIPOrCIDR(t *testing.T) {
	for input, want := range map[string]bool{
		"1.2.3.4": true, "::1": true, "1.2.3.4/32": true, "1.2.3.4/33": false, "::/129": false,
		"::/128": true, "1.2.3.4/": false, "1.2.3/8": false, "example.com": false, "1.2.3.4/x": false,
	} {
		require.Equal(t, want, IsValidIPOrCIDR(input), input)
	}
}

func TestCheckIPAgainstBlocklist(t *testing.T) {
	prefix := 24
	zero := 0
	trusted := []TrustedIP{{IPAddress: "192.168.1.0", Type: IPv4, Prefix: &prefix}, {IPAddress: "::1", Type: IPv6}}
	require.NoError(t, CheckIPAgainstBlocklist("192.168.1.77", trusted))
	require.NoError(t, CheckIPAgainstBlocklist("::1", trusted))
	require.NoError(t, CheckIPAgainstBlocklist("8.8.8.8", []TrustedIP{{IPAddress: "0.0.0.0", Type: IPv4, Prefix: &zero}}))

	require.EqualError(t, CheckIPAgainstBlocklist("garbage", trusted), "Failed to extract IP details")
	for _, ip := range []string{"192.168.2.1", "::2"} {
		err := CheckIPAgainstBlocklist(ip, trusted)
		require.ErrorContains(t, err, "You are not allowed to access this resource from the current IP address", ip)
	}
	// An IPv4 /0 entry must not admit an IPv6 caller.
	require.Error(t, CheckIPAgainstBlocklist("::1", []TrustedIP{{IPAddress: "0.0.0.0", Type: IPv4, Prefix: &zero}}))
	require.Error(t, CheckIPAgainstBlocklist("1.1.1.1", nil))
}

func TestGetIPRange(t *testing.T) {
	for ip, want := range map[string]string{
		"0.1.2.3": "unspecified", "255.255.255.255": "broadcast", "224.0.0.1": "multicast", "169.254.169.254": "linkLocal",
		"127.0.0.1": "loopback", "100.64.0.1": "carrierGradeNat", "10.1.1.1": "private", "172.31.0.1": "private",
		"192.168.0.1": "private", "198.18.0.1": "reserved", "8.8.8.8": "unicast",
		"::": "unspecified", "::1": "loopback", "ff02::1": "multicast", "fe80::1": "linkLocal", "fd00::1": "uniqueLocal",
		"::ffff:127.0.0.1": "ipv4Mapped", "2002:7f00:1::": "reserved", "64:ff9b::7f00:1": "reserved", "2606:4700::1": "unicast",
	} {
		got, err := GetIPRange(ip)
		require.NoError(t, err, ip)
		require.Equal(t, want, got, ip)
	}
	_, err := GetIPRange("nope")
	require.ErrorContains(t, err, "Invalid IP address")

	private, err := IsPrivateIP("10.0.0.1")
	require.NoError(t, err)
	require.True(t, private)
}
