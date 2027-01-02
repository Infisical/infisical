// Package models holds an organization's audit log streams: the destinations its audit logs are
// delivered to, and the health of each delivery.
// Spec: backend/src/domains/platform/audit-log-storage/ee/models/{audit-log-stream,stream-filters}.ts.
package models

import (
	"encoding/json"
	"slices"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// MaskedCredentialValue is what reads show in place of a write-only credential, and what an update
// sends back to keep it. Frozen: clients compare against it.
const MaskedCredentialValue = "******"

type Provider string

const (
	ProviderAzure     Provider = "azure"
	ProviderCribl     Provider = "cribl"
	ProviderCustom    Provider = "custom"
	ProviderDatadog   Provider = "datadog"
	ProviderSplunk    Provider = "splunk"
	ProviderSumoLogic Provider = "sumo-logic"
)

// Name is the provider's display name.
func (p Provider) Name() string {
	switch p {
	case ProviderAzure:
		return "Azure"
	case ProviderCribl:
		return "Cribl"
	case ProviderCustom:
		return "Custom"
	case ProviderDatadog:
		return "Datadog"
	case ProviderSplunk:
		return "Splunk"
	case ProviderSumoLogic:
		return "Sumo Logic"
	}
	return string(p)
}

type Mode string

const (
	// ModeSingle sends one event per request, the legacy custom webhook behavior.
	ModeSingle Mode = "single"
	// ModeBatch sends a JSON array of events per request.
	ModeBatch Mode = "batch"
)

// Product is what a stream can be scoped to. The values match a project's type; "organization"
// covers logs with no project.
type Product string

const (
	ProductSecretManager  Product = "secret-manager"
	ProductCertManager    Product = "cert-manager"
	ProductKMS            Product = "kms"
	ProductSecretScanning Product = "secret-scanning"
	ProductPAM            Product = "pam"
	ProductAgentVault     Product = "agent-vault"
	ProductOrganization   Product = "organization"
)

// Products lists every product a stream can be scoped to.
var Products = []Product{
	ProductSecretManager, ProductCertManager, ProductKMS, ProductSecretScanning,
	ProductPAM, ProductAgentVault, ProductOrganization,
}

// SessionActivityOption opts a stream into PAM session activity.
type SessionActivityOption struct {
	IncludeOutput bool `json:"includeOutput"`
}

type filtersRecord struct {
	Products           []Product              `json:"products,omitempty"`
	PamSessionActivity *SessionActivityOption `json:"pamSessionActivity,omitempty"`
}

// Filters decides which logs a stream receives. No filters, or an empty products list, means every
// product's logs; session activity is opt-in and never implied. It keeps the stored JSON as read,
// because pods of the previous release read it too: null, {} and a missing key stay distinct.
type Filters struct {
	raw    json.RawMessage
	record filtersRecord
}

// RestoreFilters reads the stored filters column; nil or JSON null is no filters.
func RestoreFilters(raw json.RawMessage) (Filters, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return Filters{}, nil
	}
	filters := Filters{raw: slices.Clone(raw)}
	if err := json.Unmarshal(raw, &filters.record); err != nil {
		return Filters{}, err
	}
	return filters, nil
}

// JSON is the stored form, nil when the stream has no filters.
func (f Filters) JSON() json.RawMessage { return f.raw }

func (f Filters) HasProductFilter() bool { return len(f.record.Products) > 0 }

func (f Filters) Products() []Product { return slices.Clone(f.record.Products) }

// SessionActivity is the stream's session activity option, nil when it receives none.
func (f Filters) SessionActivity() *SessionActivityOption { return f.record.PamSessionActivity }

func (f Filters) ReceivesSessionActivity() bool { return f.record.PamSessionActivity != nil }

// Matches reports whether the stream receives a log of product; an empty product is a log whose
// project is unknown, which only an unfiltered stream receives.
func (f Filters) Matches(product Product) bool {
	if len(f.record.Products) == 0 {
		return true
	}
	return product != "" && slices.Contains(f.record.Products, product)
}

// ProductOf is the product of a log: the organization for a log with no project, the project's
// type otherwise, and empty when the project is unknown.
func ProductOf(projectID string, projectTypeByID map[string]string) Product {
	if projectID == "" {
		return ProductOrganization
	}
	return Product(projectTypeByID[projectID])
}

