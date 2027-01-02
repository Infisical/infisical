package models

import (
	"fmt"
	"net/netip"
	"regexp"
	"strings"
)

var gcpCloudDNSZone = regexp.MustCompile(`^projects/[a-z][a-z0-9-]{4,28}[a-z0-9]/managedZones/[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$`)

var dnsLabel = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

// ValidateZone checks the provider-specific shape of the hosted zone.
func (c *ACMEConfig) ValidateZone() error {
	switch c.DNSProvider {
	case DNSGCPCloudDNS:
		if !gcpCloudDNSZone.MatchString(c.HostedZoneID) {
			return fmt.Errorf("Invalid Google Cloud DNS zone '%s'. Expected format: projects/{projectId}/managedZones/{zoneName}", c.HostedZoneID) //nolint:staticcheck // the message matches the TS backend
		}
	case DNSRFC2136:
		if c.HostedZoneID != "" && !validDNSName(c.HostedZoneID) {
			return fmt.Errorf("Invalid DNS zone '%s'. Enter a zone name such as example.com, or leave it empty to detect the zone from the DNS server.", c.HostedZoneID) //nolint:staticcheck // the message matches the TS backend
		}
	case DNSRoute53, DNSCloudflare, DNSMadeEasy, DNSAzure, DNSPowerDNS, DNSUltraDNS:
	}
	return nil
}

// ValidateResolver refuses a DNS resolver that is not an IP literal, or that is internal unless allowed.
func (c *ACMEConfig) ValidateResolver(allowInternal bool) error {
	if c.DNSResolver == nil || *c.DNSResolver == "" {
		return nil
	}
	addr, err := netip.ParseAddr(*c.DNSResolver)
	if err != nil {
		return fmt.Errorf("DNS resolver must be a valid IP address, not a hostname")
	}
	if !allowInternal && isInternalIP(addr) {
		return fmt.Errorf("Private/internal IP addresses are not allowed as DNS resolvers") //nolint:staticcheck // the message matches the TS backend
	}
	return nil
}

func isInternalIP(addr netip.Addr) bool {
	addr = addr.Unmap()
	return addr.IsPrivate() || addr.IsLoopback() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() ||
		addr.IsUnspecified() || addr.IsMulticast() || netip.MustParsePrefix("100.64.0.0/10").Contains(addr) ||
		netip.MustParsePrefix("0.0.0.0/8").Contains(addr)
}

func validDNSName(name string) bool {
	normalized := strings.TrimSuffix(strings.ToLower(strings.TrimSpace(name)), ".")
	if normalized == "" {
		return false
	}
	for _, label := range strings.Split(normalized, ".") {
		if len(label) > 63 || !dnsLabel.MatchString(label) {
			return false
		}
	}
	return true
}
