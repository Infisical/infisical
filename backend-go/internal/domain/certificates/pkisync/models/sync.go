package models

import (
	"time"

	"github.com/google/uuid"
)

// MetadataFilter selects certificates carrying a metadata key, and the value when one is given.
type MetadataFilter struct {
	Key   string
	Value *string
}

// Filters is the stored certificate selection of a sync. A nil slice means the key is absent.
type Filters struct {
	ProfileIDs          []uuid.UUID
	CertificateOrderIDs []uuid.UUID
	Metadata            []MetadataFilter
}

// Run is the last run of one sync operation (sync, import or remove).
type Run struct {
	Status  *string
	JobID   *string
	Message *string
	At      *time.Time
}

// HealthCheck is the outcome of the last health-check command run.
type HealthCheck struct {
	RanAt   *time.Time
	Status  *string
	Message *string
}

// Sync is a stored PKI sync with the names of the rows it references.
type Sync struct {
	ID                uuid.UUID
	Name              string
	Description       *string
	Destination       Destination
	IsAutoSyncEnabled bool
	DestinationConfig map[string]any
	SyncOptions       map[string]any
	ProjectID         string
	ApplicationID     *uuid.UUID
	ApplicationName   *string
	SubscriberID      *uuid.UUID
	SubscriberName    *string
	ConnectionID      uuid.UUID
	ConnectionName    string
	ConnectionApp     string
	CreatedAt         time.Time
	UpdatedAt         time.Time
	LastSync          Run
	LastImport        Run
	LastRemove        Run
	HealthCheck       HealthCheck
	Filters           *Filters
}

// CertificateSyncStatus is the delivery state of one certificate in a sync.
type CertificateSyncStatus string

const (
	CertificateSyncPending   CertificateSyncStatus = "pending"
	CertificateSyncSyncing   CertificateSyncStatus = "syncing"
	CertificateSyncSucceeded CertificateSyncStatus = "succeeded"
	CertificateSyncFailed    CertificateSyncStatus = "failed"
	CertificateSyncRunning   CertificateSyncStatus = "running"
)

// SyncedCertificate is a certificate linked to a sync, with the certificate fields the list shows.
type SyncedCertificate struct {
	ID                     uuid.UUID
	SyncID                 uuid.UUID
	CertificateID          uuid.UUID
	Status                 *string
	LastSyncMessage        *string
	LastSyncedAt           *time.Time
	CreatedAt              time.Time
	UpdatedAt              time.Time
	ExternalIdentifier     *string
	Metadata               map[string]any
	SerialNumber           *string
	CommonName             *string
	OrderID                *uuid.UUID
	AltNames               *string
	CertificateStatus      *string
	NotBefore              *time.Time
	NotAfter               *time.Time
	RenewBeforeDays        *int
	RenewedByCertificateID *uuid.UUID
	RenewalError           *string
	SyncName               *string
	SyncDestination        *string
}

// SyncStatus is the stored status, or pending when none was recorded.
func (c SyncedCertificate) SyncStatus() CertificateSyncStatus {
	if c.Status == nil || *c.Status == "" {
		return CertificateSyncPending
	}
	return CertificateSyncStatus(*c.Status)
}

// ActiveRenewBeforeDays is the renewal window, which no longer applies once the certificate was renewed.
func (c SyncedCertificate) ActiveRenewBeforeDays() *int {
	if c.RenewedByCertificateID != nil {
		return nil
	}
	return c.RenewBeforeDays
}
