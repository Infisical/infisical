package handler

import (
	"encoding/json"
	"slices"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/externalca/models"
	awsconn "github.com/infisical/api/internal/domain/platform/appconnection/providers/aws"
	"github.com/infisical/api/internal/platform/errutil"
)

type certificateAuthority struct {
	ID                   uuid.UUID `json:"id"`
	ProjectID            string    `json:"projectId"`
	EnableDirectIssuance bool      `json:"enableDirectIssuance"`
	Name                 string    `json:"name"`
	HasDeleteProtection  bool      `json:"hasDeleteProtection"`
	Status               string    `json:"status"`
	Type                 string    `json:"type"`
	Configuration        any       `json:"configuration"`
}

type dnsProviderConfig struct {
	Provider     string `json:"provider"`
	HostedZoneID string `json:"hostedZoneId"`
}

type acmeConfiguration struct {
	DNSAppConnectionID string            `json:"dnsAppConnectionId"`
	DNSProviderConfig  dnsProviderConfig `json:"dnsProviderConfig"`
	DirectoryURL       string            `json:"directoryUrl"`
	AccountEmail       string            `json:"accountEmail"`
	EABKid             *string           `json:"eabKid,omitempty"`
	EABHMACKey         *string           `json:"eabHmacKey,omitempty"`
	DNSResolver        *string           `json:"dnsResolver,omitempty"`
}

type azureADCSConfiguration struct {
	AzureADCSConnectionID string `json:"azureAdcsConnectionId"`
}

func toCertificateAuthority(ca *models.CertificateAuthority) certificateAuthority {
	rec := ca.Record()
	return certificateAuthority{
		ID: rec.ID, ProjectID: rec.ProjectID, EnableDirectIssuance: rec.EnableDirectIssuance, Name: rec.Name,
		HasDeleteProtection: rec.HasDeleteProtection, Status: string(rec.Status), Type: string(rec.Type),
		Configuration: toConfiguration(ca),
	}
}

// toConfiguration renders the provider configuration. The ACME EAB HMAC key is a secret and is never returned.
func toConfiguration(ca *models.CertificateAuthority) any {
	switch ca.Type() {
	case models.TypeACME:
		cfg := ca.ACMEConfiguration()
		return acmeConfiguration{
			DNSAppConnectionID: cfg.DNSAppConnectionID.String(),
			DNSProviderConfig:  dnsProviderConfig{Provider: string(cfg.DNSProvider), HostedZoneID: cfg.HostedZoneID},
			DirectoryURL:       cfg.DirectoryURL, AccountEmail: cfg.AccountEmail, EABKid: cfg.EABKid, DNSResolver: cfg.DNSResolver,
		}
	case models.TypeAzureADCS:
		out := azureADCSConfiguration{}
		if id := ca.DNSAppConnectionID(); id != nil {
			out.AzureADCSConnectionID = id.String()
		}
		return out
	case models.TypeADCS, models.TypeAWSPCA, models.TypeDigiCert, models.TypeAWSACMPublicCA, models.TypeVenafiTPP,
		models.TypeGoDaddy, models.TypeGCPCAS, models.TypeZeroSSL:
	}
	out := map[string]any{}
	for k, v := range ca.Configuration() {
		out[k] = v
	}
	if id := ca.AppConnectionID(); id != nil {
		out["appConnectionId"] = id.String()
	}
	if id := ca.DNSAppConnectionID(); id != nil && ca.Type() == models.TypeAWSACMPublicCA {
		out["dnsAppConnectionId"] = id.String()
	}
	return out
}

