package models_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
)

func TestValidateName(t *testing.T) {
	for name, ok := range map[string]bool{"my-ca": true, "a": true, "": false, "My-CA": false, "under_score": false, "-lead": false} {
		if err := models.ValidateName(name); (err == nil) != ok {
			t.Errorf("ValidateName(%q) = %v", name, err)
		}
	}
}

func TestACMEValidateZone(t *testing.T) {
	cases := []struct {
		provider models.DNSProvider
		zone     string
		ok       bool
	}{
		{models.DNSGCPCloudDNS, "projects/my-project/managedZones/zone-1", true},
		{models.DNSGCPCloudDNS, "my-zone", false},
		{models.DNSRFC2136, "", true},
		{models.DNSRFC2136, "example.com", true},
		{models.DNSRFC2136, "bad zone", false},
		{models.DNSCloudflare, "anything", true},
	}
	for _, tc := range cases {
		err := (&models.ACMEConfig{DNSProvider: tc.provider, HostedZoneID: tc.zone}).ValidateZone()
		if (err == nil) != tc.ok {
			t.Errorf("%s %q: %v", tc.provider, tc.zone, err)
		}
	}
}

func TestACMEValidateResolver(t *testing.T) {
	resolver := func(s string) *models.ACMEConfig { return &models.ACMEConfig{DNSResolver: &s} }
	if err := resolver("8.8.8.8").ValidateResolver(false); err != nil {
		t.Fatal(err)
	}
	if err := resolver("dns.google").ValidateResolver(true); err == nil || err.Error() != "DNS resolver must be a valid IP address, not a hostname" {
		t.Fatalf("hostname: %v", err)
	}
	if err := resolver("127.0.0.1").ValidateResolver(false); err == nil || err.Error() != "Private/internal IP addresses are not allowed as DNS resolvers" {
		t.Fatalf("internal: %v", err)
	}
	if err := resolver("10.1.2.3").ValidateResolver(true); err != nil {
		t.Fatalf("allowed internal: %v", err)
	}
}

func TestKeepStoredEABHMACKey(t *testing.T) {
	stored := map[string]any{"eabHmacKey": "secret"}
	unchanged := models.UnchangedCredential
	cfg := models.ACMEConfig{EABHMACKey: &unchanged}
	cfg.KeepStoredEABHMACKey(stored)
	if cfg.EABHMACKey == nil || *cfg.EABHMACKey != "secret" {
		t.Fatal("sentinel must keep the stored key")
	}
	cfg = models.ACMEConfig{}
	cfg.KeepStoredEABHMACKey(stored)
	if cfg.EABHMACKey == nil || *cfg.EABHMACKey != "secret" {
		t.Fatal("absent key must keep the stored key")
	}
	empty := ""
	cfg = models.ACMEConfig{EABHMACKey: &empty}
	cfg.KeepStoredEABHMACKey(stored)
	if cfg.EABHMACKey != nil {
		t.Fatal("empty key must clear it")
	}
}
