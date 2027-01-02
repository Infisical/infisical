package egress_test

import (
	"errors"
	"fmt"
	"testing"

	"github.com/infisical/api/internal/platform/egress"
)

func TestHostRefusalMessage(t *testing.T) {
	blocked := fmt.Errorf("dial tcp: %w", egress.ErrBlocked)
	reserved := fmt.Errorf("dial tcp: %w", egress.ErrReserved)

	cases := []struct {
		name    string
		refusal egress.HostRefusal
		err     error
		want    string
	}{
		{
			name:    "private address on a self-hosted instance",
			refusal: egress.HostRefusal{Host: "DB.Example.com:5432"},
			err:     blocked,
			want:    "Private IP addresses (db.example.com) are not allowed. If you are self-hosting, you can allow private IP addresses by setting the ''ALLOW_INTERNAL_IP_CONNECTIONS'' environment variable to 'true' on your instance.",
		},
		{
			name:    "localhost for a dynamic secret",
			refusal: egress.HostRefusal{Host: "localhost", IsDynamicSecret: true},
			err:     blocked,
			want:    "Local host IP addresses (localhost) are not allowed. If you are self-hosting, you can allow local host IP addresses by setting the ''DYNAMIC_SECRET_ALLOW_INTERNAL_IP'' environment variable to 'true' on your instance.",
		},
		{
			name:    "cloud gets no hint",
			refusal: egress.HostRefusal{Host: "10.0.0.1", IsCloud: true},
			err:     blocked,
			want:    "Private IP addresses (10.0.0.1) are not allowed.",
		},
		{
			name:    "Infisical's own host",
			refusal: egress.HostRefusal{Host: "redis.internal"},
			err:     reserved,
			want:    "The host redis.internal belongs to a service that is in-use by Infisical, such as the Infisical database or Redis instance. You cannot use hosts that are in-use by Infisical.",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := tc.refusal.Message(tc.err)
			if !ok || got != tc.want {
				t.Fatalf("got (%q, %v), want %q", got, ok, tc.want)
			}
		})
	}

	if _, ok := (egress.HostRefusal{Host: "db"}).Message(errors.New("connection refused")); ok {
		t.Fatal("an ordinary dial failure is not a refusal")
	}
}
