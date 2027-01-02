package models

import (
	"time"

	"github.com/google/uuid"
)

// MatchedCertificate is a live certificate a sync's filters select.
type MatchedCertificate struct {
	ID           uuid.UUID
	CommonName   string
	SerialNumber string
	NotAfter     time.Time
	OrderID      uuid.UUID
	ProfileName  *string
}

// CertificateRef names a certificate in a link or unlink summary.
type CertificateRef struct {
	ID         uuid.UUID
	CommonName string
	AltNames   *string
}

// CertificateOrder is the certificate an order currently holds.
type CertificateOrder struct {
	OrderID    uuid.UUID
	CommonName string
	AltNames   *string
}

// CertificateStatus is the lifecycle status of a certificate row.
type CertificateStatus string

const (
	CertificateActive  CertificateStatus = "active"
	CertificateRevoked CertificateStatus = "revoked"
)

// Certificate is the part of a certificate row a sync decides linking with.
type Certificate struct {
	ID                     uuid.UUID
	ProjectID              string
	ApplicationID          *uuid.UUID
	OrderID                uuid.UUID
	CommonName             string
	AltNames               *string
	FriendlyName           *string
	SerialNumber           string
	Status                 CertificateStatus
	NotAfter               time.Time
	RenewedByCertificateID *uuid.UUID
	DeletedAt              *time.Time
}

// DisplayName is the friendly name, else the common name, else the serial number.
func (c Certificate) DisplayName() string {
	switch {
	case c.FriendlyName != nil && *c.FriendlyName != "":
		return *c.FriendlyName
	case c.CommonName != "":
		return c.CommonName
	default:
		return c.SerialNumber
	}
}

// IneligibleReason says why the certificate cannot be linked to a sync, or "" when it can.
func (c Certificate) IneligibleReason(now time.Time) string {
	switch {
	case c.DeletedAt != nil:
		return "'" + c.CommonName + "' was deleted"
	case c.Status == CertificateRevoked:
		return "'" + c.CommonName + "' is revoked"
	case c.RenewedByCertificateID != nil:
		return "'" + c.CommonName + "' has been renewed, so link the certificate that replaced it instead"
	case !c.NotAfter.After(now):
		return "'" + c.CommonName + "' has expired"
	case c.Status != CertificateActive:
		return "'" + c.CommonName + "' is not active"
	default:
		return ""
	}
}

// CertificateLink is one certificate_syncs row.
type CertificateLink struct {
	ID                 uuid.UUID
	SyncID             uuid.UUID
	CertificateID      *uuid.UUID
	SyncStatus         *string
	LastSyncMessage    *string
	LastSyncedAt       *time.Time
	CreatedAt          time.Time
	UpdatedAt          time.Time
	ExternalIdentifier *string
	DeliveredFiles     []string
}

// DestinationTargets are the names the link occupies at the destination.
func (l CertificateLink) DestinationTargets() []string {
	targets := make([]string, 0, len(l.DeliveredFiles)+1)
	if l.ExternalIdentifier != nil && *l.ExternalIdentifier != "" {
		targets = append(targets, *l.ExternalIdentifier)
	}
	return append(targets, l.DeliveredFiles...)
}

// Application is the Certificate Manager application a sync belongs to.
type Application struct {
	ID        uuid.UUID
	ProjectID string
	Name      string
}

// UnlinkedAtDestination returns the certificates being unlinked whose destination targets no remaining
// link also holds, so removing them at the destination removes only them.
func UnlinkedAtDestination(links []CertificateLink, unlinking map[uuid.UUID]bool) []uuid.UUID {
	if len(unlinking) == 0 {
		return nil
	}
	stillHeld := map[string]bool{}
	for _, l := range links {
		if l.CertificateID != nil && !unlinking[*l.CertificateID] {
			for _, target := range l.DestinationTargets() {
				stillHeld[target] = true
			}
		}
	}
	var out []uuid.UUID
	for _, l := range links {
		if l.CertificateID == nil || !unlinking[*l.CertificateID] {
			continue
		}
		targets := l.DestinationTargets()
		if len(targets) == 0 {
			continue
		}
		exclusive := true
		for _, target := range targets {
			exclusive = exclusive && !stillHeld[target]
		}
		if exclusive {
			out = append(out, *l.CertificateID)
		}
	}
	return out
}
