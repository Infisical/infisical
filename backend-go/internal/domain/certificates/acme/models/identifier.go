package models

import (
	"regexp"
	"strings"

	"github.com/infisical/api/internal/platform/iputil"
)

var dnsLabel = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)

// Identifier is what an order asks a certificate for. A wildcard DNS identifier keeps its "*." prefix
// here; an authorization stores it without the prefix and with Wildcard set.
type Identifier struct {
	Type  IdentifierType
	Value string
}

// IdentifierCheck carries the instance and profile settings an order's identifiers are checked against.
type IdentifierCheck struct {
	SkipOwnershipVerification bool
	AllowLocalhost            bool
}

// ValidateIdentifiers refuses identifiers the ACME server cannot issue for, then duplicates.
func ValidateIdentifiers(ids []Identifier, check IdentifierCheck) error {
	for _, id := range ids {
		switch id.Type {
		case IdentifierDNS:
			if !ValidDNSIdentifier(id.Value) {
				return UnsupportedIdentifier("Invalid DNS identifier")
			}
			stripped := strings.TrimPrefix(id.Value, "*.")
			if isPrivateIP(stripped) || (!check.AllowLocalhost && strings.ToLower(stripped) == "localhost") {
				return UnsupportedIdentifier("Invalid DNS identifier")
			}
		case IdentifierIP:
			if !iputil.IsValidIP(id.Value) {
				return UnsupportedIdentifier("Invalid IP identifier")
			}
			if !check.SkipOwnershipVerification && isPrivateIP(id.Value) {
				return UnsupportedIdentifier("Private IP addresses are not allowed when ownership verification is enabled")
			}
		default:
			return UnsupportedIdentifier("Only DNS and IP identifiers are supported")
		}
	}
	seen := map[string]bool{}
	for _, id := range ids {
		key := string(id.Type) + ":" + strings.ToLower(id.Value)
		if seen[key] {
			return Malformed("Duplicate identifiers are not permitted")
		}
		seen[key] = true
	}
	return nil
}

// ValidDNSIdentifier accepts a hostname, optionally prefixed by a single "*." wildcard label.
func ValidDNSIdentifier(identifier string) bool {
	domain := identifier
	if strings.HasPrefix(domain, "*.") {
		domain = domain[2:]
		if domain == "" {
			return false
		}
	} else if strings.Contains(domain, "*") {
		return false
	}
	for _, label := range strings.Split(domain, ".") {
		if len(label) < 1 || len(label) > 63 || !dnsLabel.MatchString(label) {
			return false
		}
	}
	return true
}

// IsPrivateIP is false for anything that is not an IP address.
func IsPrivateIP(value string) bool { return isPrivateIP(value) }

func isPrivateIP(value string) bool {
	private, err := iputil.IsPrivateIP(value)
	return err == nil && private
}