// Record is a stream as stored.
type Record struct {
	ID                   uuid.UUID
	OrgID                uuid.UUID
	Provider             string
	EncryptedCredentials []byte
	Mode                 string
	Filters              json.RawMessage
	FailingSince         *time.Time
	LastDeliveryError    *string
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

// Stream is a destination an organization's audit logs are delivered to.
type Stream struct {
	id                   uuid.UUID
	orgID                uuid.UUID
	provider             Provider
	encryptedCredentials []byte
	mode                 Mode
	filters              Filters
	failingSince         *time.Time
	lastDeliveryError    *string
	createdAt            time.Time
	updatedAt            time.Time
}

// NewStreamInput is what a new stream needs. Credentials are the provider's, encrypted under the
// organization's data key.
type NewStreamInput struct {
	OrgID                uuid.UUID
	Provider             Provider
	EncryptedCredentials []byte
	Filters              Filters
	Now                  time.Time
}

// NewStream creates a stream. Every new stream batches: single delivery is only for migrated custom
// and Cribl streams, until they upgrade.
func NewStream(in *NewStreamInput) *Stream {
	return &Stream{
		id: uuid.New(), orgID: in.OrgID, provider: in.Provider, encryptedCredentials: in.EncryptedCredentials,
		mode: ModeBatch, filters: in.Filters, createdAt: in.Now, updatedAt: in.Now,
	}
}

// RestoreStream rebuilds a stored stream.
func RestoreStream(rec *Record) (*Stream, error) {
	filters, err := RestoreFilters(rec.Filters)
	if err != nil {
		return nil, err
	}
	return &Stream{
		id: rec.ID, orgID: rec.OrgID, provider: Provider(rec.Provider), encryptedCredentials: rec.EncryptedCredentials,
		mode: Mode(rec.Mode), filters: filters, failingSince: rec.FailingSince, lastDeliveryError: rec.LastDeliveryError,
		createdAt: rec.CreatedAt, updatedAt: rec.UpdatedAt,
	}, nil
}

func (s *Stream) ID() uuid.UUID                { return s.id }
func (s *Stream) OrgID() uuid.UUID             { return s.orgID }
func (s *Stream) Provider() Provider           { return s.provider }
func (s *Stream) EncryptedCredentials() []byte { return s.encryptedCredentials }
func (s *Stream) Mode() Mode                   { return s.mode }
func (s *Stream) Filters() Filters             { return s.filters }
func (s *Stream) FailingSince() *time.Time     { return s.failingSince }
func (s *Stream) LastDeliveryError() *string   { return s.lastDeliveryError }
func (s *Stream) CreatedAt() time.Time         { return s.createdAt }
func (s *Stream) UpdatedAt() time.Time         { return s.updatedAt }

// AssertProvider refuses a request made through another provider's route.
func (s *Stream) AssertProvider(provider Provider) error {
	if s.provider != provider {
		return errutil.BadRequest("Audit Log Stream with ID '%s' is not for provider '%s'", s.id, provider)
	}
	return nil
}

// AssertModeChange refuses switching a batch stream to single delivery: single can only be
// upgraded to batch. An empty mode keeps the current one.
func (s *Stream) AssertModeChange(mode Mode) error {
	if mode == ModeSingle && s.mode == ModeBatch {
		return errutil.BadRequest("Audit Log Stream cannot be switched from batch delivery back to single delivery")
	}
	return nil
}

// Change is what an update sends. An empty Mode keeps the mode; nil Filters keeps the filters.
type Change struct {
	EncryptedCredentials []byte
	Mode                 Mode
	Filters              *Filters
}

// Reconfigure applies a change and restarts health tracking: the change may be what fixes a
// failing destination, so the next failure alerts again.
func (s *Stream) Reconfigure(change *Change) *Stream {
	next := *s
	next.encryptedCredentials = change.EncryptedCredentials
	if change.Mode != "" {
		next.mode = change.Mode
	}
	if change.Filters != nil {
		next.filters = *change.Filters
	}
	next.failingSince, next.lastDeliveryError = nil, nil
	return &next
}

// Record is the stored form.
func (s *Stream) Record() *Record {
	return &Record{
		ID: s.id, OrgID: s.orgID, Provider: string(s.provider), EncryptedCredentials: s.encryptedCredentials,
		Mode: string(s.mode), Filters: s.filters.JSON(), FailingSince: s.failingSince, LastDeliveryError: s.lastDeliveryError,
		CreatedAt: s.createdAt, UpdatedAt: s.updatedAt,
	}
}
