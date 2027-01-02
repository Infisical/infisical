// Package models holds external certificate authorities: a certificate_authorities row joined to the
// external_certificate_authorities row that says which outside CA (ACME, AD CS, AWS PCA, ...) issues for it.
package models

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
)

// Type is the external CA provider. The values are the TS CaType enum minus "internal".
type Type string

const (
	TypeACME           Type = "acme"
	TypeAzureADCS      Type = "azure-ad-cs"
	TypeADCS           Type = "adcs"
	TypeAWSPCA         Type = "aws-pca"
	TypeDigiCert       Type = "digicert"
	TypeAWSACMPublicCA Type = "aws-acm-public-ca"
	TypeVenafiTPP      Type = "venafi-tpp"
	TypeGoDaddy        Type = "godaddy"
	TypeGCPCAS         Type = "gcp-cas"
	TypeZeroSSL        Type = "zerossl"
)

// Types lists every external type in the order the TS router registers them.
var Types = []Type{TypeACME, TypeAzureADCS, TypeADCS, TypeAWSPCA, TypeDigiCert, TypeGoDaddy, TypeZeroSSL,
	TypeAWSACMPublicCA, TypeVenafiTPP, TypeGCPCAS}

// GeneralListingOrder is the order in which GET /api/v1/cert-manager/ca lists external types.
var GeneralListingOrder = []Type{TypeACME, TypeAzureADCS, TypeADCS, TypeAWSPCA, TypeDigiCert, TypeAWSACMPublicCA,
	TypeVenafiTPP, TypeGoDaddy, TypeGCPCAS, TypeZeroSSL}

// DisplayName is CERTIFICATE_AUTHORITIES_TYPE_MAP.
func (t Type) DisplayName() string {
	switch t {
	case TypeACME:
		return "ACME-compatible CA"
	case TypeAzureADCS:
		return "Active Directory Certificate Service"
	case TypeADCS:
		return "Microsoft ADCS"
	case TypeAWSPCA:
		return "AWS Private Certificate Authority"
	case TypeDigiCert:
		return "DigiCert"
	case TypeAWSACMPublicCA:
		return "AWS ACM Public CA"
	case TypeVenafiTPP:
		return "Venafi Trust Protection Platform"
	case TypeGoDaddy:
		return "GoDaddy"
	case TypeGCPCAS:
		return "Google Cloud CA Service"
	case TypeZeroSSL:
		return "ZeroSSL"
	}
	return string(t)
}

// OperationName is the CA type as it appears in operation ids: "aws-pca" becomes "AwsPca".
func (t Type) OperationName() string {
	var b strings.Builder
	for _, part := range strings.Split(string(t), "-") {
		if part == "" {
			continue
		}
		b.WriteString(strings.ToUpper(part[:1]) + part[1:])
	}
	return b.String()
}

// NeedsEnterpriseIntegrations reports whether connecting this type needs the PKI enterprise CA
// integrations plan feature. ACME is the one external type every Certificate Manager plan gets.
func (t Type) NeedsEnterpriseIntegrations() bool { return t != TypeACME }

// Status is CaStatus.
type Status string

const (
	StatusActive             Status = "active"
	StatusDisabled           Status = "disabled"
	StatusPendingCertificate Status = "pending-certificate"
)

// Statuses is every Status, in the order of the TS enum.
var Statuses = []Status{StatusActive, StatusDisabled, StatusPendingCertificate}

func (s Status) Valid() bool {
	switch s {
	case StatusActive, StatusDisabled, StatusPendingCertificate:
		return true
	}
	return false
}

// MaxNameLength is the slugSchema default max.
const MaxNameLength = 64

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

// ValidateName applies slugSchema({ field: "name" }).
func ValidateName(name string) error {
	if len(name) < 1 {
		return errors.New("name field must be at least 1 lowercase character")
	}
	if len(name) > MaxNameLength {
		return fmt.Errorf("name field must be at most %d lowercase characters", MaxNameLength)
	}
	if !slugPattern.MatchString(name) {
		return errors.New("name field can only contain lowercase letters, numbers, and hyphens")
	}
	return nil
}