func parseACME(raw json.RawMessage) (*models.ACMEConfig, error) {
	var in acmeConfiguration
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, errutil.Invalid("Expected object", "configuration")
	}
	var issues []errutil.Issue
	connID, err := uuid.Parse(strings.TrimSpace(in.DNSAppConnectionID))
	if err != nil {
		issues = append(issues, errutil.InvalidString("uuid", "configuration", "dnsAppConnectionId"))
	}
	provider := models.DNSProvider(in.DNSProviderConfig.Provider)
	if !validDNSProvider(provider) {
		options := make([]string, 0, len(models.DNSProviders))
		for _, p := range models.DNSProviders {
			options = append(options, string(p))
		}
		issues = append(issues, errutil.InvalidEnum(options, in.DNSProviderConfig.Provider, "configuration", "dnsProviderConfig", "provider"))
	}
	zone := strings.TrimSpace(in.DNSProviderConfig.HostedZoneID)
	if zone == "" && provider != models.DNSRFC2136 {
		issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, "String must contain at least 1 character(s)", "configuration", "dnsProviderConfig", "hostedZoneId"))
	}
	directoryURL := strings.TrimSpace(in.DirectoryURL)
	if !looksLikeURL(directoryURL) {
		issues = append(issues, errutil.InvalidString("url", "configuration", "directoryUrl"))
	}
	email := strings.TrimSpace(in.AccountEmail)
	if email == "" {
		issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, "String must contain at least 1 character(s)", "configuration", "accountEmail"))
	}
	eabKid, eabKey, resolver := trimmed(in.EABKid), trimmed(in.EABHMACKey), trimmed(in.DNSResolver)
	if eabKid != nil && len(*eabKid) > 64 {
		issues = append(issues, errutil.TooBig(errutil.SizeString, 64, "String must contain at most 64 character(s)", "configuration", "eabKid"))
	}
	if eabKey != nil && len(*eabKey) > 512 {
		issues = append(issues, errutil.TooBig(errutil.SizeString, 512, "String must contain at most 512 character(s)", "configuration", "eabHmacKey"))
	}
	if resolver != nil && !isIP(*resolver) {
		issues = append(issues, errutil.InvalidString("ip", "configuration", "dnsResolver"))
	}
	if err := errutil.Issues(issues...); err != nil {
		return nil, err
	}
	return &models.ACMEConfig{
		DNSAppConnectionID: connID, DNSProvider: provider, HostedZoneID: zone, DirectoryURL: directoryURL,
		AccountEmail: email, EABKid: eabKid, EABHMACKey: eabKey, DNSResolver: resolver,
	}, nil
}

func parseAzureADCS(raw json.RawMessage) (*uuid.UUID, error) {
	var in azureADCSConfiguration
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, errutil.Invalid("Expected object", "configuration")
	}
	id, err := uuid.Parse(strings.TrimSpace(in.AzureADCSConnectionID))
	if err != nil {
		return nil, errutil.Issues(errutil.InvalidString("uuid", "configuration", "azureAdcsConnectionId"))
	}
	return &id, nil
}

type awsPCAConfiguration struct {
	AppConnectionID         string `json:"appConnectionId"`
	CertificateAuthorityARN string `json:"certificateAuthorityArn"`
	Region                  string `json:"region"`
}

func parseAWSPCA(raw json.RawMessage) (*models.AWSPCAConfig, error) {
	var in awsPCAConfiguration
	if err := json.Unmarshal(raw, &in); err != nil {
		return nil, errutil.Invalid("Expected object", "configuration")
	}
	var issues []errutil.Issue
	connID, err := uuid.Parse(strings.TrimSpace(in.AppConnectionID))
	if err != nil {
		issues = append(issues, errutil.InvalidString("uuid", "configuration", "appConnectionId"))
	}
	arn := strings.TrimSpace(in.CertificateAuthorityARN)
	if arn == "" {
		issues = append(issues, errutil.TooSmall(errutil.SizeString, 1, "Certificate Authority ARN is required", "configuration", "certificateAuthorityArn"))
	}
	if regions := awsconn.Regions(); !slices.Contains(regions, in.Region) {
		issues = append(issues, errutil.InvalidEnum(regions, in.Region, "configuration", "region"))
	}
	if len(issues) > 0 {
		return nil, errutil.Issues(issues...)
	}
	return &models.AWSPCAConfig{AppConnectionID: connID, CertificateAuthorityARN: arn, Region: in.Region}, nil
}

func validDNSProvider(p models.DNSProvider) bool {
	for _, known := range models.DNSProviders {
		if p == known {
			return true
		}
	}
	return false
}

func trimmed(s *string) *string {
	if s == nil {
		return nil
	}
	t := strings.TrimSpace(*s)
	return &t
}
