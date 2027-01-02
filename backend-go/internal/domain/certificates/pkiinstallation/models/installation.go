// Package models holds certificate installations: the places discovery found certificates (a file on a host,
// a Windows store entry, a Kubernetes secret) and the certificates last seen at each.
package models

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	LocationKeystore = "keystore"
	formatPKCS12     = "pkcs12"
)

type Installation struct {
	ID                  uuid.UUID
	ProjectID           string
	LocationType        string
	LocationDetails     json.RawMessage
	LocationFingerprint string
	Name                *string
	Type                string
	Metadata            json.RawMessage
	LastSeenAt          time.Time
	CreatedAt           time.Time
	UpdatedAt           time.Time
	// HasKeystorePassword reports a saved password; the encrypted password itself never leaves the store.
	HasKeystorePassword bool
}

// Listed is an installation as the list shows it.
type Listed struct {
	Installation
	CertificatesCount int
	PrimaryCertName   *string
	DiscoveryName     *string
}

// Detail is an installation with every certificate linked to it, most recently seen first.
type Detail struct {
	Installation
	DiscoveryName *string
	Certificates  []LinkedCertificate
}

type LinkedCertificate struct {
	CertificateID             uuid.UUID
	FirstSeenAt               time.Time
	LastSeenAt                time.Time
	CommonName                *string
	SerialNumber              *string
	NotBefore                 *time.Time
	NotAfter                  *time.Time
	Status                    *string
	DeletedAt                 *time.Time
	FriendlyName              *string
	FingerprintSha256         *string
	SubjectOrganization       *string
	SubjectOrganizationalUnit *string
	SubjectCountry            *string
	SubjectState              *string
	SubjectLocality           *string
}

func (i *Installation) detailString(key string) string {
	var details map[string]any
	if json.Unmarshal(i.LocationDetails, &details) != nil {
		return ""
	}
	v, _ := details[key].(string)
	return v
}

// ConnectionID is the app connection the scan that found the installation used, "" when none is recorded.
func (i *Installation) ConnectionID() string { return i.detailString("connectionId") }

func (i *Installation) label() string {
	if i.Name != nil {
		return *i.Name
	}
	return i.ID.String()
}

// CheckPasswordChange refuses a keystore password change, setting or clearing, on an installation that cannot
// hold one: anything but a keystore, and when setting, a keystore whose format is read without a password.
func (i *Installation) CheckPasswordChange(setting bool) error {
	if i.LocationType != LocationKeystore {
		return errutil.BadRequest("Installation '%s' is not a keystore, so it has no password to set", i.label())
	}
	if format := i.detailString("format"); setting && format != "" && format != formatPKCS12 {
		return errutil.BadRequest("Installation '%s' is a %s keystore, which is read without a password", i.label(), strings.ToUpper(format))
	}
	return nil
}
