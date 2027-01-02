package models

import (
	"time"

	"github.com/google/uuid"
)

// LeaseStatusFailedDeletion marks a lease whose revocation failed and is being retried.
const LeaseStatusFailedDeletion = "Failed to delete"

// LeaseConfig is the per-lease provider option a client may pass (Kubernetes namespace, SSH principals).
type LeaseConfig struct {
	Namespace  *string  `json:"namespace,omitempty"`
	Principals []string `json:"principals,omitempty"`
}

// LeaseRecord is a lease as stored.
type LeaseRecord struct {
	ID                 uuid.UUID
	Version            int
	ExternalEntityID   string
	ExpireAt           time.Time
	Status             *string
	StatusDetails      *string
	DynamicSecretID    uuid.UUID
	CreatedAt          time.Time
	UpdatedAt          time.Time
	Config             []byte
	EncryptedLeaseData []byte
}

// Lease is one set of credentials a provider issued, revoked when it expires.
type Lease struct {
	rec LeaseRecord
}

// NewLease returns a lease for credentials the provider just issued.
func NewLease(dynamicSecretID uuid.UUID, externalEntityID string, expireAt time.Time, config []byte, encryptedLeaseData []byte) *Lease {
	return &Lease{rec: LeaseRecord{
		ID: uuid.New(), Version: 1, ExternalEntityID: externalEntityID, ExpireAt: expireAt,
		DynamicSecretID: dynamicSecretID, Config: config, EncryptedLeaseData: encryptedLeaseData,
	}}
}

// RestoreLease rebuilds a lease from stored data. Only stores call it.
func RestoreLease(rec LeaseRecord) *Lease { return &Lease{rec: rec} }

// Record returns the lease as stores and handlers read it.
func (l *Lease) Record() LeaseRecord { return l.rec }

func (l *Lease) ID() uuid.UUID              { return l.rec.ID }
func (l *Lease) DynamicSecretID() uuid.UUID { return l.rec.DynamicSecretID }
func (l *Lease) ExternalEntityID() string   { return l.rec.ExternalEntityID }
func (l *Lease) ExpireAt() time.Time        { return l.rec.ExpireAt }
func (l *Lease) CreatedAt() time.Time       { return l.rec.CreatedAt }
func (l *Lease) Config() []byte             { return l.rec.Config }
func (l *Lease) EncryptedLeaseData() []byte { return l.rec.EncryptedLeaseData }
func (l *Lease) Status() *string            { return l.rec.Status }
func (l *Lease) StatusDetails() *string     { return l.rec.StatusDetails }

// RenewalExpiry returns the new expiry of a renewal by ttl, or false when it would pass the
// dynamic secret's max TTL counted from when the lease was taken.
func (l *Lease) RenewalExpiry(ttl time.Duration, maxTTL *time.Duration) (time.Time, bool) {
	expireAt := l.rec.ExpireAt.Add(ttl)
	if maxTTL != nil && expireAt.After(l.rec.CreatedAt.Add(*maxTTL)) {
		return expireAt, false
	}
	return expireAt, true
}

// Renew moves the expiry and records the entity the provider renewed.
func (l *Lease) Renew(expireAt time.Time, externalEntityID string) {
	l.rec.ExpireAt, l.rec.ExternalEntityID = expireAt, externalEntityID
}

// MarkRevocationFailed records why revoking the credentials failed.
func (l *Lease) MarkRevocationFailed(details string) {
	status, d := LeaseStatusFailedDeletion, details
	l.rec.Status, l.rec.StatusDetails = &status, &d
}
