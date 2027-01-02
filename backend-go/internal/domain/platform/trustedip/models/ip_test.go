package models_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/trustedip/models"
)

func TestParseAddress_AcceptsTypeScriptForms(t *testing.T) {
	for _, tt := range []struct {
		input, ip, family string
		prefix            int
	}{
		{"192.0.2.7", "192.0.2.7", "ipv4", -1},
		{"192.0.2.7/0", "192.0.2.7", "ipv4", 0},
		{"192.0.2.7/32", "192.0.2.7", "ipv4", 32},
		{"2001:DB8::007/128", "2001:DB8::007", "ipv6", 128},
		{"::ffff:192.0.2.7", "::ffff:192.0.2.7", "ipv6", -1},
		{"fe80::1%eth0", "fe80::1%eth0", "ipv6", -1},
		{"192.0.2.7/ +24suffix/ignored", "192.0.2.7", "ipv4", 24},
	} {
		t.Run(tt.input, func(t *testing.T) {
			got, err := models.ParseAddress(tt.input)
			require.NoError(t, err)
			require.Equal(t, tt.ip, got.IP)
			require.Equal(t, tt.family, got.Family)
			if tt.prefix < 0 {
				require.Nil(t, got.Prefix)
			} else {
				require.Equal(t, tt.prefix, *got.Prefix)
			}
		})
	}
}

func TestParseAddress_RefusesInvalidAddresses(t *testing.T) {
	for _, input := range []string{"", "host.test", "192.0.2.00", "192.0.2.7/", "192.0.2.7/33", "192.0.2.7/-1", "::1/129", "::1/not-a-prefix", "fe80::1%a_"} {
		_, err := models.ParseAddress(input)
		require.ErrorContains(t, err, "The IP is not a valid IPv4, IPv6, or CIDR block", input)
	}
}
