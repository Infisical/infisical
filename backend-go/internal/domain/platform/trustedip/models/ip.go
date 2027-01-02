package models

import (
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

type Address struct {
	IP     string
	Family string
	Prefix *int
}

type Entry struct {
	ID                   uuid.UUID
	ProjectID            string
	Address              Address
	Active               *bool
	Comment              *string
	CreatedAt, UpdatedAt time.Time
}

var decimalPrefix = regexp.MustCompile(`^[+-]?\d+`)
var ipv6Zone = regexp.MustCompile(`^[A-Za-z0-9.:-]+$`)

func ParseAddress(input string) (Address, error) {
	invalid := func() (Address, error) {
		return Address{}, errutil.BadRequest("The IP is not a valid IPv4, IPv6, or CIDR block")
	}
	raw, suffix, cidr := strings.Cut(input, "/")
	ip, err := netip.ParseAddr(raw)
	if err != nil {
		return invalid()
	}
	if zone := ip.Zone(); zone != "" && !ipv6Zone.MatchString(zone) {
		return invalid()
	}
	out, maxPrefix := Address{IP: raw, Family: "ipv6"}, 128
	if ip.Is4() {
		out.Family, maxPrefix = "ipv4", 32
	}
	if cidr {
		// The TS parser reads the decimal prefix of the first slash-delimited suffix.
		suffix, _, _ = strings.Cut(suffix, "/")
		prefix, err := strconv.Atoi(decimalPrefix.FindString(strings.TrimSpace(strings.TrimPrefix(suffix, "\uFEFF"))))
		if err != nil || prefix < 0 || prefix > maxPrefix {
			return invalid()
		}
		out.Prefix = &prefix
	}
	return out, nil
}
