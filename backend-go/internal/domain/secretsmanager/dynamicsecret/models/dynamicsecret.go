// Package models holds dynamic secrets and their leases.
// Spec: backend/src/ee/services/dynamic-secret and backend/src/ee/services/dynamic-secret-lease.
//
// A dynamic secret is a provider configuration stored encrypted in a folder; each lease is one set of
// short-lived credentials the provider issued from it, revoked when it expires. The encrypted inputs
// are opaque here: the service decrypts them and hands them to the provider.
package models

import (
	"time"

	"github.com/google/uuid"
)

// Status is where a dynamic secret is in its deletion; nil means active.
type Status string

const (
	StatusDeleting       Status = "Revocation in process"
	StatusFailedDeletion Status = "Failed to delete"
)

const maxStatusDetails = 255

// MetadataEntry is one key/value label of a dynamic secret.
type MetadataEntry struct {
	ID    string
	Key   string
	Value string
}

// Record is a dynamic secret as stored.
type Record struct {
	ID                uuid.UUID
	Name              string
	Version           int
	Type              ProviderType
	DefaultTTL        string
	MaxTTL            *string
	FolderID          uuid.UUID
	Status            *string
	StatusDetails     *string
	CreatedAt         time.Time
	UpdatedAt         time.Time
	EncryptedInput    []byte
	ProjectGatewayID  *uuid.UUID
	GatewayID         *uuid.UUID
	UsernameTemplate  *string
	GatewayV2ID       *uuid.UUID
	GatewayPoolID     *uuid.UUID
	RevocationFailing bool
	Metadata          []MetadataEntry
}

// DynamicSecret is a provider configuration leases are issued from.
type DynamicSecret struct {
	rec Record
}

// NewInput is what creating a dynamic secret needs.
type NewInput struct {
	Name             string
	Type             ProviderType
	DefaultTTL       string
	MaxTTL           *string
	FolderID         uuid.UUID
	EncryptedInput   []byte
	UsernameTemplate *string
	GatewayV2ID      *uuid.UUID
	GatewayPoolID    *uuid.UUID
	Metadata         []MetadataEntry
}

// New returns a dynamic secret that has not been stored yet.
func New(in NewInput) *DynamicSecret {
	return &DynamicSecret{rec: Record{
		ID: uuid.New(), Name: in.Name, Version: 1, Type: in.Type, DefaultTTL: in.DefaultTTL, MaxTTL: in.MaxTTL,
		FolderID: in.FolderID, EncryptedInput: in.EncryptedInput, UsernameTemplate: in.UsernameTemplate,
		GatewayV2ID: in.GatewayV2ID, GatewayPoolID: in.GatewayPoolID, Metadata: in.Metadata,
	}}
}

// Restore rebuilds a dynamic secret from stored data. Only stores call it.
func Restore(rec Record) *DynamicSecret { return &DynamicSecret{rec: rec} }

// Record returns the dynamic secret as stores and handlers read it.
func (d *DynamicSecret) Record() Record { return d.rec }

func (d *DynamicSecret) ID() uuid.UUID               { return d.rec.ID }
func (d *DynamicSecret) Name() string                { return d.rec.Name }
func (d *DynamicSecret) Type() ProviderType          { return d.rec.Type }
func (d *DynamicSecret) FolderID() uuid.UUID         { return d.rec.FolderID }
func (d *DynamicSecret) DefaultTTL() string          { return d.rec.DefaultTTL }
func (d *DynamicSecret) MaxTTL() *string             { return d.rec.MaxTTL }
func (d *DynamicSecret) EncryptedInput() []byte      { return d.rec.EncryptedInput }
func (d *DynamicSecret) UsernameTemplate() *string   { return d.rec.UsernameTemplate }
func (d *DynamicSecret) Metadata() []MetadataEntry   { return d.rec.Metadata }
func (d *DynamicSecret) RevocationFailing() bool     { return d.rec.RevocationFailing }
func (d *DynamicSecret) GatewayV2ID() *uuid.UUID     { return d.rec.GatewayV2ID }
func (d *DynamicSecret) GatewayPoolID() *uuid.UUID   { return d.rec.GatewayPoolID }

// IsDeleting reports whether a non-forced delete is revoking the leases before removing the secret.
func (d *DynamicSecret) IsDeleting() bool {
	return d.rec.Status != nil && Status(*d.rec.Status) == StatusDeleting
}

// MarkDeleting records that its leases are being revoked before it is removed.
func (d *DynamicSecret) MarkDeleting() {
	status := string(StatusDeleting)
	d.rec.Status = &status
}

// MarkDeletionFailed records why pruning its leases failed.
func (d *DynamicSecret) MarkDeletionFailed(reason string) {
	status, details := string(StatusFailedDeletion), truncate(reason, maxStatusDetails)
	d.rec.Status, d.rec.StatusDetails = &status, &details
}

// ExpiryFor returns when a lease taken at now with ttl ("" for the default TTL) expires, or false when
// it would outlive the max TTL.
func (d *DynamicSecret) ExpiryFor(now time.Time, ttl string) (time.Time, bool, error) {
	if ttl == "" {
		ttl = d.rec.DefaultTTL
	}
	selected, err := MustParseTTL(ttl)
	if err != nil {
		return time.Time{}, false, err
	}
	expireAt := now.Add(selected)
	if d.rec.MaxTTL != nil && *d.rec.MaxTTL != "" {
		maxTTL, err := MustParseTTL(*d.rec.MaxTTL)
		if err != nil {
			return time.Time{}, false, err
		}
		if expireAt.After(now.Add(maxTTL)) {
			return expireAt, false, nil
		}
	}
	return expireAt, true, nil
}

// Change is an edit of a dynamic secret's settings. Nil fields stay as they are.
type Change struct {
	Name             *string
	DefaultTTL       *string
	MaxTTL           *string
	ClearMaxTTL      bool
	EncryptedInput   []byte
	UsernameTemplate *string
	// RepointGateway replaces the gateway columns (and clears the retired v1 gateway) with the two below.
	RepointGateway  bool
	GatewayV2ID     *uuid.UUID
	GatewayPoolID   *uuid.UUID
	Metadata        []MetadataEntry
	ReplaceMetadata bool
}

// Apply edits the settings and clears the status (statusDetails is kept, as in TS).
func (d *DynamicSecret) Apply(c Change) {
	if c.Name != nil {
		d.rec.Name = *c.Name
	}
	if c.DefaultTTL != nil {
		d.rec.DefaultTTL = *c.DefaultTTL
	}
	if c.ClearMaxTTL {
		d.rec.MaxTTL = nil
	} else if c.MaxTTL != nil {
		d.rec.MaxTTL = c.MaxTTL
	}
	if c.EncryptedInput != nil {
		d.rec.EncryptedInput = c.EncryptedInput
	}
	if c.UsernameTemplate != nil {
		d.rec.UsernameTemplate = c.UsernameTemplate
	}
	if c.RepointGateway {
		d.rec.GatewayID, d.rec.GatewayV2ID, d.rec.GatewayPoolID = nil, c.GatewayV2ID, c.GatewayPoolID
	}
	if c.ReplaceMetadata {
		d.rec.Metadata = c.Metadata
	}
	d.rec.Status = nil
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n]
}
