// Package providers issues, renews and revokes credentials on the systems dynamic secrets point at.
// Spec: backend/src/ee/services/dynamic-secret/providers.
//
// Inputs travel as the decoded JSON object the client sent (and the service stores encrypted), so each
// provider reads the fields it needs from a map instead of the service knowing every provider's shape.
package providers

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"math/big"
	"regexp"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// Inputs is a provider configuration as the client sent it.
type Inputs = map[string]any

// Identity is who the lease is for, used by username templates.
type Identity struct {
	Name string
}

// CreateRequest is what issuing one set of credentials needs.
type CreateRequest struct {
	Inputs           Inputs
	ExpireAt         time.Time
	UsernameTemplate string
	Identity         Identity
	DynamicSecret    DynamicSecretRef
	ProjectID        string
	Config           *models.LeaseConfig
	// PasswordConstraints is set when secret validation rules cover the lease's dynamic secret.
	PasswordConstraints *PasswordConstraints
}

// DynamicSecretRef names the dynamic secret a lease is issued from, for templates.
type DynamicSecretRef struct {
	Name string
	Type models.ProviderType
}

// Issued is what a provider created: the ID it revokes by, and the credentials returned to the client.
type Issued struct {
	EntityID string
	Data     map[string]any
}

// RevokeRequest is what revoking one set of credentials needs.
type RevokeRequest struct {
	Inputs    Inputs
	EntityID  string
	ProjectID string
	LeaseData map[string]string
	Config    *models.LeaseConfig
}

// ValidateMeta is the dynamic secret context inputs are validated in. PreviousInputs is set on edits.
type ValidateMeta struct {
	ProjectID      string
	DefaultTTL     string
	MaxTTL         string
	PreviousInputs Inputs
	// HasActiveLeases is set on edits of a dynamic secret that has leases.
	HasActiveLeases bool
}

// GcpServiceAccountSuffixError rejects a GCP IAM service account outside the allowed domains. Reads and
// edits revalidating stored inputs tolerate it, since the allowed domains may change after creation.
type GcpServiceAccountSuffixError struct{ Err *errutil.Error }

func (e *GcpServiceAccountSuffixError) Error() string { return e.Err.Error() }
func (e *GcpServiceAccountSuffixError) Unwrap() error { return e.Err }

// Provider is one kind of system credentials are issued on.
type Provider interface {
	// ValidateInputs checks the inputs and returns them as they are stored (some providers fill in
	// generated values, such as an SSH CA key pair).
	ValidateInputs(ctx context.Context, inputs Inputs, meta ValidateMeta) (Inputs, error)
	// ValidateConnection reports whether the configured system is reachable with the inputs.
	ValidateConnection(ctx context.Context, inputs Inputs, projectID string) error
	Create(ctx context.Context, req CreateRequest) (*Issued, error)
	Revoke(ctx context.Context, req RevokeRequest) (entityID string, err error)
	Renew(ctx context.Context, inputs Inputs, entityID string, expireAt time.Time, projectID string) (string, error)
	// PersistedLeaseFields are the fields of Issued.Data kept (encrypted) with the lease for revocation.
	PersistedLeaseFields() []string
}

// Registry looks up the provider for a dynamic secret type.
type Registry struct {
	byType map[models.ProviderType]Provider
}

// NewRegistry returns a registry of the given providers.
func NewRegistry(byType map[models.ProviderType]Provider) *Registry {
	return &Registry{byType: byType}
}

var deferredNames = map[models.ProviderType]string{
	models.ProviderCassandra:        "Cassandra",
	models.ProviderClickhouse:       "ClickHouse",
	models.ProviderCouchbase:        "Couchbase",
	models.ProviderIbmAPIConnect:    "IBM API Connect",
	models.ProviderKafka:            "Kafka",
	models.ProviderMilvus:           "Milvus",
	models.ProviderMongoAtlas:       "MongoDB Atlas",
	models.ProviderNeon:             "Neon",
	models.ProviderOAuth2:           "OAuth2",
	models.ProviderOpenRouter:       "OpenRouter",
	models.ProviderPlanetScale:      "PlanetScale",
	models.ProviderRabbitMQ:         "RabbitMQ",
	models.ProviderSapAse:           "SAP ASE",
	models.ProviderSapHana:          "SAP HANA",
	models.ProviderSnowflake:        "Snowflake",
	models.ProviderTailscale:        "Tailscale",
	models.ProviderVertica:          "Vertica",
	models.ProviderAwsMemoryDB:      "AWS MemoryDB",
	models.ProviderAzureSQLDatabase: "Azure SQL Database",
}

// IsDeferred reports whether the provider is kept readable but cannot be created, edited or leased.
func IsDeferred(t models.ProviderType) bool {
	_, ok := deferredNames[t]
	return ok
}

// For returns the provider for t, or the error creating, editing or leasing it must fail with.
func (r *Registry) For(t models.ProviderType) (Provider, error) {
	if name, deferred := deferredNames[t]; deferred {
		return nil, errutil.BadRequest("%s is not supported in this version", name)
	}
	if p, ok := r.byType[t]; ok {
		return p, nil
	}
	return nil, errutil.NotImplemented("The %s dynamic secret provider is not available yet", t)
}

const alphaNumeric = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"

// randomString returns n characters drawn uniformly from charset.
func randomString(charset string, n int) string {
	out := make([]byte, n)
	limit := big.NewInt(int64(len(charset)))
	for i := range out {
		idx, err := rand.Int(rand.Reader, limit)
		if err != nil {
			panic(fmt.Sprintf("crypto/rand failed: %v", err))
		}
		out[i] = charset[idx.Int64()]
	}
	return string(out)
}

// sanitize redacts each token that appears as a whole word of msg, like TS sanitizeString.
func sanitize(msg string, tokens ...string) string {
	redact := map[string]bool{}
	for _, t := range tokens {
		if t != "" {
			redact[t] = true
		}
	}
	if len(redact) == 0 {
		return msg
	}
	var b strings.Builder
	last := 0
	for _, sep := range nonWord.FindAllStringIndex(msg, -1) {
		b.WriteString(redacted(msg[last:sep[0]], redact))
		b.WriteString(redacted(msg[sep[0]:sep[1]], redact))
		last = sep[1]
	}
	b.WriteString(redacted(msg[last:], redact))
	return b.String()
}

var nonWord = regexp.MustCompile(`\W+`)

func redacted(word string, redact map[string]bool) string {
	if redact[word] {
		return "[REDACTED]"
	}
	return word
}

// errorMessage is what a provider error reads as inside a wrapping message: the client-facing message of
// an errutil.Error, otherwise the error text.
func errorMessage(err error) error {
	var e *errutil.Error
	if errors.As(err, &e) {
		return errors.New(e.Message)
	}
	return err
}

func connectFailed(err error, tokens ...string) error {
	return errutil.BadRequest("Failed to connect with provider: %s", sanitize(err.Error(), tokens...))
}

func createFailed(err error, tokens ...string) error {
	return errutil.BadRequest("Failed to create lease from provider: %s", sanitize(err.Error(), tokens...))
}

func revokeFailed(err error, tokens ...string) error {
	return errutil.BadRequest("Failed to revoke lease from provider: %s", sanitize(err.Error(), tokens...))
}

func renewFailed(err error, tokens ...string) error {
	return errutil.BadRequest("Failed to renew lease from provider: %s", sanitize(err.Error(), tokens...))
}