// Record is the stored shape of an external CA, spread across both tables.
type Record struct {
	ID                   uuid.UUID
	ProjectID            string
	Name                 string
	Status               Status
	EnableDirectIssuance bool
	HasDeleteProtection  bool
	CreatedAt            time.Time
	UpdatedAt            time.Time

	ExternalID         uuid.UUID
	Type               Type
	AppConnectionID    *uuid.UUID
	DNSAppConnectionID *uuid.UUID
	// Configuration is the JSON configuration column, decoded; nil when the column is null.
	Configuration map[string]any
	Credentials   []byte
}

// CertificateAuthority is an external CA.
type CertificateAuthority struct{ rec Record }

// New builds a CA about to be created. External CAs never issue directly from Infisical.
func New(projectID, name string, status Status, hasDeleteProtection bool, typ Type, connection Connection, configuration map[string]any) (*CertificateAuthority, error) {
	if err := ValidateName(name); err != nil {
		return nil, err
	}
	if !status.Valid() {
		return nil, fmt.Errorf("invalid status %q", status)
	}
	return &CertificateAuthority{rec: Record{
		ID: uuid.New(), ProjectID: projectID, Name: name, Status: status, HasDeleteProtection: hasDeleteProtection,
		ExternalID: uuid.New(), Type: typ, AppConnectionID: connection.App, DNSAppConnectionID: connection.DNS,
		Configuration: configuration,
	}}, nil
}

// Restore rebuilds a stored CA; only stores call it.
func Restore(rec *Record) *CertificateAuthority { return &CertificateAuthority{rec: *rec} }

func (c *CertificateAuthority) Record() Record                 { return c.rec }
func (c *CertificateAuthority) ID() uuid.UUID                  { return c.rec.ID }
func (c *CertificateAuthority) ProjectID() string              { return c.rec.ProjectID }
func (c *CertificateAuthority) Name() string                   { return c.rec.Name }
func (c *CertificateAuthority) Status() Status                 { return c.rec.Status }
func (c *CertificateAuthority) Type() Type                     { return c.rec.Type }
func (c *CertificateAuthority) HasDeleteProtection() bool      { return c.rec.HasDeleteProtection }
func (c *CertificateAuthority) Configuration() map[string]any  { return c.rec.Configuration }
func (c *CertificateAuthority) AppConnectionID() *uuid.UUID    { return c.rec.AppConnectionID }
func (c *CertificateAuthority) DNSAppConnectionID() *uuid.UUID { return c.rec.DNSAppConnectionID }

// IsOfType reports whether the CA is served by the given provider.
func (c *CertificateAuthority) IsOfType(t Type) bool { return c.rec.Type == t }

// Connection names the app connections an external CA uses. Which column holds which connection is
// provider-specific (Azure AD CS keeps its connection in dnsAppConnectionId).
type Connection struct {
	App *uuid.UUID
	DNS *uuid.UUID
}

// Changes is what an update may change on the shared CA row; nil fields stay as they are.
type Changes struct {
	Name                *string
	Status              *Status
	HasDeleteProtection *bool
}

// TogglesDeleteProtection reports whether applying the changes flips delete protection, which needs
// its own permission.
func (c *CertificateAuthority) TogglesDeleteProtection(ch Changes) bool {
	return ch.HasDeleteProtection != nil && *ch.HasDeleteProtection != c.rec.HasDeleteProtection
}

// Apply validates and applies the changes.
func (c *CertificateAuthority) Apply(ch Changes) error {
	if ch.Name != nil {
		if err := ValidateName(*ch.Name); err != nil {
			return err
		}
		c.rec.Name = *ch.Name
	}
	if ch.Status != nil {
		if !ch.Status.Valid() {
			return fmt.Errorf("invalid status %q", *ch.Status)
		}
		c.rec.Status = *ch.Status
	}
	if ch.HasDeleteProtection != nil {
		c.rec.HasDeleteProtection = *ch.HasDeleteProtection
	}
	return nil
}

// Reconfigure replaces the provider configuration and its connections.
func (c *CertificateAuthority) Reconfigure(connection Connection, configuration map[string]any) {
	c.rec.AppConnectionID = connection.App
	c.rec.DNSAppConnectionID = connection.DNS
	c.rec.Configuration = configuration
}
