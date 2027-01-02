package models

import (
	"errors"

	"github.com/google/uuid"
)

// UnchangedCredential is the value the frontend sends back for a secret it was never shown, meaning
// "keep what is stored".
const UnchangedCredential = "__INFISICAL_UNCHANGED__"

// DNSProvider is AcmeDnsProvider: where ACME DNS-01 challenge records are written.
type DNSProvider string

const (
	DNSRoute53     DNSProvider = "route53"
	DNSCloudflare  DNSProvider = "cloudflare"
	DNSMadeEasy    DNSProvider = "dns-made-easy"
	DNSAzure       DNSProvider = "azure-dns"
	DNSPowerDNS    DNSProvider = "powerdns"
	DNSGCPCloudDNS DNSProvider = "gcp-cloud-dns"
	DNSUltraDNS    DNSProvider = "ultradns"
	DNSRFC2136     DNSProvider = "rfc2136"
)

// DNSProviders is every DNSProvider, in the order of the TS enum.
var DNSProviders = []DNSProvider{DNSRoute53, DNSCloudflare, DNSMadeEasy, DNSAzure, DNSPowerDNS, DNSGCPCloudDNS,
	DNSUltraDNS, DNSRFC2136}

// ACMEConfig is an ACME CA's configuration. EABHMACKey is a secret and never leaves the server.
type ACMEConfig struct {
	DNSAppConnectionID uuid.UUID
	DNSProvider        DNSProvider
	HostedZoneID       string
	DirectoryURL       string
	AccountEmail       string
	EABKid             *string
	EABHMACKey         *string
	DNSResolver        *string
}

// Stored is the JSON configuration column for an ACME CA (the DNS connection has its own column).
func (c *ACMEConfig) Stored() map[string]any {
	m := map[string]any{
		"directoryUrl": c.DirectoryURL, "accountEmail": c.AccountEmail,
		"dnsProvider": string(c.DNSProvider), "hostedZoneId": c.HostedZoneID,
	}
	putOptional(m, "eabKid", c.EABKid)
	putOptional(m, "eabHmacKey", c.EABHMACKey)
	putOptional(m, "dnsResolver", c.DNSResolver)
	return m
}

// KeepStoredEABHMACKey resolves the EAB HMAC key of an update: absent or the unchanged marker keeps
// the stored key, an empty string clears it.
func (c *ACMEConfig) KeepStoredEABHMACKey(stored map[string]any) {
	switch {
	case c.EABHMACKey == nil || *c.EABHMACKey == UnchangedCredential:
		c.EABHMACKey = optionalString(stored, "eabHmacKey")
	case *c.EABHMACKey == "":
		c.EABHMACKey = nil
	}
}

// ACMEConfiguration decodes an ACME CA's configuration (castDbEntryToAcmeCertificateAuthority).
func (c *CertificateAuthority) ACMEConfiguration() ACMEConfig {
	cfg := c.rec.Configuration
	out := ACMEConfig{
		DNSProvider:  DNSProvider(stringField(cfg, "dnsProvider")),
		HostedZoneID: stringField(cfg, "hostedZoneId"),
		DirectoryURL: stringField(cfg, "directoryUrl"),
		AccountEmail: stringField(cfg, "accountEmail"),
		EABKid:       optionalString(cfg, "eabKid"),
		EABHMACKey:   optionalString(cfg, "eabHmacKey"),
		DNSResolver:  optionalString(cfg, "dnsResolver"),
	}
	if c.rec.DNSAppConnectionID != nil {
		out.DNSAppConnectionID = *c.rec.DNSAppConnectionID
	}
	return out
}

// ErrMalformed and the errors below are the TS cast refusals for rows missing what their type needs.
var (
	ErrAzureADCSConnectionMissing = errors.New("Azure ADCS connection ID is missing from certificate authority configuration") //nolint:staticcheck // the message matches the TS backend
	ErrADCSConnectionMissing      = errors.New("ADCS app connection ID is missing from certificate authority configuration")
	ErrADCSNameMissing            = errors.New("ADCS CA name is missing from certificate authority configuration")
	ErrAWSPCAConnectionMissing    = errors.New("AWS app connection ID is missing from certificate authority configuration")
	ErrAWSPCAIncomplete           = errors.New("AWS PCA configuration is incomplete — missing ARN or region")
)

// CheckComplete refuses a stored CA that lacks what its type needs, as the TS cast functions do on
// every read.
func (c *CertificateAuthority) CheckComplete() error {
	cfg := c.rec.Configuration
	switch c.rec.Type {
	case TypeAzureADCS:
		if c.rec.DNSAppConnectionID == nil {
			return ErrAzureADCSConnectionMissing
		}
	case TypeADCS:
		if c.rec.AppConnectionID == nil {
			return ErrADCSConnectionMissing
		}
		if stringField(cfg, "caName") == "" {
			return ErrADCSNameMissing
		}
	case TypeAWSPCA:
		if c.rec.AppConnectionID == nil {
			return ErrAWSPCAConnectionMissing
		}
		if stringField(cfg, "certificateAuthorityArn") == "" || stringField(cfg, "region") == "" {
			return ErrAWSPCAIncomplete
		}
	case TypeACME, TypeDigiCert, TypeAWSACMPublicCA, TypeVenafiTPP, TypeGoDaddy, TypeGCPCAS, TypeZeroSSL:
	}
	return nil
}

func stringField(m map[string]any, key string) string {
	s, ok := m[key].(string)
	if !ok {
		return ""
	}
	return s
}

func optionalString(m map[string]any, key string) *string {
	s, ok := m[key].(string)
	if !ok {
		return nil
	}
	return &s
}

func putOptional(m map[string]any, key string, v *string) {
	if v != nil {
		m[key] = *v
	}
}

// AWSPCAConfig is an AWS Private CA's configuration: the CA in AWS and the AWS connection that reaches it.
type AWSPCAConfig struct {
	AppConnectionID         uuid.UUID
	CertificateAuthorityARN string
	Region                  string
}

// Stored is the JSON configuration column for an AWS Private CA (the connection has its own column).
func (c AWSPCAConfig) Stored() map[string]any {
	return map[string]any{"certificateAuthorityArn": c.CertificateAuthorityARN, "region": c.Region}
}
